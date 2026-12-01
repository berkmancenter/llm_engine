import path from 'path'
import { jest } from '@jest/globals'
import type { ConceptGraphPayload } from '../../../../src/types/index.types.js'
import type { ExtractionResult } from '../../../../src/services/conceptGraph/assemble.js'

/*
 * The repair pass after the cap fold (repair.ts), with the model replaced by a stand-in that answers each of the
 * three kinds of ask from a script: the fold itself, the per-survivor cohesion check and the per-misfit placement.
 * Every label is fabricated and carries no message text.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetChatPromptResponse = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule(path.resolve(process.cwd(), 'src/agents/helpers/llmChain.ts'), () => ({
  getChatPromptResponse: mockGetChatPromptResponse,
  default: { getChatPromptResponse: mockGetChatPromptResponse }
}))

const { foldToCap, setRepairControlHook } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/consolidate.ts')
)
const { REPAIR_MAX_MOVES, REPAIR_MAX_ROUNDS, REPAIR_MEMBER_THRESHOLD } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/repair.ts')
)
const { assembleGraph, emptyAssemblyReport } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/assemble.ts')
)
const { CONCEPT_CAP, SOFT_MEMBER_CAP, payloadToExtraction } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/topicGraph.ts')
)
const { artifactKind } = await import(path.resolve(process.cwd(), 'src/models/artifact.model/registry.ts'))
const { CONCEPT_GRAPH_ARTIFACT } = await import(
  path.resolve(process.cwd(), 'src/models/artifact.model/conceptGraphArtifact.ts')
)

const safety = { sourceTexts: [], knownIdentities: [] }
const validate = (payload: ConceptGraphPayload) =>
  artifactKind(CONCEPT_GRAPH_ARTIFACT)!.payloadSchema.validate(payload).error

/* ---------- fixture ---------- */

const GARDEN = 'Community gardening'
const CENTRAL = 'Credential issuance'
const ISSUANCE = ['Issuer onboarding', 'Issuer accreditation', 'Issuer audit trails', 'Issuer key rotation']

interface Spec {
  /* Members of the central survivor that really belong there. */
  fits?: string[]
  /* Members that do not, with the word they share with the garden theme so they rank first among its candidates. */
  misfits?: string[]
  /* Members already folded under the garden survivor. */
  gardenHolds?: string[]
  /* Misfits seen in both sessions (a bridge) rather than one. */
  multiSession?: string[]
  /* Two sessions: the garden survivor and the filler are only in session 1. */
  twoSessions?: boolean
  fillers?: number
  /* Gives one filler survivor a word the misfits share, so it is a second possible destination. */
  compostFiller?: boolean
  /* Names the first fillers 'Filler theme <word>', so a misfit carrying the same word has a destination of its own. */
  fillerWords?: string[]
}

interface Fixture {
  payload: ConceptGraphPayload
  /* The fold the stand-in answers with. */
  groups: string[][]
  mustRemove: number
}

const build = (spec: Spec = {}): Fixture => {
  const fits = spec.fits ?? ISSUANCE
  const misfits = spec.misfits ?? ['Compost heaps']
  const holds = spec.gardenHolds ?? []
  const multi = new Set(spec.multiSession ?? [])
  /* Own survivors: central, garden and the fillers, so that everything folded away leaves exactly the cap. */
  const fillers = spec.fillers ?? CONCEPT_CAP - 2 - (spec.twoSessions ? 1 : 0)
  const gardenish = (label: string) => /compost|seed|bed|allot|water|tool/i.test(label)
  const make = (conv: string, labels: string[], links: [string, string][]): ExtractionResult => ({
    concepts: labels.map((label) => ({
      label,
      gloss: label === GARDEN ? 'Shared beds, compost and seeds in a community.' : `About ${label.toLowerCase()}.`,
      provenance: { conversationId: conv }
    })),
    contributions: links.map(([a, b], i) => ({
      kind: `relates ${i}`,
      concepts: [a, b],
      provenance: { conversationId: conv }
    })),
    originPrompts: []
  })
  const fillerName = (i: number) => {
    if (spec.fillerWords?.[i]) return `Filler theme ${spec.fillerWords[i]}`
    if (spec.compostFiller && i === 3) return 'Compost sharing circle'
    return `Filler theme ${String(i).padStart(2, '0')}`
  }
  const filler = Array.from({ length: fillers }, (_, i) => fillerName(i))

  const one = [CENTRAL, ...fits, ...misfits, GARDEN, ...holds, ...filler, ...(spec.twoSessions ? ['Shared filler'] : [])]
  const links: [string, string][] = [
    ...fits.map((m): [string, string] => [m, CENTRAL]),
    ...[...misfits, ...holds].map((m): [string, string] => [m, gardenish(m) ? GARDEN : CENTRAL]),
    [CENTRAL, filler[0]],
    [GARDEN, filler[1]],
    ...filler.slice(1).map((m, i): [string, string] => [filler[i], m])
  ]
  const results = [make('conv-1', one, links)]
  if (spec.twoSessions) {
    results.push(
      make(
        'conv-2',
        [...multi, 'Shared filler'],
        [...multi].map((m): [string, string] => [m, 'Shared filler'])
      )
    )
  }
  const { payload } = assembleGraph(results, safety)
  const groups = [[CENTRAL, ...fits, ...misfits]]
  if (holds.length) groups.push([GARDEN, ...holds])
  return { payload, groups, mustRemove: payload.concepts.length - CONCEPT_CAP }
}

interface Script {
  /* Members the cohesion check flags (by label), for any survivor. */
  flag?: string[]
  /* The placement answer for a member: a label, 'stay', or 'first' for the first candidate listed. */
  place?: (member: string, candidates: string[]) => string
  /* Members whose proposed change the confirmation rejects. */
  reject?: string[]
  /* Members the confirmation says already fit their current theme. */
  keep?: string[]
  failOn?: 'cohesion' | 'placement' | 'confirm' | 'fold'
}

const stub = (fold: string[][], script: Script = {}) => {
  let folded = false
  const prompts = { cohesion: [] as string[], placement: [] as string[], confirm: [] as string[], fold: [] as string[] }
  mockGetChatPromptResponse.mockReset()
  mockGetChatPromptResponse.mockImplementation(async (_llm, system: string, _human, vars) => {
    if (system.includes('trimming an overgrown')) {
      prompts.fold.push(system)
      if (script.failOn === 'fold') throw new Error('model down')
      /* Answered once, in the grouping round (not the per-session or bridging ones, which have nothing to group). */
      const grouping = system.includes('Any concepts may be grouped') || system.includes('came up in the same session')
      if (folded || !grouping) return { folds: [] }
      folded = true
      return { folds: fold.map(([into, ...members]) => ({ into, fold: members })) }
    }
    if (system.includes('checking a grouping')) {
      prompts.cohesion.push(vars.theme)
      if (script.failOn === 'cohesion') throw new Error('model down')
      const listed = String(vars.concepts)
        .split('\n')
        .map((l) => /^- "(.*?)"/.exec(l)?.[1])
        .filter(Boolean)
      return { verdicts: listed.map((concept) => ({ concept, belongs: !(script.flag ?? []).includes(concept as string) })) }
    }
    if (system.includes('repairing a grouping')) {
      prompts.placement.push(String(vars.concepts))
      if (script.failOn === 'placement') throw new Error('model down')
      const blocks = String(vars.concepts).split(/\n(?=- ")/)
      return {
        placements: blocks.map((block) => {
          const concept = /^- "(.*?)"/.exec(block)![1]
          const candidates = [...block.matchAll(/^\s+\d+\. "(.*?)"/gm)].map((m) => m[1])
          return { concept, theme: (script.place ?? ((_m, c) => c[0]))(concept, candidates) }
        })
      }
    }
    if (system.includes('checking proposed changes')) {
      prompts.confirm.push(String(vars.concepts))
      if (script.failOn === 'confirm') throw new Error('model down')
      const listed = String(vars.concepts)
        .split('\n')
        .map((l) => /^- "(.*?)"/.exec(l)?.[1])
        .filter(Boolean)
      return {
        verdicts: listed.map((concept) => ({
          concept,
          better: !(script.reject ?? []).includes(concept as string),
          currentPoor: !(script.keep ?? []).includes(concept as string)
        }))
      }
    }
    throw new Error(`unexpected prompt: ${system.slice(0, 60)}`)
  })
  return prompts
}

const fold = (fixture: Fixture, scope: 'series' | 'event' = 'series', payload = fixture.payload) =>
  foldToCap({}, payload, emptyAssemblyReport(), safety, 'topic1', undefined, undefined, scope)

const placement = (payload: ConceptGraphPayload) => {
  const labels = new Map(payload.concepts.map((c) => [c.id, c.label]))
  return new Map((payload.foldedConcepts ?? []).map((f) => [f.label, labels.get(f.foldedInto)!]))
}
const membersOf = (payload: ConceptGraphPayload, survivor: string) =>
  [...placement(payload)].filter(([, s]) => s === survivor).map(([m]) => m)

describe('repair control hook (dev seam)', () => {
  afterEach(() => setRepairControlHook(undefined))

  it('hands over the same fold before and after the repair, and a throwing hook changes nothing', async () => {
    const fixture = build()
    stub(fixture.groups, { flag: ['Compost heaps'], place: (_m, c) => (c.includes(GARDEN) ? GARDEN : 'stay') })
    const events: { before: ConceptGraphPayload; after: ConceptGraphPayload; scope: string }[] = []
    setRepairControlHook((e) => {
      events.push(e)
      throw new Error('hook broke')
    })
    const { payload } = await fold(fixture, 'event')
    expect(events).toHaveLength(1)
    expect(events[0].scope).toBe('event')
    expect(placement(events[0].before).get('Compost heaps')).toBe(CENTRAL)
    expect(placement(events[0].after).get('Compost heaps')).toBe(GARDEN)
    expect(events[0].before.concepts.map((c) => c.label).sort()).toEqual(events[0].after.concepts.map((c) => c.label).sort())
    expect(payload).toEqual(events[0].after)
  })
})

describe('repair pass after the cap fold', () => {
  describe.each(['series', 'event'] as const)('scope %s', (scope) => {
    it('moves a misfit to the survivor it fits and keeps the survivors, the cap and the integrity checks', async () => {
      const fixture = build()
      stub(fixture.groups, { flag: ['Compost heaps'], place: (_m, c) => (c.includes(GARDEN) ? GARDEN : 'stay') })

      const { payload, report } = await fold(fixture, scope)

      expect(payload.concepts).toHaveLength(CONCEPT_CAP)
      expect(placement(payload).get('Compost heaps')).toBe(GARDEN)
      expect(membersOf(payload, CENTRAL).sort()).toEqual([...ISSUANCE].sort())
      /* The destination carries the member's gloss and the sources' own prose only. */
      expect(payload.concepts.find((c) => c.label === GARDEN)!.gloss).toContain('About compost heaps.')
      expect(payload.concepts.find((c) => c.label === CENTRAL)!.gloss).not.toContain('compost heaps')
      expect(payload.concepts.find((c) => c.label === GARDEN)!.foldedFrom).toContain('Compost heaps')
      expect(payload.concepts.find((c) => c.label === CENTRAL)!.foldedFrom).not.toContain('Compost heaps')
      expect(report).toMatchObject({ repairChecked: 1, repairMisfits: 1, repairMoved: 1, repairRounds: 1, forcedFolds: 0 })
      /* A model decision: never marked forced. */
      expect((payload.foldedConcepts ?? []).some((f) => f.forced)).toBe(false)
      expect(validate(payload)).toBeUndefined()
    })
  })

  it('leaves the fold exactly as it was when every member fits (series regression)', async () => {
    const fixture = build()
    const prompts = stub(fixture.groups, { flag: [] })
    const withRepair = await fold(fixture)
    expect(prompts.cohesion).toEqual([CENTRAL])
    expect(prompts.placement).toHaveLength(0)

    /* The same fold with nothing to repair: no more than the repair counters differ. */
    stub(fixture.groups, { failOn: 'cohesion' })
    const failed = await fold(fixture)
    expect(withRepair.payload).toEqual(failed.payload)
    expect({ ...withRepair.report, repairChecked: 0, repairRounds: 0 }).toEqual(failed.report)
    expect(withRepair.report).toMatchObject({ repairMisfits: 0, repairMoved: 0, repairRounds: 1 })
    expect(withRepair.report.repairChecked).toBe(1)
  })

  it('does not move a member whose proposed change the confirmation rejects', async () => {
    const fixture = build()
    const prompts = stub(fixture.groups, { flag: ['Compost heaps'], place: () => GARDEN, reject: ['Compost heaps'] })
    const { payload, report } = await fold(fixture)
    expect(prompts.confirm).toHaveLength(1)
    expect(prompts.confirm[0]).toContain(`Proposed theme: "${GARDEN}"`)
    expect(placement(payload).get('Compost heaps')).toBe(CENTRAL)
    expect(report).toMatchObject({ repairMisfits: 1, repairMoved: 0 })
  })

  it('does not judge a member again once it has been moved in the same round', async () => {
    const fixture = build({ misfits: ['Compost heaps', 'Seed swaps'], fits: ISSUANCE })
    const prompts = stub(fixture.groups, { flag: ['Compost heaps', 'Seed swaps'], place: (_m, c) => c[0] })
    const { report } = await fold(fixture)
    /* One cohesion ask for the central survivor; the garden survivor (now holding both) is not asked about them. */
    expect(prompts.cohesion).toEqual([CENTRAL])
    expect(report.repairMoved).toBe(2)
  })

  it('does not move a member whose current home the confirmation says is a defensible fit', async () => {
    const fixture = build()
    stub(fixture.groups, { flag: ['Compost heaps'], place: () => GARDEN, keep: ['Compost heaps'] })
    const { payload, report } = await fold(fixture)
    expect(placement(payload).get('Compost heaps')).toBe(CENTRAL)
    expect(report).toMatchObject({ repairMisfits: 1, repairMoved: 0 })
  })

  it('never offers a destination that shares no word and no neighbour with the member', async () => {
    const fixture = build({ misfits: ['Gadget wrangling'] })
    const prompts = stub(fixture.groups, { flag: ['Gadget wrangling'], place: (_m, c) => c[0] ?? 'stay' })
    const { payload, report } = await fold(fixture)
    expect(prompts.placement).toHaveLength(0)
    expect(placement(payload).get('Gadget wrangling')).toBe(CENTRAL)
    expect(report).toMatchObject({ repairMisfits: 1, repairMoved: 0 })
  })

  it('honours "stay": nothing moves', async () => {
    const fixture = build()
    stub(fixture.groups, { flag: ['Compost heaps'], place: () => 'stay' })
    const { payload, report } = await fold(fixture)
    expect(placement(payload).get('Compost heaps')).toBe(CENTRAL)
    expect(report).toMatchObject({ repairMisfits: 1, repairMoved: 0, repairRounds: 1 })
  })

  it('ignores a destination that was not offered', async () => {
    const fixture = build()
    stub(fixture.groups, { flag: ['Compost heaps'], place: () => 'Invented theme' })
    const { payload, report } = await fold(fixture)
    expect(placement(payload).get('Compost heaps')).toBe(CENTRAL)
    expect(report.repairMoved).toBe(0)
  })

  it('only checks a small survivor when one of its members looks loose', async () => {
    /* Four members, all sharing words with the survivor: not checked. */
    const quiet = build({ fits: ISSUANCE.slice(0, 3), misfits: ['Issuer reminders'] })
    const prompts = stub(quiet.groups, {})
    await fold(quiet)
    expect(prompts.cohesion).toHaveLength(0)

    /* One loose member (nothing in common with the survivor): checked, and its misfit can be moved. */
    const loose = build({ fits: ISSUANCE.slice(0, 3), misfits: ['Compost heaps'] })
    const looseStub = stub(loose.groups, {
      flag: ['Compost heaps'],
      place: (_m, c) => (c.includes(GARDEN) ? GARDEN : 'stay')
    })
    const result = await fold(loose)
    expect(looseStub.cohesion).toEqual([CENTRAL])
    expect(placement(result.payload).get('Compost heaps')).toBe(GARDEN)
    expect(REPAIR_MEMBER_THRESHOLD).toBe(4)
  })

  it('never moves a multi-session member into a single-session survivor', async () => {
    const fixture = build({ misfits: ['Compost heaps'], multiSession: ['Compost heaps'], twoSessions: true })
    const prompts = stub(fixture.groups, { flag: ['Compost heaps'], place: () => GARDEN })

    const { payload, report } = await fold(fixture)

    expect(payload.concepts).toHaveLength(CONCEPT_CAP)
    /* Garden is session 1 only: it is not even offered, and naming it anyway moves nothing. */
    expect(prompts.placement.join('\n')).not.toContain(GARDEN)
    expect(placement(payload).get('Compost heaps')).toBe(CENTRAL)
    expect(report.repairMoved).toBe(0)
    for (const f of payload.foldedConcepts ?? []) {
      const survivor = payload.concepts.find((c) => c.id === f.foldedInto)!
      if ((f.conversationIds?.length ?? 0) > 1) expect(survivor.conversationIds!.length).toBeGreaterThan(1)
    }
  })

  it('never makes a destination exceed the soft member cap', async () => {
    const holds = ['Seed swaps', 'Raised beds', 'Allotment waitlists', 'Watering rotas', 'Tool libraries'].slice(
      0,
      SOFT_MEMBER_CAP
    )
    const fixture = build({ gardenHolds: holds })
    const prompts = stub(fixture.groups, { flag: ['Compost heaps'], place: () => GARDEN })

    const { payload, report } = await fold(fixture)

    expect(membersOf(payload, GARDEN)).toHaveLength(SOFT_MEMBER_CAP)
    expect(prompts.placement.join('\n')).not.toContain(`"${GARDEN}"`)
    expect(placement(payload).get('Compost heaps')).toBe(CENTRAL)
    expect(report.repairMoved).toBe(0)
  })

  it('keeps the survivor count, whatever it moves', async () => {
    const fixture = build({ misfits: ['Compost heaps', 'Seed swaps'], fits: ISSUANCE })
    const noRepair = await (async () => {
      stub(fixture.groups, { failOn: 'cohesion' })
      return fold(fixture)
    })()
    stub(fixture.groups, { flag: ['Compost heaps', 'Seed swaps'], place: (_m, c) => c[0] })
    const repaired = await fold(fixture)
    expect(repaired.payload.concepts.map((c) => c.id).sort()).toEqual(noRepair.payload.concepts.map((c) => c.id).sort())
    expect(repaired.payload.foldedConcepts).toHaveLength(noRepair.payload.foldedConcepts!.length)
    expect(repaired.report.foldedConcepts).toBe(noRepair.report.foldedConcepts)
    expect(repaired.report.repairMoved).toBe(2)
  })

  it('stops at its move limit', async () => {
    const limit = REPAIR_MAX_MOVES.event
    /* More misfits than the limit, each with a destination of its own that it shares a word with. */
    const words = [
      'amber',
      'basalt',
      'cobalt',
      'dune',
      'ember',
      'fjord',
      'granite',
      'harbor',
      'indigo',
      'juniper',
      'kelp',
      'lagoon'
    ]
    expect(words.length).toBeGreaterThan(limit)
    const misfits = words.map((w) => `Mulch ${w}`)
    const fixture = build({ fits: [], misfits, fillerWords: words })
    const prompts = stub(fixture.groups, {
      flag: misfits,
      place: (m, c) => c.find((t) => t.endsWith(m.split(' ')[1])) ?? 'stay'
    })

    const { payload, report } = await fold(fixture, 'event')

    expect(REPAIR_MAX_MOVES).toEqual({ series: 8, event: 8 })
    expect(report.repairMisfits).toBe(words.length)
    expect(report.repairMoved).toBe(limit)
    /* The unmoved misfits are left where the fold put them, and no further round is spent on them. */
    expect(membersOf(payload, CENTRAL)).toHaveLength(words.length - limit)
    expect(prompts.placement).toHaveLength(report.repairRounds)
    expect(report.repairRounds).toBeLessThanOrEqual(REPAIR_MAX_ROUNDS)
    expect(payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(validate(payload)).toBeUndefined()
  })

  it('uses a second round for a move the first round could not make, and no third', async () => {
    const holds = ['Seed swaps', 'Raised beds', 'Allotment waitlists']
    const misfits = ['Compost heap a', 'Compost heap b', 'Compost heap c', 'Compost heap d']
    const fixture = build({ fits: ISSUANCE, misfits, gardenHolds: holds, compostFiller: true })
    /* Everyone asks for the garden: room for two, the others are retried against what is still free. */
    stub(fixture.groups, { flag: misfits, place: (_m, c) => (c.includes(GARDEN) ? GARDEN : c[0]) })

    const { payload, report } = await fold(fixture)

    expect(report.repairRounds).toBe(2)
    expect(report.repairMoved).toBe(misfits.length)
    expect(membersOf(payload, GARDEN)).toHaveLength(SOFT_MEMBER_CAP)
    expect(placement(payload).get('Compost heap a')).toBe(GARDEN)
    expect(payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(validate(payload)).toBeUndefined()
  })

  it.each(['cohesion', 'placement', 'confirm'] as const)(
    'fails open when the %s ask errors: the fold stands',
    async (failOn) => {
      const fixture = build()
      stub(fixture.groups, { flag: ['Compost heaps'], place: () => GARDEN, failOn })
      const failed = await fold(fixture)
      stub(fixture.groups, { failOn: 'cohesion' })
      const plain = await fold(fixture)

      expect(failed.payload).toEqual(plain.payload)
      expect(failed.report.repairMoved).toBe(0)
      expect(placement(failed.payload).get('Compost heaps')).toBe(CENTRAL)
    }
  )

  it('skips the repair when the fold model is down (the fallback folds, nothing is asked twice)', async () => {
    const fixture = build()
    const prompts = stub(fixture.groups, { failOn: 'fold' })
    const { payload, report } = await fold(fixture)
    expect(payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(prompts.cohesion).toHaveLength(0)
    expect(report.repairChecked).toBe(0)
    expect(report.forcedFolds).toBe(fixture.mustRemove)
  })

  it('makes a repaired placement sticky: re-applying the records keeps it, with no fold and no repair needed', async () => {
    const fixture = build()
    stub(fixture.groups, { flag: ['Compost heaps'], place: () => GARDEN })
    const { payload } = await fold(fixture)
    expect(placement(payload).get('Compost heaps')).toBe(GARDEN)

    /* A later run seeds assembly with the records alone, as an event re-run does. */
    const records = (payloadToExtraction(payload).foldedConcepts ?? []).map((r) => ({ ...r, contributions: undefined }))
    const again = assembleGraph(
      [
        { concepts: [], contributions: [], originPrompts: [], foldedConcepts: records },
        payloadToExtraction(fixture.payload)
      ],
      safety
    ).payload
    expect(again.concepts).toHaveLength(CONCEPT_CAP)
    expect(placement(again)).toEqual(placement(payload))

    /* And a later fold of the same graph does not re-ask about members that were already placed. */
    const prompts = stub([], { flag: ['Compost heaps'], place: () => CENTRAL })
    const rerun = await fold(fixture, 'series', again)
    expect(prompts.cohesion).toHaveLength(0)
    expect(placement(rerun.payload).get('Compost heaps')).toBe(GARDEN)
  })
})
