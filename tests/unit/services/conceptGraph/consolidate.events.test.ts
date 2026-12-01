import path from 'path'
import { jest } from '@jest/globals'
import type { ConceptGraphPayload } from '../../../../src/types/index.types.js'
import type { ExtractionResult } from '../../../../src/services/conceptGraph/assemble.js'

/*
 * foldToCap over series of 3, 5, 8, 12 and 15 events, built from fabricated fixtures: every label is an
 * obviously fake "Theme NN" and carries no message text. The model is replaced by a rule-based
 * stand-in that groups by the theme number in a label (standing in for "group by meaning"), so
 * these tests check the machinery around the model: the cap, per-session budgets, bridges across
 * any subset of events, never folding a multi-session concept into a single-session one, and how
 * a newly added event is refined in. Which concepts the real model groups is not tested here.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetChatPromptResponse = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule(path.resolve(process.cwd(), 'src/agents/helpers/llmChain.ts'), () => ({
  getChatPromptResponse: mockGetChatPromptResponse,
  default: { getChatPromptResponse: mockGetChatPromptResponse }
}))

const { foldToCap, sessionBudgets, deterministicPlan, rankConcepts, stageHeadroom, proposeConsolidations } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/consolidate.ts')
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
const DISPLACEMENT_MAX = Math.ceil(CONCEPT_CAP * 0.25)

/* ---------- fixtures ---------- */

interface EventSpec {
  /* Themes only this event discusses, each described by `subs` near-restatements. */
  unique: number
  /* Themes shared with other events, by theme id: each event words them its own way. */
  shared?: string[]
  /* Unique themes that get extra connections, so they are central. */
  heavy?: number
  subs?: number
  /* Own theme ids to use instead of generated ones, to re-treat another event's themes in new words. */
  themes?: string[]
}

const conv = (e: number) => `conv-${e}`
const themeId = (event: number, i: number) => `Theme ${String(event * 20 + i).padStart(3, '0')}`

/* Concepts and contributions of one event; labels are "<theme> · e<event> · <variant>". */
const eventExtraction = (event: number, spec: EventSpec, first = 0): ExtractionResult => {
  const subs = spec.subs ?? 3
  const themes = [
    ...(spec.themes ?? Array.from({ length: spec.unique }, (_, i) => themeId(event, first + i))),
    ...(spec.shared ?? []).map((s) => `Theme ${s}`)
  ]
  const labels = themes.flatMap((t, ti) =>
    Array.from({ length: (spec.shared ?? []).some((s) => `Theme ${s}` === t) ? 2 : subs }, (_, v) => ({ t, ti, v }))
  )
  const name = ({ t, v }: { t: string; v: number }) => `${t} · e${event} · ${String.fromCharCode(97 + v)}`
  const provenance = { conversationId: conv(event) }
  const contributions: ExtractionResult['contributions'] = []
  labels.forEach((l, i) => {
    const reach = l.ti < (spec.heavy ?? 0) ? 4 : 1
    for (let j = 1; j <= reach; j += 1) {
      const other = labels[(i + j) % labels.length]
      if (other !== l) {
        contributions.push({
          kind: `links e${event} ${i}-${j}`,
          concepts: [name(l), name(other)],
          statement: `Fake statement ${event}-${i}-${j}.`,
          provenance
        })
      }
    }
  })
  return {
    concepts: labels.map((l) => ({ label: name(l), gloss: `Fake gloss for ${name(l)}.`, provenance })),
    contributions,
    originPrompts: []
  }
}

const buildSeries = (specs: EventSpec[], firstEvent = 1): ConceptGraphPayload =>
  assembleGraph(
    specs.map((spec, i) => eventExtraction(firstEvent + i, spec)),
    safety
  ).payload

const sessionLabels = (events: number) =>
  new Map(
    Array.from({ length: events }, (_, e) => [conv(e + 1), `Session ${e + 1} (2026-${String(e + 1).padStart(2, '0')}-01)`])
  )

/* 3 events, 17 themes of their own, 4 shared in every subset of events: S1 {1,2}, S2 {2,3}, S3 {1,3}, S4 {1,2,3}. */
const THREE: EventSpec[] = [
  { unique: 6, shared: ['901', '903', '904'], heavy: 2 },
  { unique: 6, shared: ['901', '902', '904'], heavy: 2 },
  { unique: 5, shared: ['902', '903', '904'], heavy: 2 }
]
/* 5 events, 15 own themes, 5 shared. */
const FIVE: EventSpec[] = [
  { unique: 3, shared: ['901', '903', '905'], heavy: 1 },
  { unique: 3, shared: ['901', '902', '905'], heavy: 1 },
  { unique: 3, shared: ['902', '903', '905'], heavy: 1 },
  { unique: 3, shared: ['904', '905'], heavy: 1 },
  { unique: 3, shared: ['903', '904', '905'], heavy: 1 }
]
/* 8 events, deliberately more themes (30) than the cap: the cap must hold anyway. */
const EIGHT: EventSpec[] = Array.from({ length: 8 }, (_, i) => ({
  unique: 3,
  shared: [
    ['901', '905'],
    ['901', '902'],
    ['902'],
    ['902', '903'],
    ['903', '904'],
    ['903', '906'],
    ['904', '906'],
    ['905', '906']
  ][i],
  heavy: 1,
  subs: 2
}))

/* 12 and 15 events: the most a series is expected to hold (no pagination or other scaling is built beyond ~15). Each
   event has 2 own themes and 2 of 6 shared ones, rotating, so the series is far over the cap at both sizes. */
const ringOf = (events: number): EventSpec[] =>
  Array.from({ length: events }, (_, i) => ({
    unique: 2,
    shared: [`90${(i % 6) + 1}`, `90${((i + 2) % 6) + 1}`],
    heavy: 1,
    subs: 2
  }))
const TWELVE = ringOf(12)
const FIFTEEN = ringOf(15)

/* ---------- a rule-based stand-in for the model ---------- */

interface Item {
  label: string
  theme: string
  degree: number
  sessions: number
  foldable: boolean
}
const parseItems = (text: string): Item[] =>
  text
    .split('\n')
    .filter((line) => line.startsWith('- "'))
    .map((line) => {
      const label = /^- "([^"]+)"/.exec(line)![1]
      return {
        label,
        theme: label.split(' · ')[0],
        degree: Number(/connects to (\d+)/.exec(line)?.[1] ?? 0),
        sessions: Number(/sessions (\d+)/.exec(line)?.[1] ?? 0),
        foldable: line.includes('may be folded away')
      }
    })

const calls: { mode: string; mustRemove: number; items: Item[] }[] = []
const MODE_MARKERS: [string, string][] = [
  ['came up in one session', 'session'],
  ['came up in the same session', 'event'],
  ['come from several sessions', 'bridge'],
  ['one or more new sessions have just been added', 'newcomer'],
  ['need room on it', 'displace']
]
const modeOf = (system: string) => MODE_MARKERS.find(([marker]) => system.includes(marker))?.[1] ?? 'tighten'

const standIn = async (...args: unknown[]) => {
  const mode = modeOf(String(args[1]))
  const vars = args[3] as { concepts: string; mustRemove: string }
  const need = Number(vars.mustRemove)
  const items = parseItems(vars.concepts)
  calls.push({ mode, mustRemove: need, items })
  const restricted = items.some((i) => i.foldable)
  const canFold = (i: Item) => !restricted || i.foldable
  const used = new Set<string>()
  const groups = new Map<string, string[]>()
  const fold = (into: Item, member: Item) => {
    if (used.has(member.label) || used.has(into.label) || into === member) return false
    used.add(member.label)
    groups.set(into.label, [...(groups.get(into.label) ?? []), member.label])
    return true
  }
  const removed = () => [...groups.values()].reduce((n, g) => n + g.length, 0)
  const byTheme = new Map<string, Item[]>()
  for (const i of items) byTheme.set(i.theme, [...(byTheme.get(i.theme) ?? []), i])
  const central = (a: Item, b: Item) => b.sessions - a.sessions || b.degree - a.degree || a.label.localeCompare(b.label)

  for (const mates of byTheme.values()) {
    if (mates.length < 2) continue
    const survivor = [...mates].sort(central)[0]
    for (const m of mates) if (canFold(m) && removed() < need) fold(survivor, m)
  }
  if (mode === 'tighten' || mode === 'event' || mode === 'newcomer' || mode === 'displace') {
    // whatever is still needed: the least central foldable concepts into the most central others, in turn
    const sinks = items.filter((i) => !i.foldable || mode === 'tighten').sort(central)
    let turn = 0
    for (const m of items.filter((i) => canFold(i))) {
      if (removed() >= need) break
      for (let k = 0; k < sinks.length; k += 1) {
        const into = sinks[(turn + k) % sinks.length]
        if (into.label !== m.label && fold(into, m)) {
          turn += 1
          break
        }
      }
    }
  }
  return { folds: [...groups].map(([into, members]) => ({ into, fold: members })) }
}

beforeEach(() => {
  mockGetChatPromptResponse.mockReset()
  mockGetChatPromptResponse.mockImplementation(standIn)
  calls.length = 0
})

const fold = (payload: ConceptGraphPayload, events: number, settled?: Set<string>) =>
  foldToCap({}, payload, emptyAssemblyReport(), safety, 'topic1', sessionLabels(events), settled)

const survivorsOf = (payload: ConceptGraphPayload) => new Map(payload.concepts.map((c) => [c.id, c]))
const sessionsOfLabel = (payload: ConceptGraphPayload, label: string) =>
  new Set(payload.concepts.find((c) => c.label === label)?.conversationIds ?? [])

/* ---------- budgets ---------- */

describe('sessionBudgets', () => {
  const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0)

  it('shares the slots in proportion to unique material', () => {
    const budgets = sessionBudgets(
      new Map([
        ['a', 30],
        ['b', 30],
        ['c', 30]
      ]),
      27,
      3
    )
    expect([...budgets.values()]).toEqual([9, 9, 9])
    const uneven = sessionBudgets(
      new Map([
        ['a', 40],
        ['b', 20]
      ]),
      30,
      3
    )
    // each gets its floor of 3, then the other 24 in proportion to what each has beyond it
    expect(uneven.get('a')).toBe(19)
    expect(uneven.get('b')).toBe(11)
  })

  it('never squeezes a session with little unique material, and hands its surplus to the others', () => {
    const budgets = sessionBudgets(
      new Map([
        ['a', 40],
        ['b', 40],
        ['c', 2]
      ]),
      28,
      3
    )
    expect(budgets.get('c')).toBe(2)
    expect(budgets.get('a')! + budgets.get('b')!).toBe(26)
    expect(total(budgets)).toBeLessThanOrEqual(28)
  })

  it('never gives a session more than it brought, and gives an empty one nothing', () => {
    const budgets = sessionBudgets(
      new Map([
        ['a', 3],
        ['b', 0],
        ['c', 4]
      ]),
      28,
      3
    )
    expect(budgets.get('a')).toBe(3)
    expect(budgets.get('b')).toBe(0)
    expect(budgets.get('c')).toBe(4)
  })

  it('keeps the floor but still sums to at most the slots as events are added', () => {
    for (const events of [2, 3, 5, 8, 12, 20]) {
      const unique = new Map(Array.from({ length: events }, (_, i) => [`e${i}`, 10 + i * 3]))
      const floor = Math.min(3, Math.floor(28 / events))
      const budgets = sessionBudgets(unique, 28, floor)
      expect(total(budgets)).toBeLessThanOrEqual(28)
      for (const [id, n] of budgets) expect(n).toBeGreaterThanOrEqual(Math.min(floor, unique.get(id)!))
    }
  })

  /* The floor of 3 per event cannot hold once events x 3 passes the slots (15 events x 3 = 45 > 36): it degrades to
     what the slots allow, floor(slots / events), and the budgets never sum to more than the slots, which are at most
     1.5 x the cap (36 for a cap of 24) and are folded down to the cap by the later stages. */
  it.each([12, 15])('degrades the floor sensibly for %i events and never exceeds the slots', (events) => {
    const slots = Math.ceil(CONCEPT_CAP * stageHeadroom(events))
    expect(slots).toBeLessThanOrEqual(Math.ceil(CONCEPT_CAP * 1.5))
    const floor = Math.min(3, Math.floor(slots / events))
    expect(floor).toBe(events === 15 ? 2 : 3)
    const unique = new Map(Array.from({ length: events }, (_, i) => [`e${i}`, 4 + (i % 5)]))
    const budgets = sessionBudgets(unique, slots, floor)
    expect(total(budgets)).toBeLessThanOrEqual(slots)
    for (const [id, n] of budgets) {
      expect(n).toBeGreaterThanOrEqual(Math.min(floor, unique.get(id)!))
      expect(n).toBeLessThanOrEqual(unique.get(id)!)
    }
  })

  it('is deterministic and does not depend on the order sessions were met in', () => {
    const entries: [string, number][] = [
      ['a', 11],
      ['b', 17],
      ['c', 13],
      ['d', 9],
      ['e', 12]
    ]
    const forward = sessionBudgets(new Map(entries), 23, 3)
    const reversed = sessionBudgets(new Map([...entries].reverse()), 23, 3)
    expect([...forward].sort()).toEqual([...reversed].sort())
    expect(sessionBudgets(new Map(entries), 23, 3)).toEqual(forward)
  })
})

/* ---------- a build over N events ---------- */

describe.each([
  ['3 events', THREE],
  ['5 events', FIVE],
  ['8 events', EIGHT],
  ['12 events', TWELVE],
  ['15 events', FIFTEEN]
])('folding a series of %s', (_name, specs) => {
  const events = specs.length

  it('holds the cap, leaves a valid graph and keeps every statement attributable to a survivor', async () => {
    const payload = buildSeries(specs)
    expect(payload.concepts.length).toBeGreaterThan(CONCEPT_CAP)
    const { payload: folded, report } = await fold(payload, events)

    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    expect(validate(folded)).toBeUndefined()
    expect(report.foldedConcepts).toBe(payload.concepts.length - folded.concepts.length)
    const ids = new Set(folded.concepts.map((c) => c.id))
    for (const record of folded.foldedConcepts ?? []) expect(ids.has(record.foldedInto)).toBe(true)
    for (const k of folded.contributions) for (const id of k.concepts) expect(ids.has(id)).toBe(true)
  })

  it('stays within each session budget in the per-session stage', async () => {
    const payload = buildSeries(specs)
    await fold(payload, events)
    const sessionCalls = calls.filter((c) => c.mode === 'session')
    expect(sessionCalls.length).toBeGreaterThan(0)
    const solo = payload.concepts.filter((c) => c.conversationIds?.length === 1)
    const slots = Math.ceil(CONCEPT_CAP * stageHeadroom(events)) - (payload.concepts.length - solo.length)
    const floor = Math.min(3, Math.floor(slots / events))
    for (const call of sessionCalls) {
      // an ask never takes a session below its floor
      expect(call.items.length - call.mustRemove).toBeGreaterThanOrEqual(Math.min(floor, call.items.length - 1))
    }
    // no ask can reach past one session, however many there are
    for (const call of sessionCalls) {
      expect(new Set(call.items.map((i) => /· (e\d+) ·/.exec(i.label)![1])).size).toBe(1)
    }
  })

  it('never folds a multi-session concept into a single-session survivor', async () => {
    const payload = buildSeries(specs)
    const { payload: folded } = await fold(payload, events)
    const byId = survivorsOf(folded)
    const before = new Map(payload.concepts.map((c) => [c.id, c]))
    for (const record of folded.foldedConcepts ?? []) {
      const member = before.get(record.id ?? '')
      const survivor = byId.get(record.foldedInto)!
      if (member && (member.conversationIds?.length ?? 0) > 1) {
        expect(survivor.conversationIds!.length).toBeGreaterThan(1)
      }
    }
  })

  it('is deterministic given the same model answers', async () => {
    const first = await fold(buildSeries(specs), events)
    const second = await fold(buildSeries(specs), events)
    expect(second.payload.concepts.map((c) => c.id)).toEqual(first.payload.concepts.map((c) => c.id))
    expect(second.report).toEqual(first.report)
  })
})

describe('bridges across subsets of events', () => {
  it('joins themes shared by 2 of 3 events, by a different pair each, and by all three', async () => {
    const { payload: folded, report } = await fold(buildSeries(THREE), 3)
    const subsets = new Set(
      folded.concepts.map((c) => (c.conversationIds ?? []).slice().sort().join('+')).filter((s) => s.includes('+'))
    )
    // S1 {1,2}, S2 {2,3}, S3 {1,3}, S4 {1,2,3}
    expect(subsets).toEqual(new Set(['conv-1+conv-2', 'conv-2+conv-3', 'conv-1+conv-3', 'conv-1+conv-2+conv-3']))
    expect(report.bridgeGroups).toBeGreaterThanOrEqual(4)
    // a group spans several events: the theme shared by all three ends up under one survivor
    const all = folded.concepts.filter((c) => c.conversationIds?.length === 3)
    expect(all.length).toBeGreaterThanOrEqual(1)
  })

  it('finds a theme shared by a non-adjacent trio of five events', async () => {
    const { payload: folded } = await fold(buildSeries(FIVE), 5)
    const trio = folded.concepts.filter((c) => {
      const s = new Set(c.conversationIds)
      return s.has('conv-1') && s.has('conv-3') && s.has('conv-5')
    })
    expect(trio.length).toBeGreaterThanOrEqual(1)
  })

  it('does not bridge themes that no two events share', async () => {
    const solitary = buildSeries(Array.from({ length: 5 }, () => ({ unique: 5, subs: 2 })))
    const { payload: folded, report } = await fold(solitary, 5)
    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    expect(report.bridgeGroups).toBe(0)
  })
})

/* ---------- adding an event to an established series ---------- */

describe('adding event N+1 by an ordinary refinement', () => {
  /* The refinement path: the stored graph is re-read as an extraction, merged with the new event's, and folded. */
  const refine = async (stored: ConceptGraphPayload, newEvent: ExtractionResult, events: number) => {
    const merged = assembleGraph([payloadToExtraction(stored), newEvent], safety).payload
    const settled = new Set(stored.concepts.map((c) => c.id))
    const result = await fold(merged, events, settled)
    return { merged, settled, ...result }
  }

  const established = async (specs: EventSpec[]) => (await fold(buildSeries(specs), specs.length)).payload

  const survivingEstablished = (settled: Set<string>, folded: ConceptGraphPayload) =>
    [...settled].filter((id) => folded.concepts.some((c) => c.id === id))

  it('earns a genuinely new topical event survivors by displacing only the least central established ones', async () => {
    const stored = await established(THREE)
    expect(stored.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    // fill the map so there are no free slots: the new event has to displace
    const full = (await established([...THREE, { unique: 4, heavy: 1 }])).concepts.length
    expect(full).toBeLessThanOrEqual(CONCEPT_CAP)
    const base = await established([...THREE, { unique: 4, heavy: 1 }])
    const newEvent = eventExtraction(5, { unique: 8, heavy: 2 })
    calls.length = 0
    const { merged, settled, payload: folded, report } = await refine(base, newEvent, 5)

    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    expect(validate(folded)).toBeUndefined()
    // the new event earned survivors of its own
    const fresh = folded.concepts.filter((c) => !settled.has(c.id))
    expect(fresh.length).toBeGreaterThanOrEqual(3)
    expect(fresh.every((c) => c.conversationIds?.length === 1 && c.conversationIds[0] === 'conv-5')).toBe(true)
    // displacement is bounded and takes only the least central established concepts
    const gone = [...settled].filter((id) => !folded.concepts.some((c) => c.id === id))
    expect(gone.length).toBe(report.displacedConcepts)
    expect(gone.length).toBeLessThanOrEqual(DISPLACEMENT_MAX)
    const order = rankConcepts(merged)
      .filter((c) => settled.has(c.id))
      .map((c) => c.id)
    const pool = new Set(order.slice(0, 2 * gone.length))
    for (const id of gone) expect(pool.has(id)).toBe(true)
    // nothing established was folded by the new-concept steps: only displace asks may touch an established concept
    for (const call of calls.filter((c) => c.mode === 'bridge' || c.mode === 'newcomer')) {
      expect(call.items.some((i) => i.foldable)).toBe(true)
    }
  })

  it('does not churn the folds or survivors that were already there', async () => {
    const base = await established([...THREE, { unique: 4, heavy: 1 }])
    const { settled, payload: folded } = await refine(base, eventExtraction(5, { unique: 8, heavy: 2 }), 5)
    const kept = survivingEstablished(settled, folded)
    expect(kept.length).toBeGreaterThanOrEqual(settled.size - DISPLACEMENT_MAX)
    // every earlier fold record still points at the same survivor, unless that survivor was displaced
    const displacedIds = new Set([...settled].filter((id) => !kept.includes(id)))
    const after = new Map((folded.foldedConcepts ?? []).map((f) => [f.label, f.foldedInto]))
    for (const record of base.foldedConcepts ?? []) {
      if (displacedIds.has(record.foldedInto)) continue
      expect(after.get(record.label)).toBe(record.foldedInto)
    }
    // labels of kept survivors are unchanged
    const labelBefore = new Map(base.concepts.map((c) => [c.id, c.label]))
    for (const c of folded.concepts.filter((x) => settled.has(x.id))) expect(c.label).toBe(labelBefore.get(c.id))
  })

  it('adds little for a nearly duplicate event: it bridges into what is there and displaces nothing', async () => {
    const base = await established([...THREE, { unique: 4, heavy: 1 }])
    // event 5 re-treats three themes of event 1 in other words, plus one genuinely new theme of its own
    const restated = eventExtraction(5, {
      unique: 0,
      themes: ['Theme 020', 'Theme 021', 'Theme 022', 'Theme 100'],
      heavy: 1,
      subs: 1
    })
    const { settled, payload: folded, report } = await refine(base, restated, 5)

    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    expect(survivingEstablished(settled, folded)).toHaveLength(settled.size - report.displacedConcepts)
    expect(report.displacedConcepts).toBeLessThanOrEqual(1)
    const fresh = folded.concepts.filter((c) => !settled.has(c.id))
    expect(fresh.length).toBeLessThanOrEqual(1)
  })

  it('uses the free slots before displacing anything established', async () => {
    const base = buildSeries([
      { unique: 5, subs: 2, heavy: 1 },
      { unique: 5, subs: 2, heavy: 1 }
    ])
    expect(base.concepts.length).toBe(20)
    const { settled, payload: folded, report } = await refine(base, eventExtraction(5, { unique: 8, subs: 1 }), 5)

    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    const fresh = folded.concepts.filter((c) => !settled.has(c.id))
    // 4 slots were free; the new event's proportional share is 7 of 24, so at most 3 are displaced
    expect(fresh.length).toBeGreaterThanOrEqual(CONCEPT_CAP - 20)
    expect(report.displacedConcepts).toBe(fresh.length - (CONCEPT_CAP - 20))
    expect(report.displacedConcepts).toBeLessThanOrEqual(3)
  })

  it('holds the cap and a bounded displacement as events 6, 7 and 8 are refined in one after another', async () => {
    let stored = await established([...FIVE])
    for (const event of [6, 7, 8]) {
      const before = new Set(stored.concepts.map((c) => c.id))
      const { payload: folded } = await refine(
        stored,
        eventExtraction(event, { unique: 3, shared: ['901', '905'], heavy: 1, subs: 2 }),
        event
      )
      expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
      expect(validate(folded)).toBeUndefined()
      expect([...before].filter((id) => !folded.concepts.some((c) => c.id === id)).length).toBeLessThanOrEqual(
        DISPLACEMENT_MAX
      )
      stored = folded
    }
  })

  it('still lands on the cap when the model is down', async () => {
    const base = await established([...THREE, { unique: 4, heavy: 1 }])
    mockGetChatPromptResponse.mockRejectedValue(new Error('model unavailable'))
    const { payload: folded, settled, report } = await refine(base, eventExtraction(5, { unique: 8, heavy: 2 }), 5)
    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    expect(report.forcedFolds).toBeGreaterThan(0)
    // the fallback keeps the new event's earned survivors rather than folding the whole event away
    expect(folded.concepts.filter((c) => !settled.has(c.id)).length).toBeGreaterThanOrEqual(3)
  })
})

/* ---------- the deterministic parts ---------- */

describe('deterministic parts', () => {
  it('rankConcepts and deterministicPlan do not depend on the order concepts arrived in', () => {
    const payload = buildSeries(THREE)
    const shuffled: ConceptGraphPayload = { ...payload, concepts: [...payload.concepts].reverse() }
    expect(rankConcepts(shuffled).map((c) => c.id)).toEqual(rankConcepts(payload).map((c) => c.id))
    expect(deterministicPlan(shuffled, 20)).toEqual(deterministicPlan(payload, 20))
    expect(deterministicPlan(payload, 20)).toEqual(deterministicPlan(payload, 20))
  })

  it('the refinement fallback keeps the new event ahead of displacing more than the bound', () => {
    const base = buildSeries(THREE)
    const settled = new Set(base.concepts.map((c) => c.id))
    const merged = assembleGraph([payloadToExtraction(base), eventExtraction(5, { unique: 12, heavy: 1 })], safety).payload
    const count = merged.concepts.length - CONCEPT_CAP
    const plan = deterministicPlan(merged, count, settled)
    expect(plan.reduce((n, g) => n + g.length - 1, 0)).toBe(count)
    const members = new Set(plan.flatMap(([, ...m]) => m))
    const folded = merged.concepts.filter((c) => members.has(c.label))
    expect(folded.filter((c) => settled.has(c.id)).length).toBeLessThanOrEqual(Math.max(count, 0))
    expect(Math.max(...plan.map((g) => g.length - 1))).toBeLessThanOrEqual(SOFT_MEMBER_CAP + 8)
  })
})

describe('diverse events: the prompt and the restricted ask', () => {
  const concepts = [
    {
      label: 'Fake A',
      degree: 3,
      sessions: 1,
      sessionLabels: ['Session 1 (2026-01-01)'],
      sessionIds: ['c1'],
      foldable: false
    },
    {
      label: 'Fake B',
      degree: 1,
      sessions: 1,
      sessionLabels: ['Session 4 (2026-04-01)'],
      sessionIds: ['c4'],
      foldable: true
    },
    {
      label: 'Fake C',
      degree: 1,
      sessions: 1,
      sessionLabels: ['Session 5 (2026-05-01)'],
      sessionIds: ['c5'],
      foldable: false
    }
  ]

  it('asks to group by meaning and keeps framings apart, with the opposed-positions veto', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })
    for (const mode of ['session', 'bridge', 'tighten', 'event', 'newcomer', 'displace']) {
      await proposeConsolidations({}, concepts, { cap: 1, mustRemove: 1, mode })
    }
    for (const [, system] of mockGetChatPromptResponse.mock.calls) {
      expect(system).toContain('Group by meaning, never by wording')
      expect(system).toContain('opposed or clearly different stances')
      expect(system).toContain('two ideas that are opposed')
    }
  })

  it('shows sessions by number and date only, and marks what may be folded away', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })
    await proposeConsolidations({}, concepts, { cap: 1, mustRemove: 1, mode: 'newcomer' })
    const listed = mockGetChatPromptResponse.mock.calls[0][3].concepts as string
    expect(listed).toContain('Session 4 (2026-04-01)')
    expect(listed.split('\n').filter((l) => l.includes('may be folded away'))).toHaveLength(1)
  })

  it('ignores a proposal that folds away a concept the ask did not release', async () => {
    mockGetChatPromptResponse.mockResolvedValue({
      folds: [{ into: 'Fake C', fold: ['Fake A', 'Fake B'] }]
    })
    const { groups } = await proposeConsolidations({}, concepts, { cap: 1, mustRemove: 1, mode: 'newcomer' })
    expect(groups).toEqual([['Fake C', 'Fake B']])
  })

  it('leaves more room for bridging as events are added, within a bound', () => {
    expect(stageHeadroom(2)).toBeCloseTo(1.15)
    expect(stageHeadroom(5)).toBeGreaterThan(stageHeadroom(3))
    expect(stageHeadroom(100)).toBe(1.5)
  })
})

/* ---------- one event's own graph ---------- */
describe('one event on its own (an event graph)', () => {
  /* 12 themes of 3 near-restatements: 36 concepts from one conversation. */
  const single = (themes: number) => buildSeries([{ unique: themes, subs: 3, heavy: 2 }])
  const foldEvent = (payload: ConceptGraphPayload) =>
    foldToCap({}, payload, emptyAssemblyReport(), safety, 'conv-1', undefined, undefined, 'event')

  it('lands exactly on the cap, going straight to grouping rounds (no per-session or bridging call)', async () => {
    const payload = single(12)
    expect(payload.concepts).toHaveLength(36)
    const { payload: folded, report } = await foldEvent(payload)
    expect(folded.concepts).toHaveLength(CONCEPT_CAP)
    expect(folded.foldedConcepts).toHaveLength(36 - CONCEPT_CAP)
    expect(report.foldedConcepts).toBe(36 - CONCEPT_CAP)
    expect(report.forcedFolds).toBe(0)
    expect(report.sessionStageFolds).toBe(0)
    expect(report.bridgeStageFolds).toBe(0)
    expect(calls.map((c) => c.mode)).toEqual(['event'])
    expect(calls[0].mustRemove).toBe(36 - CONCEPT_CAP)
    expect(validate(folded)).toBeUndefined()
    // no provenance on a fold record, as in the series
    expect(folded.foldedConcepts!.every((f) => !('provenance' in f))).toBe(true)
  })

  it('makes no call and no change at the cap, and asks for exactly one when one over', async () => {
    const atCap = single(8) // 24 concepts
    expect(atCap.concepts).toHaveLength(CONCEPT_CAP)
    const unchanged = await foldEvent(atCap)
    expect(unchanged.payload).toEqual(atCap)
    expect(calls).toHaveLength(0)

    const oneOver = buildSeries([{ unique: 5, subs: 5 }]) // 25 concepts
    expect(oneOver.concepts).toHaveLength(CONCEPT_CAP + 1)
    const { payload } = await foldEvent(oneOver)
    expect(payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(calls).toHaveLength(1)
    expect(calls[0].mustRemove).toBe(1)
  })

  it('reaches the cap by the deterministic fallback, marked forced, when the model is down', async () => {
    mockGetChatPromptResponse.mockRejectedValue(new Error('no model'))
    const { payload, report } = await foldEvent(single(12))
    expect(payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(report.forcedFolds).toBe(36 - CONCEPT_CAP)
    expect(payload.foldedConcepts!.every((f) => f.forced)).toBe(true)
    // one failed ask, then straight to the fallback: the dead model is not asked again
    expect(mockGetChatPromptResponse).toHaveBeenCalledTimes(1)
    expect(validate(payload)).toBeUndefined()
  })

  it('trims a proposal that overshoots, as the series does', async () => {
    mockGetChatPromptResponse.mockResolvedValue({
      folds: [
        {
          into: 'Theme 020 · e1 · a',
          fold: single(12)
            .concepts.slice(1, 30)
            .map((c) => c.label)
        }
      ]
    })
    const { payload, report } = await foldEvent(single(12))
    expect(payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(report.overshootTrims).toBeGreaterThan(0)
  })
})
