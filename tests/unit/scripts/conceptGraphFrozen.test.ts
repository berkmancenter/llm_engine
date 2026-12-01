import { jest } from '@jest/globals'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const connect = jest.fn<() => Promise<void>>()
const disconnect = jest.fn<() => Promise<void>>()
const findById = jest.fn()
const refineTopicGraph = jest.fn<(...args: unknown[]) => Promise<unknown>>()

jest.unstable_mockModule('mongoose', () => ({
  default: { connect, disconnect, isValidObjectId: (id: string) => /^[a-f0-9]{24}$/.test(id) }
}))
jest.unstable_mockModule('../src/config/config.js', () => ({ default: { mongoose: { url: 'test', options: {} } } }))
jest.unstable_mockModule('../src/models/user.model/baseUser.model.js', () => ({ default: { findById } }))
jest.unstable_mockModule('../src/services/conceptGraph/index.js', () => ({ default: { refineTopicGraph } }))
let hook: ((e: unknown) => void) | undefined
jest.unstable_mockModule('../src/services/conceptGraph/consolidate.js', () => ({
  setRepairControlHook: (h?: (e: unknown) => void) => {
    hook = h
  }
}))
const { default: conceptGraphFrozen, parseArgs } = await import('../../../scripts/conceptGraphFrozen.js')

const TOPIC = 'a'.repeat(24)
const USER = 'b'.repeat(24)
const frozen = {
  version: 1,
  results: [{ concepts: [{ label: 'Fake A' }], contributions: [], originPrompts: [] }],
  texts: [],
  sourceMessages: [],
  aliases: []
}
let dir: string

beforeEach(() => {
  jest.clearAllMocks()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frozen-'))
  findById.mockReturnValue({ exec: async () => ({ _id: USER }) })
  jest.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('conceptGraphFrozen script', () => {
  it('validates its arguments', () => {
    expect(() => parseArgs(['nope', TOPIC, 'f'])).toThrow(/usage/)
    expect(() => parseArgs(['fold', 'x', 'f', `--caller=${USER}`])).toThrow(/topic id/)
    expect(() => parseArgs(['fold', TOPIC, 'f'])).toThrow(/--caller/)
    expect(parseArgs(['fold', TOPIC, 'f', `--caller=${USER}`])).toEqual({
      command: 'fold',
      topicId: TOPIC,
      file: 'f',
      caller: USER
    })
    expect(parseArgs(['fold', TOPIC, 'f', `--caller=${USER}`, '--control-dir=/x']).controlDir).toBe('/x')
  })

  it('--control-dir installs the repair control hook, which writes before and after, and removes it afterwards', async () => {
    const file = path.join(dir, 'in.json')
    fs.writeFileSync(file, JSON.stringify(frozen))
    const out = path.join(dir, 'control')
    refineTopicGraph.mockImplementation(async () => {
      const before = { concepts: [{ id: 'a' }] }
      const after = { concepts: [{ id: 'b' }] }
      hook?.({ scope: 'event', topicId: 'conv1', before, after, report: { repairMoved: 1 } })
      return { report: {} }
    })
    await conceptGraphFrozen(['fold', TOPIC, file, `--caller=${USER}`, `--control-dir=${out}`])
    const written = JSON.parse(fs.readFileSync(path.join(out, 'event-conv1.json'), 'utf8'))
    expect(written).toMatchObject({
      scope: 'event',
      before: { concepts: [{ id: 'a' }] },
      after: { concepts: [{ id: 'b' }] }
    })
    expect(written.report.repairMoved).toBe(1)
    expect(hook).toBeUndefined()
  })

  it('capture writes the extraction file and requires something to have been extracted', async () => {
    const file = path.join(dir, 'out.json')
    refineTopicGraph.mockImplementation(async (...args) => {
      const options = args[3] as { reset: boolean; frozen?: unknown; onExtraction: (e: unknown) => void }
      expect(options.reset).toBe(true)
      expect(options.frozen).toBeUndefined()
      options.onExtraction(frozen)
      return { report: {} }
    })
    await conceptGraphFrozen(['capture', TOPIC, file, `--caller=${USER}`])
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(frozen)
    expect(disconnect).toHaveBeenCalled()

    refineTopicGraph.mockResolvedValue({ report: {} })
    await expect(conceptGraphFrozen(['capture', TOPIC, file, `--caller=${USER}`])).rejects.toThrow(/nothing was extracted/)
    expect(disconnect).toHaveBeenCalledTimes(2)
  })

  it('fold passes the saved extraction to a reset refinement', async () => {
    const file = path.join(dir, 'in.json')
    fs.writeFileSync(file, JSON.stringify(frozen))
    refineTopicGraph.mockResolvedValue({ report: {} })
    await conceptGraphFrozen(['fold', TOPIC, file, `--caller=${USER}`])
    expect(refineTopicGraph).toHaveBeenCalledWith(
      TOPIC,
      { _id: USER },
      undefined,
      expect.objectContaining({ reset: true, frozen })
    )
  })

  it('fold refuses a malformed file before touching the database', async () => {
    const file = path.join(dir, 'bad.json')
    fs.writeFileSync(file, '{}')
    await expect(conceptGraphFrozen(['fold', TOPIC, file, `--caller=${USER}`])).rejects.toThrow(/version/)
    expect(connect).not.toHaveBeenCalled()
  })
})
