import path from 'path'
import { jest } from '@jest/globals'

/*
 * A series generate or reset also writes each event's own graph (and links it from sessions[].artifactId), from the
 * extraction it already holds. Real messages and a real backfill, mocked at the llmChain boundary like
 * refineTopicGraph.sessions.test.ts (see refineTopicGraph.cap.test.ts for the ESM mocking trap this avoids).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetChatPromptResponse = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule(path.resolve(process.cwd(), 'src/agents/helpers/llmChain.ts'), () => ({
  getChatPromptResponse: mockGetChatPromptResponse,
  getSinglePromptResponse: jest.fn(),
  getRAGAugmentedResponse: jest.fn(),
  shouldUseStructuredOutput: jest.fn(),
  pingLLM: jest.fn(),
  getStructuredResponseChain: jest.fn(),
  getAgentStructuredResponse: jest.fn(),
  extractToolCallTraceFromAgentResult: jest.fn(),
  extractCompleteSentences: jest.fn(),
  streamAgentAndReportChunks: jest.fn(),
  default: { getChatPromptResponse: mockGetChatPromptResponse }
}))

const { default: setupIntTest } = await import(path.resolve(process.cwd(), 'tests/utils/setupIntTest.ts'))
const { insertUsers, userOne } = await import(path.resolve(process.cwd(), 'tests/fixtures/user.fixture.ts'))
const { insertTopics, newPublicTopic } = await import(path.resolve(process.cwd(), 'tests/fixtures/topic.fixture.ts'))
const { Agent, Artifact, ArtifactVersion, Conversation, Message } = await import(
  path.resolve(process.cwd(), 'src/models/index.ts')
)
const { default: conceptGraphService } = await import(path.resolve(process.cwd(), 'src/services/conceptGraph/index.ts'))

setupIntTest()
jest.setTimeout(20000)

const { CONCEPT_CAP } = await import(path.resolve(process.cwd(), 'src/services/conceptGraph/topicGraph.ts'))

const LONG =
  ' a line about trust registries and verifiers, standing in for a transcript, repeated to be long enough.'.repeat(5)
const BIG_EVENT_CONCEPTS = CONCEPT_CAP + 6
/* How the stand-in answers an event graph's fold ask (the single-session prompt): pairs up the listed concepts, from
   `pairOffset`, or fails so the deterministic fallback folds. Every other fold prompt (the series') always fails. */
let eventFold: { pairOffset: number } | 'fail' = { pairOffset: 0 }

const pairFor = (chunk?: string) => {
  if (chunk?.includes('SESSION-ONE')) return ['Alpha', 'Beta']
  if (chunk?.includes('SESSION-TWO')) return ['Alpha', 'Gamma']
  return ['Delta', 'Epsilon']
}

function mockModelResponses() {
  mockGetChatPromptResponse.mockImplementation(
    async (
      _llm: unknown,
      systemPrompt: string,
      _h: string,
      vars: { chunk?: string; concepts?: string; mustRemove?: string }
    ) => {
      if (systemPrompt.includes('tidying the concept list')) return { groups: [] }
      if (systemPrompt.includes('Chatham House Rule')) return { flagged: [] }
      if (systemPrompt.includes('maintaining a concept map built across a series')) return { extensions: [] }
      if (systemPrompt.includes('building a concept map of what the discussion turned on')) {
        if (vars.chunk?.includes('SESSION-BIG')) {
          const labels = Array.from({ length: BIG_EVENT_CONCEPTS }, (_, i) => `Big ${i + 1}`)
          return {
            concepts: labels.map((label) => ({ label })),
            contributions: labels.map((label) => ({
              kind: 'relates to',
              concepts: [label, 'Big 1'].filter((v, i, a) => a.indexOf(v) === i)
            })),
            originPrompts: []
          }
        }
        const pair = pairFor(vars.chunk)
        return {
          concepts: pair.map((label) => ({ label })),
          contributions: [{ kind: 'relates to', concepts: pair }],
          originPrompts: []
        }
      }
      if (systemPrompt.includes('came up in the same session') && eventFold !== 'fail') {
        const { pairOffset } = eventFold
        const labels = String(vars.concepts)
          .split('\n')
          .map((line) => /^- "([^"]+)"/.exec(line)?.[1])
          .filter((l): l is string => !!l && l !== 'Big 1')
        const need = Number(vars.mustRemove)
        const at = (i: number) => labels[(i + pairOffset) % labels.length]
        return { folds: Array.from({ length: need }, (_, k) => ({ into: at(2 * k), fold: [at(2 * k + 1)] })) }
      }
      // the other fold prompts: an error makes the fold fall back to its deterministic grouping
      throw new Error('no model for this prompt')
    }
  )
}

const eventFoldCalls = () =>
  mockGetChatPromptResponse.mock.calls.filter(([, p]) => (p as string).includes('came up in the same session'))

const extractionCalls = () =>
  mockGetChatPromptResponse.mock.calls.filter(([, p]) =>
    (p as string).includes('building a concept map of what the discussion turned on')
  )

describe('refineTopicGraph, writing each event its own graph with the series', () => {
  let agent
  let caller
  let topicId: string
  let first
  let second
  let short

  const addMessages = async (conversation, marker: string, body: string) =>
    Message.create({
      conversation: conversation._id,
      channels: ['transcript'],
      pseudonym: 'Bold Aardvark',
      pseudonymId: agent._id,
      body: `${marker}${body}`
    })

  beforeEach(async () => {
    mockGetChatPromptResponse.mockReset()
    eventFold = { pairOffset: 0 }
    mockModelResponses()
    // an administrator, as a series generate always is: it may write the event graphs of every event
    ;[caller] = await insertUsers([userOne])
    const topic = newPublicTopic()
    topic.owner = userOne._id
    await insertTopics([topic])
    topicId = topic._id.toString()
    first = await Conversation.create({
      name: 'First session',
      slug: 'first-session',
      owner: userOne._id,
      topic: topic._id,
      startTime: new Date('2026-01-01T10:00:00Z')
    })
    second = await Conversation.create({
      name: 'Second session',
      slug: 'second-session',
      owner: userOne._id,
      topic: topic._id,
      startTime: new Date('2026-02-01T10:00:00Z')
    })
    short = await Conversation.create({
      name: 'Short session',
      slug: 'short-session',
      owner: userOne._id,
      topic: topic._id,
      startTime: new Date('2026-03-01T10:00:00Z')
    })
    agent = new Agent({ agentType: 'conceptCartographer', conversation: first._id })
    await agent.save()
    await addMessages(first, 'SESSION-ONE', LONG)
    await addMessages(second, 'SESSION-TWO', LONG)
    await addMessages(short, 'SESSION-THREE', ' too short to map.')
  })

  const eventArtifact = (conversation) =>
    Artifact.find({ conversation: conversation._id, __t: 'ConceptGraphArtifact' }).exec()

  it('writes an event graph per event with enough content and links it from the series sessions', async () => {
    const result = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    const { sessions } = result!.version.payload
    expect(sessions.map((s) => s.conversationId)).toEqual([
      first._id.toString(),
      second._id.toString(),
      short._id.toString()
    ])

    for (const [conversation, expected] of [
      [first, ['Alpha', 'Beta']],
      [second, ['Alpha', 'Gamma']]
    ] as const) {
      const artifacts = await eventArtifact(conversation)
      expect(artifacts).toHaveLength(1)
      const session = sessions.find((s) => s.conversationId === conversation._id.toString())
      expect(session.artifactId).toBe(artifacts[0]._id.toString())
      const version = await ArtifactVersion.findById(artifacts[0].currentVersion).lean()
      // only this event's own concepts, with this event's provenance
      expect(version.payload.concepts.map((c) => c.label).sort()).toEqual([...expected].sort())
      expect(version.payload.concepts.every((c) => c.provenance?.conversationId === conversation._id.toString())).toBe(true)
      expect(version.payload.sessions).toBeUndefined()
      expect(version.note).toMatch(/Generated from 1 message in the event record/)
    }
    // too little content: no artifact, no link, same behaviour as the event's own run
    expect(await eventArtifact(short)).toHaveLength(0)
    expect(sessions.find((s) => s.conversationId === short._id.toString()).artifactId).toBeUndefined()
    // no extra extraction calls: one chunk per event that had content, plus the short one's own chunk
    expect(extractionCalls()).toHaveLength(3)
  })

  it('leaves the series graph itself as it was apart from the links', async () => {
    const result = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    const { payload } = result!.version
    expect(payload.concepts.map((c) => c.label).sort()).toEqual(['Alpha', 'Beta', 'Delta', 'Epsilon', 'Gamma'])
    expect(Object.keys(payload.sessions[0]).sort()).toEqual(['artifactId', 'conversationId', 'date', 'order', 'title'])
    expect(payload.sessions.map((s) => s.order)).toEqual([1, 2, 3])
    expect(result!.version.note).toMatch(/^Recomputed from scratch across 3 conversations/)
  })

  it('appends a new version to each event graph on the next reset, keeping the same artifact and link', async () => {
    const one = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    const two = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    for (const conversation of [first, second]) {
      const artifacts = await eventArtifact(conversation)
      expect(artifacts).toHaveLength(1)
      expect(artifacts[0].currentVersionNumber).toBe(2)
      expect(await ArtifactVersion.countDocuments({ artifact: artifacts[0]._id })).toBe(2)
    }
    expect(two!.version.payload.sessions.map((s) => s.artifactId)).toEqual(
      one!.version.payload.sessions.map((s) => s.artifactId)
    )
  })

  const latestEventVersion = async (conversation) => {
    const [artifact] = await eventArtifact(conversation)
    return ArtifactVersion.findById(artifact.currentVersion).lean()
  }
  const folds = (version) =>
    Object.fromEntries(
      (version.payload.foldedConcepts ?? []).map((f) => [
        f.label,
        version.payload.concepts.find((c) => c.id === f.foldedInto)?.label
      ])
    )

  it('folds an event graph down to the cap with the same machinery, and words the note without "folded"', async () => {
    await addMessages(first, ' SESSION-BIG', LONG)
    const result = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    expect(result!.version.payload.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    const version = await latestEventVersion(first)
    expect(version.payload.concepts.length).toBeLessThanOrEqual(CONCEPT_CAP)
    const folded = BIG_EVENT_CONCEPTS - version.payload.concepts.length
    expect(folded).toBe(6)
    expect(version.payload.foldedConcepts).toHaveLength(folded)
    expect(version.payload.foldedConcepts.some((f) => f.forced)).toBe(false)
    expect(version.payload.foldedConcepts.some((f) => 'provenance' in f)).toBe(false)
    // one grouping ask, in the single-session mode: no per-session or bridging stage for one event
    expect(eventFoldCalls()).toHaveLength(1)
    expect(version.note).toBe(
      `Generated from 2 messages in the event record, together with the series graph — grouped ${folded} concepts into ` +
        `related themes to stay within ${CONCEPT_CAP}; each is still listed under the theme it was grouped into`
    )
    expect(version.note).not.toMatch(/fold/i)
    // every record points at a surviving concept, and the whole payload validates as stored
    const ids = new Set(version.payload.concepts.map((c) => c.id))
    expect(version.payload.foldedConcepts.every((f) => ids.has(f.foldedInto))).toBe(true)
  })

  it('marks folds the fallback made as forced when the model fails, and still lands on the cap', async () => {
    eventFold = 'fail'
    await addMessages(first, ' SESSION-BIG', LONG)
    await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    const version = await latestEventVersion(first)
    expect(version.payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(version.payload.foldedConcepts.every((f) => f.forced)).toBe(true)
    expect(version.note).toMatch(/grouped \d+ concepts \(\d+ grouped automatically\) into related themes/)
  })

  it('leaves an event at or below the cap untouched: no grouping call, no records, the plain note', async () => {
    await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    expect(eventFoldCalls()).toHaveLength(0)
    const version = await latestEventVersion(first)
    expect(version.payload.foldedConcepts).toBeUndefined()
    expect(version.note).toBe('Generated from 1 message in the event record, together with the series graph')
  })

  it('folds an event one over the cap with a single ask for exactly one', async () => {
    const labels = Array.from({ length: CONCEPT_CAP + 1 }, (_, i) => `Big ${i + 1}`)
    mockGetChatPromptResponse.mockImplementation(
      async (_llm: unknown, systemPrompt: string, _h: string, vars: { chunk?: string; mustRemove?: string }) => {
        if (systemPrompt.includes('Chatham House Rule')) return { flagged: [] }
        if (systemPrompt.includes('tidying the concept list')) return { groups: [] }
        if (systemPrompt.includes('building a concept map of what the discussion turned on')) {
          return {
            concepts: labels.map((label) => ({ label })),
            contributions: labels.map((label) => ({ kind: 'relates to', concepts: [label, 'Big 1'] })),
            originPrompts: []
          }
        }
        if (systemPrompt.includes('came up in the same session')) {
          expect(vars.mustRemove).toBe('1')
          return { folds: [{ into: 'Big 2', fold: ['Big 3'] }] }
        }
        throw new Error('no model for this prompt')
      }
    )
    await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    const version = await latestEventVersion(first)
    expect(version.payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(folds(version)).toEqual({ 'Big 3': 'Big 2' })
  })

  it('keeps the series graph identical whether or not the events are folded', async () => {
    await addMessages(first, ' SESSION-BIG', LONG)
    const withEventGraphs = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    const without = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, {
      reset: true,
      eventGraphs: false
    })
    const strip = (payload) => ({
      ...payload,
      sessions: payload.sessions.map((session) => ({ ...session, artifactId: undefined }))
    })
    expect(strip(without!.version.payload)).toEqual(strip(withEventGraphs!.version.payload))
    expect(without!.version.payload.concepts).toHaveLength(CONCEPT_CAP)
    // the series folded from the unfolded extraction: its fold records are the series' own, not the event's pairs
    expect(without!.version.payload.foldedConcepts.length).toBeGreaterThan(0)
  })

  it("re-applies an event's previous folds on an ordinary re-run, and refolds from scratch on a reset", async () => {
    await addMessages(first, ' SESSION-BIG', LONG)
    const run = () => conceptGraphService.generateConceptGraph(first._id.toString(), caller)
    await run()
    const v1 = await latestEventVersion(first)
    expect(v1.payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(eventFoldCalls()).toHaveLength(1)

    // a re-run with a model that would now group differently: the previous version's folds hold, so nothing is asked
    eventFold = { pairOffset: 5 }
    mockGetChatPromptResponse.mockClear()
    await run()
    const v2 = await latestEventVersion(first)
    expect(v2.versionNumber).toBe(2)
    expect(eventFoldCalls()).toHaveLength(0)
    expect(folds(v2)).toEqual(folds(v1))
    expect(v2.payload.concepts.map((c) => c.id).sort()).toEqual(v1.payload.concepts.map((c) => c.id).sort())
    // folds carried as records, not as the previous version's concepts or contributions
    expect(v2.note).not.toMatch(/grouped/)

    // a reset re-extracts and refolds from scratch: a new version with the new grouping, history kept
    await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    const v3 = await latestEventVersion(first)
    expect(v3.versionNumber).toBe(3)
    expect(v3.payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(folds(v3)).not.toEqual(folds(v1))
    const [artifact] = await eventArtifact(first)
    expect(await ArtifactVersion.countDocuments({ artifact: artifact._id })).toBe(3)
  })

  it('does not carry folds into a re-run once messages of the event have been hidden', async () => {
    await addMessages(first, ' SESSION-BIG', LONG)
    await conceptGraphService.generateConceptGraph(first._id.toString(), caller)
    const [artifact] = await eventArtifact(first)
    const stored = await ArtifactVersion.findById(artifact.currentVersion).lean()
    // the stored hash is of the clean set; a different recorded hash stands for messages hidden since, so the previous folds are not read
    await ArtifactVersion.updateOne({ _id: stored!._id }, { $set: { 'provenance.hiddenSetHash': 'a-different-hidden-set' } })
    mockGetChatPromptResponse.mockClear()
    eventFold = { pairOffset: 5 }
    await conceptGraphService.generateConceptGraph(first._id.toString(), caller)
    expect(eventFoldCalls()).toHaveLength(1)
  })

  it('carries the links forward on an ordinary refinement, and finds them for a version that had none', async () => {
    const reset = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true })
    const links = reset!.version.payload.sessions.map((s) => s.artifactId)
    const refined = await conceptGraphService.refineTopicGraph(topicId, caller, {
      results: [
        {
          concepts: [{ label: 'Alpha' }, { label: 'Zeta' }],
          contributions: [{ kind: 'relates to', concepts: ['Alpha', 'Zeta'] }],
          originPrompts: []
        }
      ],
      texts: [],
      knownIdentities: [],
      conversationId: second._id.toString()
    })
    expect(refined!.version.payload.sessions.map((s) => s.artifactId)).toEqual(links)
    // an ordinary refinement reads no transcripts and writes no event graph of its own
    expect((await eventArtifact(first))[0].currentVersionNumber).toBe(1)
  })

  it('writes event graphs from a frozen extraction, with or without per-event sources', async () => {
    let captured
    await conceptGraphService.refineTopicGraph(topicId, caller, undefined, {
      reset: true,
      onExtraction: (extraction) => {
        captured = extraction
      }
    })
    expect(captured.eventSources).toHaveLength(3)

    const withSources = JSON.parse(JSON.stringify(captured))
    const old = JSON.parse(JSON.stringify(captured))
    delete old.eventSources // the shape of frozen-prefold-1.json
    mockGetChatPromptResponse.mockClear()
    for (const frozen of [withSources, old]) {
      const result = await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true, frozen })
      expect(result!.version.payload.sessions.filter((s) => !!s.artifactId)).toHaveLength(2)
    }
    expect(extractionCalls()).toHaveLength(0)
    expect((await eventArtifact(first))[0].currentVersionNumber).toBe(3)
  })

  it('writes capped, folded event graphs from a frozen extraction too', async () => {
    await addMessages(first, ' SESSION-BIG', LONG)
    let captured
    await conceptGraphService.refineTopicGraph(topicId, caller, undefined, {
      reset: true,
      onExtraction: (extraction) => {
        captured = extraction
      }
    })
    mockGetChatPromptResponse.mockClear()
    const frozen = JSON.parse(JSON.stringify(captured))
    delete frozen.eventSources // regenerated from the database, as for frozen-prefold-1.json
    await conceptGraphService.refineTopicGraph(topicId, caller, undefined, { reset: true, frozen })
    expect(extractionCalls()).toHaveLength(0)
    const version = await latestEventVersion(first)
    expect(version.versionNumber).toBe(2)
    expect(version.payload.concepts).toHaveLength(CONCEPT_CAP)
    expect(version.payload.foldedConcepts).toHaveLength(BIG_EVENT_CONCEPTS - CONCEPT_CAP)
  })
})
