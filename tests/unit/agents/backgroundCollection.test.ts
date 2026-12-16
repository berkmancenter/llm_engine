/* eslint-disable security/detect-non-literal-fs-filename */
import { jest } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'

const ragDocumentsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-engine-background-collection-test-'))
process.env.RAG_DOCUMENTS_PATH = ragDocumentsPath

const { default: backgroundCollection, BACKGROUND_DOCS_BASE } = await import(
  '../../../src/agents/helpers/backgroundCollection.js'
)
const { default: rag } = await import('../../../src/agents/helpers/rag.js')

const CONVERSATION_ID = 'conv-background-collection-test'

describe('loadUrlContentIntoChroma', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID), { recursive: true, force: true })
  })

  afterAll(() => {
    fs.rmSync(ragDocumentsPath, { recursive: true, force: true })
  })

  it('tags embedded chunks with the resource URL, not the internal cache filename', async () => {
    const addTextsSpy = jest.spyOn(rag, 'addTextsToVectorStore').mockResolvedValue(undefined)
    const dir = path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'abc.url.txt'), 'cached article text')

    await backgroundCollection.loadUrlContentIntoChroma(CONVERSATION_ID, {
      source: 'speaker',
      category: 'referenced',
      participantVisible: true,
      title: 'Some Article',
      url: 'https://example.com/article',
      fileName: 'abc.url.txt'
    })

    expect(addTextsSpy).toHaveBeenCalledTimes(1)
    const { metadataFn } = addTextsSpy.mock.calls[0][2]!
    const taggedDoc = metadataFn({ pageContent: 'cached article text', metadata: {} })

    expect(taggedDoc.metadata.url).toBe('https://example.com/article')
  })
})
