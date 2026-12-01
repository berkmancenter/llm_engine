import path from 'path'
import { jest } from '@jest/globals'

/*
 * Exercises refineTopicGraph's `reset` option: an ordinary re-run folds the graph's current
 * version in as a merge source (`prior`), which is right for redoing a bad extraction but
 * means a concept already folded away by CONCEPT_CAP stays folded even after raising it — the
 * folded concept's own node is gone, and only its label survives on its survivor's
 * `foldedFrom`. `reset` exists to recompute from the raw transcripts alone instead, still
 * appending a version rather than overwriting, so the pre-reset graph is never lost.
 *
 * Real messages and a real backfill pass, since `reset` only has any effect on the backfill
 * path (see index.ts) — a mocked `incoming` extraction would skip straight past the thing
 * under test. Mocked at the llmChain boundary, same as refineTopicGraph.cap.test.ts and for
 * the same reasons — see that file's own comment for the ESM mocking trap this avoids.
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
const { Agent, Conversation, Message } = await import(path.resolve(process.cwd(), 'src/models/index.ts'))
const { default: conceptGraphService } = await import(path.resolve(process.cwd(), 'src/services/conceptGraph/index.ts'))

setupIntTest()
jest.setTimeout(20000)

const extractionOf = (pair: [string, string]) => ({
  concepts: [...pair, 'Delta'].map((label) => ({ label })),
  contributions: pair.map((label) => ({ kind: 'relates to', concepts: [label, 'Delta'] })),
  originPrompts: []
})

const promptCalls = (needle: string) =>
  mockGetChatPromptResponse.mock.calls.filter(([, systemPrompt]) => (systemPrompt as string).includes(needle))

describe('refineTopicGraph, folding from a frozen extraction', () => {
  let agent
  let topicId: string

  beforeEach(async () => {
    mockGetChatPromptResponse.mockReset()
    mockGetChatPromptResponse.mockImplementation(async (_llm: unknown, systemPrompt: string) => {
      if (systemPrompt.includes('tidying the concept list'))
        return { groups: [['Alpha', 'Gamma']].map(([a, b]) => ({ canonical: a, aliases: [b] })) }
      if (systemPrompt.includes('Chatham House Rule')) return { flagged: [] }
      if (systemPrompt.includes('building a concept map of what the discussion turned on'))
        return extractionOf(['Alpha', 'Gamma'])
      throw new Error(`unexpected prompt: ${systemPrompt.slice(0, 80)}`)
    })
    await insertUsers([userOne])
    const topic = newPublicTopic()
    topic.owner = userOne._id
    await insertTopics([topic])
    const conversation = await Conversation.create({
      name: 'Mapped session',
      slug: 'mapped-session',
      owner: userOne._id,
      topic: topic._id
    })
    agent = new Agent({ agentType: 'conceptCartographer', conversation: conversation._id })
    await agent.save()
    topicId = topic._id.toString()
    await Message.create({
      conversation: conversation._id,
      channels: ['transcript'],
      pseudonym: 'Speaker',
      pseudonymId: agent._id,
      body: 'A line standing in for a real transcript.'
    })
  })

  it('captures what a reset extracted, then folds from it without extracting or resolving aliases again', async () => {
    let captured
    const first = await conceptGraphService.refineTopicGraph(topicId, agent, undefined, {
      reset: true,
      onExtraction: (extraction) => {
        captured = extraction
      }
    })
    expect(captured.version).toBe(1)
    expect(captured.results.flatMap((r) => r.concepts.map((c) => c.label))).toEqual(['Alpha', 'Gamma', 'Delta'])
    expect(captured.aliases).toEqual([['Alpha', 'Gamma']])
    expect(captured.texts).toHaveLength(1)

    mockGetChatPromptResponse.mockClear()
    const frozen = JSON.parse(JSON.stringify(captured))
    const second = await conceptGraphService.refineTopicGraph(topicId, agent, undefined, { reset: true, frozen })

    expect(promptCalls('building a concept map of what the discussion turned on')).toHaveLength(0)
    expect(promptCalls('tidying the concept list')).toHaveLength(0)
    expect(second!.version.payload.concepts.map((c) => c.label).sort()).toEqual(
      first!.version.payload.concepts.map((c) => c.label).sort()
    )
  })

  it('ignores a frozen extraction on an ordinary refinement, and does not capture then', async () => {
    const onExtraction = jest.fn()
    await conceptGraphService.refineTopicGraph(topicId, agent, undefined, {
      frozen: { version: 1, results: [extractionOf(['Zed', 'Yan'])], texts: [], sourceMessages: [], aliases: [] },
      onExtraction
    })
    expect(promptCalls('building a concept map of what the discussion turned on').length).toBeGreaterThan(0)
    expect(onExtraction).not.toHaveBeenCalled()
  })
})
