import path from 'path'
import { jest } from '@jest/globals'
import type { ConceptGraphPayload } from '../../../../src/types/index.types.js'
import type { ExtractionResult } from '../../../../src/services/conceptGraph/assemble.js'

/* Mocked at the llmChain boundary with unstable_mockModule — the only mocking that works
   under this repo's ESM Jest setup — so the module under test is imported dynamically, after
   the mock. Mirrors aliasResolution.test.ts, consolidation's closest sibling. */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetChatPromptResponse = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule(path.resolve(process.cwd(), 'src/agents/helpers/llmChain.ts'), () => ({
  getChatPromptResponse: mockGetChatPromptResponse,
  default: { getChatPromptResponse: mockGetChatPromptResponse }
}))

const { proposeConsolidations, foldToCap, deterministicPlan, sessionBalance, trimGroups } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/consolidate.ts')
)
const { assembleGraph, emptyAssemblyReport } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/assemble.ts')
)
const { CONCEPT_CAP, MAX_FOLD_ROUNDS, SOFT_MEMBER_CAP } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/topicGraph.ts')
)
const { artifactKind } = await import(path.resolve(process.cwd(), 'src/models/artifact.model/registry.ts'))
const { CONCEPT_GRAPH_ARTIFACT } = await import(
  path.resolve(process.cwd(), 'src/models/artifact.model/conceptGraphArtifact.ts')
)

const safety = { sourceTexts: [], knownIdentities: ['Rosa Klein'] }

const CONCEPTS = [
  { label: 'Revocation Latency', gloss: 'How quickly a revoked credential stops verifying.', degree: 1 },
  { label: 'Some Other Fringe Idea', gloss: 'Barely touched on.', degree: 1 },
  { label: 'Trust Registry', gloss: 'A registry participants check credentials against.', degree: 12 },
  { label: 'Verifier', degree: 6 }
]
const LIMITS = { cap: 3, mustRemove: 1 }

/* A hub joined to `leaves` leaves, each relation of its own kind so folding two leaves together
   never makes a duplicate edge. Every node carries provenance and prose, so a test can check
   that folding invents none. */
const hubGraph = (leaves: number): ConceptGraphPayload =>
  assembleGraph(
    [
      {
        concepts: [
          { label: 'Hub Concept', gloss: 'The centre.', provenance: { conversationId: 'conv-hub', messageId: 'msg-hub' } },
          ...Array.from({ length: leaves }, (_, i) => ({
            label: `Leaf ${i + 1}`,
            gloss: `Leaf gloss number ${i + 1}.`,
            provenance: { conversationId: `conv-${i % 3}`, messageId: `msg-${i + 1}` }
          }))
        ],
        contributions: Array.from({ length: leaves }, (_, i) => ({
          kind: `relates ${i + 1}`,
          concepts: ['Hub Concept', `Leaf ${i + 1}`],
          statement: `Statement number ${i + 1}.`,
          provenance: { conversationId: `conv-${i % 3}`, messageId: `msg-k${i + 1}` }
        })),
        originPrompts: []
      }
    ],
    safety
  ).payload

/* Small deterministic PRNG, so a "random" graph is the same on every run. */
const prng = (seed: number) => {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
}
const WORDS = ['trust', 'registry', 'credential', 'wallet', 'consent', 'privacy', 'issuer', 'holder', 'audit', 'policy']
const randomGraph = (seed: number): ConceptGraphPayload => {
  const rand = prng(seed)
  const n = CONCEPT_CAP + 1 + Math.floor(rand() * CONCEPT_CAP * 2)
  const pick = () => WORDS[Math.floor(rand() * WORDS.length)]
  const extraction: ExtractionResult = {
    concepts: Array.from({ length: n }, (_, i) => ({ label: `Concept ${i}`, gloss: `About ${pick()} and ${pick()}.` })),
    contributions: Array.from({ length: n }, (_, i) => {
      let j = Math.floor(rand() * n)
      if (j === i) j = (i + 1) % n
      return { kind: rand() < 0.5 ? 'supports' : 'questions', concepts: [`Concept ${i}`, `Concept ${j}`] }
    }),
    originPrompts: []
  }
  return assembleGraph([extraction], safety).payload
}

const consolidationCalls = () => mockGetChatPromptResponse.mock.calls.length
const validate = (payload: ConceptGraphPayload) =>
  artifactKind(CONCEPT_GRAPH_ARTIFACT)!.payloadSchema.validate(payload).error

beforeEach(() => {
  mockGetChatPromptResponse.mockReset()
})

describe('proposeConsolidations', () => {
  it('returns nothing without calling the model when there is nothing to remove', async () => {
    expect(await proposeConsolidations({}, [CONCEPTS[0]], LIMITS, 'topic1')).toEqual({ groups: [] })
    expect(await proposeConsolidations({}, CONCEPTS, { cap: 4, mustRemove: 0 }, 'topic1')).toEqual({ groups: [] })
    expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
  })

  it('offers every concept and says how many must go', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })

    await proposeConsolidations({}, CONCEPTS, LIMITS, 'topic1')

    const [, , , vars] = mockGetChatPromptResponse.mock.calls[0]
    expect(vars).toMatchObject({ count: '4', cap: '3', mustRemove: '1' })
    for (const c of CONCEPTS) expect(vars.concepts).toContain(c.label)
  })

  it('returns a fold group shaped survivor-first, like an alias group', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [{ into: 'Trust Registry', fold: ['Revocation Latency'] }] })

    expect(await proposeConsolidations({}, CONCEPTS, LIMITS, 'topic1')).toEqual({
      groups: [['Trust Registry', 'Revocation Latency']]
    })
  })

  it('lets any two concepts be grouped, not only a least-connected one into a central one', async () => {
    mockGetChatPromptResponse.mockResolvedValue({
      folds: [{ into: 'Revocation Latency', fold: ['Some Other Fringe Idea'] }]
    })

    expect((await proposeConsolidations({}, CONCEPTS, LIMITS, 'topic1')).groups).toEqual([
      ['Revocation Latency', 'Some Other Fringe Idea']
    ])
  })

  it('returns the listed spelling when the model changes only the case', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [{ into: 'trust registry', fold: ['REVOCATION LATENCY'] }] })

    expect((await proposeConsolidations({}, CONCEPTS, LIMITS, 'topic1')).groups).toEqual([
      ['Trust Registry', 'Revocation Latency']
    ])
  })

  it('sanitises malformed proposals: invented and paraphrased labels, chains, and a member in two groups', async () => {
    mockGetChatPromptResponse.mockResolvedValue({
      folds: [
        { into: 'Something Invented', fold: ['Verifier'] },
        { into: 'Trust Registry', fold: ['Revocation Latency', 'Revocation latency (speed)', 'Trust Registry'] },
        // A second claim on a member already placed.
        { into: 'Verifier', fold: ['Revocation Latency'] },
        // A chain: the survivor of this group was already folded away above.
        { into: 'Revocation Latency', fold: ['Some Other Fringe Idea'] },
        // A chain the other way: folding a survivor away.
        { into: 'Some Other Fringe Idea', fold: ['Trust Registry'] }
      ]
    })

    const { groups, error } = await proposeConsolidations({}, CONCEPTS, LIMITS, 'topic1')

    expect(error).toBeUndefined()
    expect(groups).toEqual([['Trust Registry', 'Revocation Latency']])
  })

  it('treats an empty answer as the normal case, not a failure', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })

    expect(await proposeConsolidations({}, CONCEPTS, LIMITS, 'topic1')).toEqual({ groups: [] })
  })

  it('reports a model error rather than an empty answer, so the caller can fall back', async () => {
    const failure = new Error('model unavailable')
    mockGetChatPromptResponse.mockRejectedValue(failure)

    expect(await proposeConsolidations({}, CONCEPTS, LIMITS, 'topic1')).toEqual({ groups: [], error: failure })
  })
})

describe('deterministicPlan', () => {
  it('is deterministic and always folds exactly the number asked for, over seeded random graphs', () => {
    for (let seed = 1; seed <= 25; seed += 1) {
      const payload = randomGraph(seed)
      const over = payload.concepts.length - CONCEPT_CAP
      const plan = deterministicPlan(payload, over)

      expect(deterministicPlan(structuredClone(payload), over)).toEqual(plan)
      const members = plan.flatMap((g) => g.slice(1))
      expect(members).toHaveLength(Math.max(over, 0))
      expect(new Set(members).size).toBe(members.length)
      // No chains: a survivor is never also folded away.
      expect(plan.filter((g) => members.includes(g[0]))).toEqual([])
    }
  })
})

describe('foldToCap', () => {
  it('finishes in a second round when the first under-folds', async () => {
    const payload = hubGraph(CONCEPT_CAP + 6) // CONCEPT_CAP + 7 concepts
    const answers = [
      { folds: [{ into: 'Leaf 1', fold: ['Leaf 2', 'Leaf 3'] }] },
      { folds: [{ into: 'Leaf 4', fold: ['Leaf 5', 'Leaf 6', 'Leaf 7', 'Leaf 8', 'Leaf 9'] }] }
    ]
    // Only the any-grouping rounds are answered; the per-session and bridging asks decline.
    mockGetChatPromptResponse.mockImplementation(async (...args) =>
      String(args[1]).includes('Any concepts may be grouped') ? answers.shift() ?? { folds: [] } : { folds: [] }
    )

    const { payload: folded, report } = await foldToCap({}, payload, emptyAssemblyReport(), safety, 'topic1')

    expect(
      mockGetChatPromptResponse.mock.calls.filter((c) => String(c[1]).includes('Any concepts may be grouped'))
    ).toHaveLength(2)
    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    expect(report.foldedConcepts).toBe(7)
    expect(report.forcedFolds).toBe(0)
    expect(folded.foldedConcepts!.some((f) => f.forced)).toBe(false)
    expect(validate(folded)).toBeUndefined()
  })

  it('falls back to the deterministic plan when the model folds nothing in any round', async () => {
    const payload = hubGraph(CONCEPT_CAP + 6)
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })

    const { payload: folded, report } = await foldToCap({}, payload, emptyAssemblyReport(), safety, 'topic1')

    expect(consolidationCalls()).toBeGreaterThanOrEqual(MAX_FOLD_ROUNDS)
    expect(folded.concepts).toHaveLength(CONCEPT_CAP)
    expect(report.forcedFolds).toBe(7)
    expect(folded.foldedConcepts).toHaveLength(7)
    expect(folded.foldedConcepts!.every((f) => f.forced)).toBe(true)
    expect(validate(folded)).toBeUndefined()
  })

  it('goes straight to the fallback after one call when the model errors', async () => {
    const payload = hubGraph(CONCEPT_CAP + 6)
    mockGetChatPromptResponse.mockRejectedValue(new Error('model unavailable'))

    const { payload: folded } = await foldToCap({}, payload, emptyAssemblyReport(), safety, 'topic1')

    expect(consolidationCalls()).toBe(1)
    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
  })

  it('always reaches the cap over seeded random graphs, with a model that never folds', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })
    for (let seed = 1; seed <= 10; seed += 1) {
      const { payload: folded } = await foldToCap({}, randomGraph(seed), emptyAssemblyReport(), safety, 'topic1')

      expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
      expect(validate(folded)).toBeUndefined()
    }
  })

  it('writes no new prose and exposes no new provenance', async () => {
    const payload = hubGraph(CONCEPT_CAP + 10)
    mockGetChatPromptResponse
      .mockResolvedValueOnce({
        folds: [
          { into: 'Hub Concept', fold: ['Leaf 1'] },
          { into: 'Leaf 2', fold: ['Leaf 3', 'Leaf 4'] }
        ]
      })
      .mockResolvedValue({ folds: [] })

    const { payload: folded } = await foldToCap({}, payload, emptyAssemblyReport(), safety, 'topic1')

    const labels = new Set(payload.concepts.map((c) => c.label))
    const glosses = payload.concepts.map((c) => c.gloss!).sort((a, b) => b.length - a.length)
    const statements = new Set(payload.contributions.map((k) => k.statement))
    /* A gloss after the fold is one gloss from before it, or several of them appended. */
    const isConcatenation = (text: string) => glosses.reduce((rest, g) => rest.split(g).join(''), text).trim() === ''

    expect(folded.foldedConcepts!.length).toBeGreaterThan(0)
    for (const c of [...folded.concepts, ...folded.foldedConcepts!]) {
      expect(labels.has(c.label)).toBe(true)
      if (c.gloss) expect(isConcatenation(c.gloss)).toBe(true)
    }
    for (const c of folded.concepts) {
      expect(c.provenance).toEqual(payload.concepts.find((p) => p.label === c.label)!.provenance)
      for (const label of c.foldedFrom ?? []) expect(labels.has(label)).toBe(true)
    }
    for (const k of folded.contributions) {
      expect(statements.has(k.statement)).toBe(true)
      expect(k.provenance).toEqual(payload.contributions.find((p) => p.id === k.id)!.provenance)
    }
    // A record carries conversation ids only: no provenance, so no message id or pseudonym.
    for (const f of folded.foldedConcepts!) {
      expect(JSON.stringify(f)).not.toMatch(/messageId|pseudonym|provenance|msg-/)
    }
  })
})

describe('session balance', () => {
  /* Concepts A1..A4 only come up in session A, B1..B4 only in B, and Bridge in both. */
  const twoSessionGraph = (): ConceptGraphPayload => {
    const names = ['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4', 'Bridge']
    const conv = (n: string) => {
      if (n === 'Bridge') return ['conv-a', 'conv-b']
      return n.startsWith('A') ? ['conv-a'] : ['conv-b']
    }
    return assembleGraph(
      [
        {
          concepts: names.flatMap((n) =>
            conv(n).map((c) => ({ label: n, gloss: `${n} gloss.`, provenance: { conversationId: c } }))
          ),
          contributions: names.slice(1).map((n, i) => ({
            kind: `links ${i}`,
            concepts: [names[i], n],
            provenance: { conversationId: conv(n)[0] }
          })),
          originPrompts: []
        }
      ],
      safety
    ).payload
  }

  it('flags a group dominated by one session, and not a bridging one', () => {
    const payload = twoSessionGraph()
    const [single, bridging] = sessionBalance(payload, [
      ['A1', 'A2', 'A3'],
      ['A4', 'B1', 'Bridge']
    ])
    expect(single).toMatchObject({ survivor: 'A1', size: 3, sessions: 1, dominated: true })
    expect(bridging).toMatchObject({ sessions: 2, dominated: false })
  })

  it('never flags a small group, or any group of a one-session series', () => {
    const payload = twoSessionGraph()
    expect(sessionBalance(payload, [['A1', 'A2']])[0].dominated).toBe(false)
    const oneSession = { ...payload, concepts: payload.concepts.map((c) => ({ ...c, conversationIds: ['conv-a'] })) }
    expect(sessionBalance(oneSession, [['A1', 'A2', 'A3']])[0].dominated).toBe(false)
  })

  it('tells the model which sessions each concept came up in and asks for groups that span them', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })
    await proposeConsolidations(
      {},
      [
        { label: 'One', degree: 1, sessions: 1, sessionLabels: ['Session 1 (2026-09-25)'] },
        { label: 'Two', degree: 1, sessions: 2, sessionLabels: ['Session 1 (2026-09-25)', 'Session 2 (2026-10-14)'] }
      ],
      { cap: 1, mustRemove: 1 }
    )
    const [, system, , vars] = mockGetChatPromptResponse.mock.calls[0]
    expect(system).toContain('span more than one session')
    expect(system).toContain('just to mix sessions')
    expect(vars.concepts).toContain('sessions 2: Session 1 (2026-09-25), Session 2 (2026-10-14)')
  })

  it('still applies a dominated group (a log and a count, not a gate) and keeps the opposed-positions veto in the prompt', async () => {
    const hub = hubGraph(CONCEPT_CAP + 14)
    let given = false
    mockGetChatPromptResponse.mockImplementation(async (...args) => {
      if (!given && !args[1].includes('come from several sessions') && args[3].concepts.includes('"Leaf 10"')) {
        given = true
        return { folds: [{ into: 'Leaf 1', fold: ['Leaf 4', 'Leaf 7', 'Leaf 10'] }] }
      }
      return { folds: [] }
    })
    const sessionLabels = new Map([
      ['conv-0', 'Session 1'],
      ['conv-1', 'Session 2'],
      ['conv-2', 'Session 3']
    ])

    const { payload: folded, report } = await foldToCap({}, hub, emptyAssemblyReport(), safety, 'topic1', sessionLabels)

    expect(report.dominatedGroups).toBe(1) // Leaf 1, 4, 7, 10 are all conv-0
    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    expect(mockGetChatPromptResponse.mock.calls.every((c) => c[1].includes('opposed'))).toBe(true)
    expect(mockGetChatPromptResponse.mock.calls[0][3].concepts).toContain('Session 1')
  })
})

describe('soft member limit', () => {
  it('asks the prompt for about the soft limit and shows what a concept already holds', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })
    await proposeConsolidations(
      {},
      [
        { label: 'Holder', degree: 3, held: 4 },
        { label: 'Other', degree: 1 }
      ],
      { cap: 1, mustRemove: 1 }
    )
    const [, system, , vars] = mockGetChatPromptResponse.mock.calls[0]
    expect(system).toContain(`about ${SOFT_MEMBER_CAP} folded concepts`)
    expect(system).toContain('not a hard limit')
    expect(vars.concepts).toContain('already holds 4 folded')
  })

  it('keeps a group past the soft limit rather than rejecting it', async () => {
    const leaves = Array.from({ length: 7 }, (_, i) => ({ label: `Leaf ${i + 1}`, degree: 1 }))
    mockGetChatPromptResponse.mockResolvedValue({
      folds: [{ into: 'Leaf 1', fold: leaves.slice(1).map((l) => l.label) }]
    })
    const { groups, error } = await proposeConsolidations({}, leaves, { cap: 1, mustRemove: 6 })
    expect(error).toBeUndefined()
    expect(groups[0]).toHaveLength(7)
  })

  it('weighs against a survivor past the limit in the fallback, so no survivor takes the whole overflow', () => {
    const payload = hubGraph(CONCEPT_CAP + 20)
    const groups = deterministicPlan(payload, 21)
    expect(groups.reduce((n, g) => n + g.length - 1, 0)).toBe(21)
    expect(Math.max(...groups.map((g) => g.length - 1))).toBeLessThanOrEqual(SOFT_MEMBER_CAP)
  })

  it('reports survivors over the limit in the final graph without failing', async () => {
    const payload = hubGraph(CONCEPT_CAP + 6)
    let given = false
    mockGetChatPromptResponse.mockImplementation(async (...args) => {
      const staged = /came up in one session|come from several sessions/.test(String(args[1]))
      if (given || staged) return { folds: [] }
      given = true
      return { folds: [{ into: 'Leaf 1', fold: Array.from({ length: 7 }, (_, i) => `Leaf ${i + 2}`) }] }
    })
    const { payload: folded, report } = await foldToCap({}, payload, emptyAssemblyReport(), safety, 'topic1')
    expect(folded.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    expect(report.oversizedSurvivors).toBe(1)
  })
})

describe('staged fold: within each session, then across them', () => {
  const stagedGraph = (perSession: number): ConceptGraphPayload => {
    const names = [
      ...Array.from({ length: perSession }, (_, i) => `Alpha ${i + 1}`),
      ...Array.from({ length: perSession }, (_, i) => `Beta ${i + 1}`)
    ]
    const conv = (n: string) => (n.startsWith('Alpha') ? 'conv-a' : 'conv-b')
    return assembleGraph(
      [
        {
          concepts: names.map((n) => ({ label: n, gloss: `${n} gloss.`, provenance: { conversationId: conv(n) } })),
          contributions: names.slice(1).map((n, i) => ({
            kind: `links ${i}`,
            concepts: [names[i], n],
            statement: `Statement ${i}.`,
            provenance: { conversationId: conv(n) }
          })),
          originPrompts: []
        }
      ],
      safety
    ).payload
  }
  const isSessionCall = (args: unknown[]) => String(args[1]).includes('came up in one session')
  const isBridgeCall = (args: unknown[]) => String(args[1]).includes('come from several sessions')
  const listed = (args: unknown[]) =>
    [...String((args[3] as { concepts: string }).concepts).matchAll(/- "([^"]+)"/g)].map((m) => m[1])
  const mustRemove = (args: unknown[]) => Number((args[3] as { mustRemove: string }).mustRemove)

  it('folds each session on its own, then bridges, and lands exactly on the cap', async () => {
    mockGetChatPromptResponse.mockImplementation(async (...args) => {
      const labels = listed(args)
      if (isSessionCall(args)) {
        const prefix = labels[0].split(' ')[0]
        // every label in a session call is from one session: it cannot cross sessions
        expect(labels.every((l) => l.startsWith(prefix))).toBe(true)
        const need = mustRemove(args)
        const sorted = [...labels].sort((x, y) => x.localeCompare(y, undefined, { numeric: true }))
        // groups of at most four members, surviving labels taken from the front of the list
        const survivors = sorted.slice(0, Math.ceil(need / 4))
        const members = sorted.slice(survivors.length, survivors.length + need)
        return { folds: survivors.map((into, k) => ({ into, fold: members.filter((_, m) => m % survivors.length === k) })) }
      }
      if (isBridgeCall(args)) {
        const need = mustRemove(args)
        const alphas = labels
          .filter((l) => l.startsWith('Alpha'))
          .sort((x, y) => x.localeCompare(y, undefined, { numeric: true }))
        const betas = labels
          .filter((l) => l.startsWith('Beta'))
          .sort((x, y) => x.localeCompare(y, undefined, { numeric: true }))
        return { folds: alphas.slice(0, need).map((a, i) => ({ into: a, fold: [betas[i]] })) }
      }
      return { folds: [] }
    })

    const { payload: folded, report } = await foldToCap({}, stagedGraph(20), emptyAssemblyReport(), safety, 'topic1')

    expect(folded.concepts).toHaveLength(CONCEPT_CAP)
    expect(report.sessionStageFolds).toBeGreaterThan(0)
    expect(report.bridgeStageFolds).toBeGreaterThan(0)
    expect(report.bridgeGroups).toBeGreaterThan(0)
    expect(report.forcedFolds).toBe(0)
    expect(report.sessionStageFolds + report.bridgeStageFolds + report.tightenFolds + report.forcedFolds).toBe(
      report.foldedConcepts
    )
    // every bridging survivor now spans both sessions
    expect(folded.concepts.some((c) => (c.conversationIds ?? []).length === 2)).toBe(true)
    expect(validate(folded)).toBeUndefined()
  })

  it('drops bridge groups made of one session and a single-session survivor for a multi-session concept', async () => {
    mockGetChatPromptResponse.mockResolvedValue({
      folds: [
        { into: 'A', fold: ['B'] },
        { into: 'A2', fold: ['A3'] },
        { into: 'Solo', fold: ['Both'] }
      ]
    })
    const concepts = [
      { label: 'A', degree: 1, sessionIds: ['s1'] },
      { label: 'B', degree: 1, sessionIds: ['s2'] },
      { label: 'A2', degree: 1, sessionIds: ['s1'] },
      { label: 'A3', degree: 1, sessionIds: ['s1'] },
      { label: 'Solo', degree: 1, sessionIds: ['s1'] },
      { label: 'Both', degree: 1, sessionIds: ['s1', 's2'] }
    ]
    const { groups, nonBridging } = await proposeConsolidations({}, concepts, { cap: 3, mustRemove: 3, mode: 'bridge' })
    expect(groups).toEqual([['A', 'B']])
    expect(nonBridging).toBe(2)
  })

  it('keeps a bridge group within the soft member limit, bridging members first', async () => {
    const folded = Array.from({ length: 7 }, (_, i) => ({
      label: `B${i + 1}`,
      degree: 1,
      sessionIds: [i === 6 ? 's2' : 's1']
    }))
    mockGetChatPromptResponse.mockResolvedValue({ folds: [{ into: 'A', fold: folded.map((f) => f.label) }] })
    const concepts = [{ label: 'A', degree: 1, sessionIds: ['s1'], held: 2 }, ...folded]
    const { groups, softCapDropped } = await proposeConsolidations({}, concepts, { cap: 1, mustRemove: 7, mode: 'bridge' })
    expect(groups).toEqual([['A', 'B7', 'B1', 'B2']])
    expect(softCapDropped).toBe(4)
  })

  it('rejects a proposal that overshoots by more than two, asks again once, then trims to exactly what is needed', async () => {
    const payload = stagedGraph(14) // 28 concepts, 4 over the cap
    // sessions are already within budget (14 each): only the bridging stage runs
    mockGetChatPromptResponse.mockImplementation(async (...args) => {
      const labels = listed(args)
      const alphas = labels.filter((l) => l.startsWith('Alpha'))
      const betas = labels.filter((l) => l.startsWith('Beta'))
      // always folds 8 where 4 are needed
      return { folds: alphas.slice(0, 8).map((a, i) => ({ into: a, fold: [betas[i]] })) }
    })

    const { payload: folded, report } = await foldToCap({}, payload, emptyAssemblyReport(), safety, 'topic1')

    expect(folded.concepts).toHaveLength(CONCEPT_CAP)
    expect(report.overshootRejections).toBe(1)
    expect(report.overshootTrims).toBe(1)
    expect(report.bridgeStageFolds).toBe(4)
    expect(report.forcedFolds).toBe(0)
    expect(consolidationCalls()).toBe(2)
    const second = mockGetChatPromptResponse.mock.calls[1][3] as { feedback: string }
    expect(second.feedback).toContain('at most 4')
    expect(mockGetChatPromptResponse.mock.calls[0][3].limit).toBe('at most')
  })

  it('trims a small overshoot without asking again, keeping bridging groups last', () => {
    const bridges = (g: string[]) => g[0] === 'B'
    const trimmed = trimGroups(
      [
        ['A', 'a1', 'a2'],
        ['B', 'b1', 'b2']
      ],
      2,
      bridges
    )
    expect(trimmed).toEqual([['B', 'b1', 'b2']])
    expect(trimGroups([['A', 'a1']], 1)).toEqual([])
  })

  it('falls back to the deterministic plan when the model never helps, still landing exactly on the cap', async () => {
    mockGetChatPromptResponse.mockResolvedValue({ folds: [] })
    const { payload: folded, report } = await foldToCap({}, stagedGraph(20), emptyAssemblyReport(), safety, 'topic1')
    expect(folded.concepts).toHaveLength(CONCEPT_CAP)
    expect(report.forcedFolds).toBe(16)
  })
})
