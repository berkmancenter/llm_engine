import { jest } from '@jest/globals'

/* Same ordering rule as tests/unit/models/agentModel.traceMetadata.test.ts: mock
   langsmith/traceable with unstable_mockModule, then import EVERYTHING (including
   setupIntTest and fixtures) dynamically, after the mock registration. lifecycle.ts's
   own import graph (via agentService -> the Agent model) pulls in the real
   langsmith/traceable and llmChain.js's pingLLM, so both are mocked here too — a
   static import anywhere above the mock call would silently defeat it. */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockTraceable = jest.fn<(...args: any[]) => any>((fn) => fn)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetCurrentRunTree = jest.fn<(...args: any[]) => any>()
// The summary call passes no structuredOutputSchema (6th arg) and expects a plain string back;
// the open-threads extraction call always passes one and expects a structured object — same
// mocked function, so it must branch on that to give each caller a shape it can use.
const mockGetChatPromptResponse = jest
  .fn<(...args: unknown[]) => Promise<unknown>>()
  .mockImplementation(async (...args: unknown[]) => (args[5] ? { openThreads: [] } : 'Mock summary'))

jest.unstable_mockModule('langsmith/traceable', () => ({
  traceable: mockTraceable,
  getCurrentRunTree: mockGetCurrentRunTree
}))
jest.unstable_mockModule('../src/agents/helpers/llmChain.js', () => ({
  getSinglePromptResponse: jest.fn(),
  getRAGAugmentedResponse: jest.fn(),
  getChatPromptResponse: mockGetChatPromptResponse,
  shouldUseStructuredOutput: jest.fn(),
  pingLLM: jest.fn(),
  getStructuredResponseChain: jest.fn(),
  getAgentStructuredResponse: jest.fn(),
  extractToolCallTraceFromAgentResult: jest.fn(),
  extractCompleteSentences: jest.fn()
}))
// socket.io is never initialized in this narrow unit-test context (no src/app.js
// bootstrap), so the real websocketGateway crashes on getConnection(); doStopConversation
// only calls these two methods, and neither is under test here.
jest.unstable_mockModule('../src/websockets/websocketGateway.js', () => ({
  default: {
    broadcastTranscriptStatusChange: jest.fn(),
    broadcastConversationAlmostEnding: jest.fn(),
    broadcastConversationStarted: jest.fn(),
    broadcastConversationStopped: jest.fn()
  }
}))

const { default: setupIntTest } = await import('../../utils/setupIntTest.js')
const { insertUsers, registeredUser } = await import('../../fixtures/user.fixture.js')
const { publicTopic } = await import('../../fixtures/conversation.fixture.js')
const { insertTopics } = await import('../../fixtures/topic.fixture.js')
const { Conversation, Message } = await import('../../../src/models/index.js')
const { doStopConversation } = await import('../../../src/services/conversation.service/lifecycle.js')
const { default: config } = await import('../../../src/config/config.js')

const seedTranscriptMessages = async (conversationId: unknown, count = 20) => {
  const msgs = await Message.insertMany(
    Array.from({ length: count }, (_, i) => ({
      conversation: conversationId,
      channels: ['transcript'],
      body: `Speaker: message ${i + 1}`,
      pseudonym: 'Speaker',
      pseudonymId: conversationId
    }))
  )
  await Conversation.findByIdAndUpdate(conversationId, { $push: { messages: { $each: msgs.map((m) => m._id) } } })
}
// seedTranscriptMessages is used only to satisfy MIN_TRANSCRIPT_MESSAGES_TO_SUMMARIZE so
// the LLM path is reached — summary behaviour itself is tested in lifecycle.summary.test.ts.
setupIntTest()

describe('doStopConversation LangSmith trace metadata', () => {
  beforeEach(async () => {
    mockTraceable.mockClear()
    mockTraceable.mockImplementation((fn) => fn)
    mockGetChatPromptResponse.mockClear()
    await insertUsers([registeredUser])
    await insertTopics([publicTopic])
  })

  it('tags the stop-time summary trace with conversationId and costPhase postEvent', async () => {
    const conversation = new Conversation({
      name: 'Stop Test',
      owner: registeredUser._id,
      topic: publicTopic._id,
      active: true,
      agents: [],
      adapters: [],
      messages: [],
      channels: [],
      transcript: { status: 'active' }
    })
    await conversation.save()
    await seedTranscriptMessages(conversation._id)

    await doStopConversation(conversation)

    expect(mockGetChatPromptResponse).toHaveBeenCalled()
    expect(mockTraceable).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        name: 'conversationSummary',
        metadata: expect.objectContaining({
          conversationId: conversation._id.toString(),
          costPhase: 'postEvent'
        })
      })
    )
  })

  it('does not build a summary (or trace one) when the conversation has no transcript', async () => {
    const conversation = new Conversation({
      name: 'No Transcript Test',
      owner: registeredUser._id,
      topic: publicTopic._id,
      active: true,
      agents: [],
      adapters: [],
      messages: [],
      channels: []
    })
    await conversation.save()

    await doStopConversation(conversation)

    expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
    expect(mockTraceable).not.toHaveBeenCalled()
  })

  it('skips the stop-time summary when post-event analysis is disabled', async () => {
    const original = config.disablePostEventAnalysis
    config.disablePostEventAnalysis = true

    try {
      const conversation = new Conversation({
        name: 'Disabled Post-Event Analysis Test',
        owner: registeredUser._id,
        topic: publicTopic._id,
        active: true,
        agents: [],
        adapters: [],
        messages: [],
        channels: [],
        transcript: { status: 'active' }
      })
      await conversation.save()

      await doStopConversation(conversation)

      expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
      expect(mockTraceable).not.toHaveBeenCalled()
    } finally {
      config.disablePostEventAnalysis = original
    }
  })
})
