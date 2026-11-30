import { jest } from '@jest/globals'

/* Unit coverage for checkinHandler.ts's two exports — processParticipant (one participant's own
   decision) and buildCheckinResponses (the per-tick entry point that loops over every
   participant). Neither detectPrivateInterventionOpportunity nor getChatPromptResponse/
   getModelChat are real here, so no LLM call ever happens. */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockDetectPrivateInterventionOpportunity = jest.fn<(...args: any[]) => Promise<any>>()

jest.unstable_mockModule('../src/agents/helpers/interventionHandler.js', () => ({
  detectPrivateInterventionOpportunity: mockDetectPrivateInterventionOpportunity
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetChatPromptResponse = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule('../src/agents/helpers/llmChain.js', () => ({
  getChatPromptResponse: mockGetChatPromptResponse
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetModelChat = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule('../src/agents/helpers/getModelChat.js', () => ({
  getModelChat: mockGetModelChat,
  classificationLLMPlatform: 'test-classification-platform',
  classificationLLMModel: 'test-classification-model'
}))

const { default: buildCheckinResponses, processParticipant } = await import(
  '../../../../src/agents/eventAssistant/checkinHandler.js'
)

function makeChannel(name = 'direct-user-1-agent-1', agentId = 'agent-1') {
  return {
    name,
    direct: true,
    participants: [{ _id: agentId, activePseudonym: { pseudonym: 'Agent' } }, { _id: `user-${name}` }],
    // Real Channel docs populate in place; a plain array here already is "populated", so this is
    // a safe no-op for buildCheckinResponses' own unconditional populate call.
    populate: async () => undefined
  }
}

function history(messages: unknown[] = []) {
  return { start: new Date(Date.now() - 600_000), end: new Date(), messages }
}

function transcriptMessage() {
  const createdAt = new Date()
  return { fromAgent: false, channels: ['transcript'], createdAt, updatedAt: createdAt, body: 'Something was said.' }
}

// transcript.getTranscript (used by buildCheckinResponses) reads this.conversation.messages
// directly — kept in sync with whatever history a test passes in, the same way the real
// framework keeps an agent's own conversation.messages in sync before calling respond().
function makeContext(channelNames: string[], messages: unknown[] = [], goals: string[] = []) {
  const agentId = 'agent-1'
  return {
    _id: agentId,
    agentType: 'eventAssistant',
    agentConfig: {},
    name: 'Event Assistant',
    llmTemplates: {},
    conversation: {
      name: 'Test Conversation',
      goals,
      behaviorPolicy: undefined,
      conversationContext: undefined,
      startTime: new Date(Date.now() - 60 * 60 * 1000),
      channels: channelNames.map((name) => makeChannel(name, agentId)),
      messages
    },
    getLLM: async () => ({})
  }
}

describe('checkinHandler', () => {
  beforeEach(() => {
    mockDetectPrivateInterventionOpportunity.mockReset()
    mockGetChatPromptResponse.mockReset().mockResolvedValue({ passed: true, detail: 'Dense stretch just now.' })
    mockGetModelChat.mockReset().mockResolvedValue({})
  })

  describe('processParticipant', () => {
    // A goal with no special requirements, passed directly as eligibleGoals rather than loaded
    // by id — isolates these tests from goal-eligibility filtering, which buildCheckinResponses'
    // own tests below cover separately.
    const GOAL = {
      id: 'test_goal',
      label: 'Test goal',
      description: 'A goal with no special requirements, for test use only.',
      channel: 'dm' as const,
      triggers: { conditions: [], minConfidence: 60 },
      guardrails: [],
      outputContract: { format: 'text' as const },
      examples: []
    }

    async function run() {
      const context = makeContext(['direct-user-1-agent-1'])
      return processParticipant.call(
        context,
        context.conversation.channels[0],
        history(),
        [GOAL],
        history(),
        history(),
        'No event signals.',
        ''
      )
    }

    it('returns null (no traceOnly) when rate limited for this participant', async () => {
      mockDetectPrivateInterventionOpportunity.mockResolvedValue(null)

      const result = await run()

      expect(result).toBeNull()
    })

    it('returns a traceOnly response carrying reasoning when no check-in was warranted', async () => {
      mockDetectPrivateInterventionOpportunity.mockResolvedValue({
        shouldIntervene: false,
        goalId: 'none',
        reasoning: 'Nothing concerning in their recent messages.',
        directMessage: null,
        confidenceScore: 10
      })

      const result = await run()

      expect(result).not.toBeNull()
      expect(result.traceOnly).toBe(true)
      expect(result.visible).toBe(false)
      expect((result.message as { type: string }).type).toBe('checkin')
      expect(result.reasoning).toBe('Nothing concerning in their recent messages.')
      // detectPrivateInterventionOpportunity is mocked here, so it never ran the real
      // below-threshold branch that sets declineReason — falls back to a generic reason instead.
      expect(result.declineReason).toBe('no_direct_message')
      expect(result.proposedGoalId).toBe('none')
      expect(result.proposedMessage).toBeNull()
    })

    it('returns a traceOnly response, not null, when a cited cross-participant claim is hallucinated', async () => {
      mockDetectPrivateInterventionOpportunity.mockResolvedValue({
        shouldIntervene: true,
        goalId: 'test_goal',
        reasoning: 'They seem to be echoing a sentiment others raised.',
        directMessage: 'A few others mentioned feeling the same.',
        confidenceScore: 90,
        sourceMessages: [{ participant: 'Someone', text: 'a message that was never actually sent' }]
      })

      const result = await run()

      expect(result).not.toBeNull()
      expect(result.traceOnly).toBe(true)
      expect(result.reasoning).toBe('They seem to be echoing a sentiment others raised.')
      expect(result.declineReason).toBe('hallucination_filtered')
      // Reached only once directMessage was already a real, non-null draft — preserved here
      // since detectPrivateInterventionOpportunity is mocked and never set proposedMessage itself.
      expect(result.proposedMessage).toBe('A few others mentioned feeling the same.')
    })

    it('returns a real, visible response when a check-in is warranted', async () => {
      mockDetectPrivateInterventionOpportunity.mockResolvedValue({
        shouldIntervene: true,
        goalId: 'test_goal',
        reasoning: 'A clear, individual pattern worth acknowledging.',
        directMessage: 'Just checking in — how are you finding it so far?',
        confidenceScore: 90
      })

      const result = await run()

      expect(result).not.toBeNull()
      expect(result.traceOnly).toBeUndefined()
      expect(result.visible).toBe(true)
      expect((result.message as { text: string }).text).toBe('Just checking in — how are you finding it so far?')
    })
  })

  describe('buildCheckinResponses', () => {
    // Has no participantRequirements.minMessageCount, so every participant below qualifies
    // regardless of how much they've said — isolates these tests from goal-eligibility filtering.
    const GOAL_ID = 'private_transcript_hook'

    beforeEach(() => {
      mockDetectPrivateInterventionOpportunity.mockResolvedValue(null)
    })

    it("routes evaluateEventCondition's fact-check through the classification model, not the agent's own", async () => {
      const messages = [transcriptMessage()]
      const context = makeContext(['dm-a'], messages, [GOAL_ID])
      const conversationHistory = history(messages)

      await buildCheckinResponses.call(context, conversationHistory)

      expect(mockGetModelChat).toHaveBeenCalledWith('test-classification-platform', 'test-classification-model')
    })

    it('an agentConfig override takes priority over the global classification model default', async () => {
      const messages = [transcriptMessage()]
      const context = makeContext(['dm-a'], messages, [GOAL_ID])
      context.agentConfig = { classificationPlatform: 'custom-platform', classificationModel: 'custom-model' }
      const conversationHistory = history(messages)

      await buildCheckinResponses.call(context, conversationHistory)

      expect(mockGetModelChat).toHaveBeenCalledWith('custom-platform', 'custom-model')
    })

    it("gives every participant's system prompt an identical, cacheable prefix even when their eligible goals differ", async () => {
      const messages = [transcriptMessage()]
      const context = makeContext(['dm-a', 'dm-b'], messages, [GOAL_ID])
      const conversationHistory = history(messages)

      await buildCheckinResponses.call(context, conversationHistory)

      const systemPrompts = mockDetectPrivateInterventionOpportunity.mock.calls.map((call) => call[1] as string)
      expect(systemPrompts).toHaveLength(2)
      const [first, second] = systemPrompts
      expect(first).toBe(second)
      expect(first).toContain('\n\n<!-- prompt-cache-breakpoint -->\n\n')
      // The goal-dependent section must come after the breakpoint, not before it.
      const [beforeBreakpoint] = first.split('<!-- prompt-cache-breakpoint -->')
      expect(beforeBreakpoint).not.toContain('Active Behavioral Patterns')
    })
  })
})
