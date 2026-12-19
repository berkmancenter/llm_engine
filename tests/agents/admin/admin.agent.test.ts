import { jest } from '@jest/globals'
import mongoose from 'mongoose'

/* Every import below is dynamic, after the mocks are registered — a static import would
   transitively pre-load the real liveSpreadsheet/llmChain modules first and silently defeat
   both mocks (see tests/CLAUDE.md's ESM mocking section). Only the two genuinely external,
   non-deterministic dependencies are mocked here — the public Google Sheet fetch and the LLM's
   own classification/matching call — everything else (Mongo, missingRequirements,
   buildEventSummaryLines, the real weekWindow/easternWeekday/easternHour math) runs for real,
   same as the rest of this file's lifecycle-event tests. */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetSpreadsheetContext = jest.fn<(...args: any[]) => Promise<any>>()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetChatPromptResponse = jest.fn<(...args: any[]) => Promise<any>>()

jest.unstable_mockModule('../src/agents/tools/liveSpreadsheet.js', () => ({
  default: jest.fn(),
  parseGoogleSheetUrl: jest.fn(),
  getSpreadsheetContext: mockGetSpreadsheetContext,
  buildLiveSpreadsheetToolPrompt: jest.fn()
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
  extractCompleteSentences: jest.fn(),
  streamAgentAndReportChunks: jest.fn()
}))

const {
  default: adminAgentType,
  buildScheduleReviewResponse,
  buildScheduleSnapshotResponse
} = await import('../../../src/agents/admin/agent.js')
const { weekWindow } = await import('../../../src/agents/admin/orgSchedule.js')
const { default: setupIntTest } = await import('../../utils/setupIntTest.js')
const { insertUsers, registeredUser } = await import('../../fixtures/user.fixture.js')
const { insertTopics, newPublicTopic } = await import('../../fixtures/topic.fixture.js')
const { Conversation, Message } = await import('../../../src/models/index.js')

setupIntTest()

const adminChannel = { name: 'chat' }

// Call the agent type's onConversationEvent directly, bound to a minimal agent context — same
// approach numberCruncher.agent.test.ts uses to avoid the model wrapper's active/tracing guards.
async function callOnConversationEvent(evt) {
  return adminAgentType.onConversationEvent.call({ conversation: { channels: [adminChannel] } }, evt)
}

describe('admin agent type (integration)', () => {
  beforeEach(async () => {
    await insertUsers([registeredUser])
  })

  describe('conversationCreated', () => {
    it('posts a message for a real topic-less draft conversation with enableAgents true (regression: must not crash on the enableAgents populate hook)', async () => {
      const conversation = new Conversation({
        name: 'A Brand New Draft',
        owner: registeredUser._id,
        draft: true,
        enableAgents: true,
        agents: []
      })
      await conversation.save()

      const responses = await callOnConversationEvent({
        type: 'conversationCreated',
        conversationId: conversation._id.toString()
      })

      expect(responses).toHaveLength(1)
      expect(responses[0].channels).toEqual([adminChannel])
      expect(responses[0].message).toContain('A Brand New Draft')
      expect(responses[0].message).toContain('(draft)')
      // No topic was set on this conversation — missingRequirements flags exactly that.
      expect(responses[0].message).toContain('a series')
    })

    it('reports the real eventAssistant type’s missing Zoom Meeting URL requirement', async () => {
      const topic = newPublicTopic()
      await insertTopics([topic])
      const conversation = new Conversation({
        name: 'Unconfigured Event',
        owner: registeredUser._id,
        topic: topic._id,
        conversationType: 'eventAssistant',
        draft: true,
        properties: {},
        agents: []
      })
      await conversation.save()

      const responses = await callOnConversationEvent({
        type: 'conversationCreated',
        conversationId: conversation._id.toString()
      })

      expect(responses[0].message).toContain('Missing before this can run')
      expect(responses[0].message).toContain('Zoom Meeting URL')
    })

    it('reports nothing missing for a fully configured real eventAssistant event', async () => {
      const topic = newPublicTopic()
      await insertTopics([topic])
      const conversation = new Conversation({
        name: 'Fully Configured Event',
        owner: registeredUser._id,
        topic: topic._id,
        conversationType: 'eventAssistant',
        draft: false,
        properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' },
        agents: []
      })
      await conversation.save()

      const responses = await callOnConversationEvent({
        type: 'conversationCreated',
        conversationId: conversation._id.toString()
      })

      expect(responses[0].message).not.toContain('(draft)')
      expect(responses[0].message).not.toContain('Missing before this can run')
    })

    it('flattens real eventLinks and prefers the short URL', async () => {
      const conversation = new Conversation({
        name: 'Event With Links',
        owner: registeredUser._id,
        draft: true,
        agents: [],
        eventLinks: {
          nextspace: {
            moderator: { label: 'Moderator link', url: 'https://example.org/long/moderator', shortUrl: 'https://brk.mn/mod' }
          }
        }
      })
      conversation.markModified('eventLinks')
      await conversation.save()

      const responses = await callOnConversationEvent({
        type: 'conversationCreated',
        conversationId: conversation._id.toString()
      })

      expect(responses[0].message).toContain('Moderator link')
      expect(responses[0].message).toContain('https://brk.mn/mod')
      expect(responses[0].message).not.toContain('https://example.org/long/moderator')
    })
  })

  describe('conversationStartingSoon', () => {
    it('posts the same reminder shape as conversationCreated, for a real scheduled draft event', async () => {
      const topic = newPublicTopic()
      await insertTopics([topic])
      const conversation = new Conversation({
        name: 'Unconfigured Event',
        owner: registeredUser._id,
        topic: topic._id,
        conversationType: 'eventAssistant',
        draft: true,
        properties: {},
        agents: []
      })
      await conversation.save()

      const responses = await callOnConversationEvent({
        type: 'conversationStartingSoon',
        conversationId: conversation._id.toString()
      })

      expect(responses).toHaveLength(1)
      expect(responses[0].channels).toEqual([adminChannel])
      expect(responses[0].message).toContain('⏰')
      expect(responses[0].message).toContain('Unconfigured Event')
      expect(responses[0].message).toContain('starts in about an hour')
      expect(responses[0].message).toContain('(still a draft!)')
      expect(responses[0].message).toContain('Missing before this can run')
      expect(responses[0].message).toContain('Zoom Meeting URL')
    })

    it('reports nothing missing and no draft flag for a fully configured real event', async () => {
      const topic = newPublicTopic()
      await insertTopics([topic])
      const conversation = new Conversation({
        name: 'Fully Configured Event',
        owner: registeredUser._id,
        topic: topic._id,
        conversationType: 'eventAssistant',
        draft: false,
        properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' },
        agents: []
      })
      await conversation.save()

      const responses = await callOnConversationEvent({
        type: 'conversationStartingSoon',
        conversationId: conversation._id.toString()
      })

      expect(responses[0].message).not.toContain('(still a draft!)')
      expect(responses[0].message).not.toContain('Missing before this can run')
    })
  })

  describe('conversationStopped', () => {
    it('posts the post-event summary for a real conversation that has one', async () => {
      const conversation = new Conversation({
        name: 'The Future of Work',
        owner: registeredUser._id,
        draft: false,
        active: false,
        agents: [],
        postEventAnalysis: { summary: 'A lively discussion about remote work policy.' }
      })
      await conversation.save()

      const responses = await callOnConversationEvent({
        type: 'conversationStopped',
        conversationId: conversation._id.toString()
      })

      expect(responses).toHaveLength(1)
      expect(responses[0].message).toContain('The Future of Work')
      expect(responses[0].message).toContain('A lively discussion about remote work policy.')
    })

    it('posts nothing for a real conversation with no post-event summary yet', async () => {
      const conversation = new Conversation({
        name: 'Still Processing',
        owner: registeredUser._id,
        draft: false,
        active: false,
        agents: []
      })
      await conversation.save()

      const responses = await callOnConversationEvent({
        type: 'conversationStopped',
        conversationId: conversation._id.toString()
      })

      expect(responses).toEqual([])
    })
  })
})

const adminConversationId = '507f1f77bcf86cd799439099'
const scheduleSheetUrl = 'https://docs.google.com/spreadsheets/d/abc123/edit'

function buildAgentContext(agentConfig: Record<string, unknown> = { scheduleSheetUrl }) {
  return {
    conversation: { _id: adminConversationId, channels: [adminChannel] },
    agentConfig,
    getLLM: async () => ({})
  }
}

/* Calls the two weekly-digest builders directly, bypassing respond()'s own day/hour gate —
   which otherwise reads the real wall clock and can't be pinned in tests: this project avoids
   jest.useFakeTimers() because Mongoose doesn't play well with it (see
   tests/integration/poll.test/variant1.test.ts's own comment). Reading the real `weekWindow(...)`
   here (unmocked) tells us exactly which date range the production code will independently
   compute too, so fixtures can be seeded to land inside it regardless of which real day the
   suite happens to run on. */
describe('admin weekly schedule digest (integration)', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    await insertUsers([registeredUser])
  })

  describe('schedule review (Friday)', () => {
    it('reports nothing when no schedule spreadsheet is configured', async () => {
      const responses = await buildScheduleReviewResponse.call(buildAgentContext({}) as never)

      expect(responses).toEqual([])
      expect(mockGetSpreadsheetContext).not.toHaveBeenCalled()
    })

    it('skips when a review was already posted recently (real debounce record)', async () => {
      await Message.create({
        conversation: adminConversationId,
        body: 'placeholder',
        pseudonym: 'Admin',
        pseudonymId: new mongoose.Types.ObjectId(),
        channels: [adminChannel.name],
        responseKind: 'weeklyScheduleReview'
      })

      const responses = await buildScheduleReviewResponse.call(buildAgentContext() as never)

      expect(responses).toEqual([])
      expect(mockGetSpreadsheetContext).not.toHaveBeenCalled()
    })

    it('matches a next-week event against a real already-created conversation and appends its links/resource reminder', async () => {
      const window = weekWindow(1)
      const topic = newPublicTopic()
      await insertTopics([topic])
      const conversation = new Conversation({
        name: 'AI Policy Panel',
        owner: registeredUser._id,
        topic: topic._id,
        conversationType: 'eventAssistant',
        draft: true,
        properties: {},
        scheduledTime: new Date(`${window.startIso}T18:00:00Z`),
        agents: []
      })
      await conversation.save()

      mockGetSpreadsheetContext.mockResolvedValue(
        `Event: AI Policy Panel | Date: ${window.startIso} | Time: 3:00 PM\n` +
          `Event: Finance Committee Budget Deadline | Date: ${window.startIso}`
      )
      mockGetChatPromptResponse.mockResolvedValue({
        events: [
          {
            eventName: 'AI Policy Panel',
            date: window.startIso,
            startTime: '3:00 PM',
            suitableForPlatform: true,
            reason: 'Public panel discussion.',
            hostedHere: true,
            matchedConversationName: 'AI Policy Panel',
            isDraft: true
          },
          {
            eventName: 'Finance Committee Budget Deadline',
            date: window.startIso,
            suitableForPlatform: false,
            reason: 'A deadline, not a live gathering.',
            hostedHere: false
          }
        ]
      })

      const responses = await buildScheduleReviewResponse.call(buildAgentContext() as never)

      expect(responses).toHaveLength(1)
      expect(responses[0].responseKind).toBe('weeklyScheduleReview')
      expect(responses[0].channels).toEqual([adminChannel])
      expect(responses[0].message).toContain('AI Policy Panel')
      expect(responses[0].message).toContain('hosted as "AI Policy Panel"')
      // The real missingRequirements/buildEventSummaryLines output for the matched conversation —
      // this is the new links/resource reminder, not anything the mocked LLM call controls.
      expect(responses[0].message).toContain('Missing before this can run')
      expect(responses[0].message).toContain('Zoom Meeting URL')
      expect(responses[0].message).toContain('Finance Committee Budget Deadline')
      expect(mockGetSpreadsheetContext).toHaveBeenCalledWith(scheduleSheetUrl)
    })
  })

  describe('schedule snapshot (Monday)', () => {
    it('matches this week’s event against a real draft conversation and appends its reminder', async () => {
      const window = weekWindow(0)
      const conversation = new Conversation({
        name: 'New Member Orientation',
        owner: registeredUser._id,
        draft: true,
        scheduledTime: new Date(`${window.startIso}T18:00:00Z`),
        agents: []
      })
      await conversation.save()

      mockGetSpreadsheetContext.mockResolvedValue(`Event: New Member Orientation | Date: ${window.startIso}`)
      mockGetChatPromptResponse.mockResolvedValue({
        events: [
          {
            eventName: 'New Member Orientation',
            date: window.startIso,
            hostedHere: true,
            matchedConversationName: 'New Member Orientation',
            isDraft: true
          }
        ]
      })

      const responses = await buildScheduleSnapshotResponse.call(buildAgentContext() as never)

      expect(responses).toHaveLength(1)
      expect(responses[0].responseKind).toBe('weeklyScheduleSnapshot')
      expect(responses[0].message).toContain('New Member Orientation')
      expect(responses[0].message).toContain(':memo:')
      expect(responses[0].message).toContain('hosted as "New Member Orientation"')
      // No topic/conversationType on this draft — missingRequirements flags exactly that, same
      // as the topic-less draft case in the conversationCreated tests above.
      expect(responses[0].message).toContain('a series')
    })

    it('skips when a snapshot was already posted recently (real debounce record)', async () => {
      await Message.create({
        conversation: adminConversationId,
        body: 'placeholder',
        pseudonym: 'Admin',
        pseudonymId: new mongoose.Types.ObjectId(),
        channels: [adminChannel.name],
        responseKind: 'weeklyScheduleSnapshot'
      })

      const responses = await buildScheduleSnapshotResponse.call(buildAgentContext() as never)

      expect(responses).toEqual([])
      expect(mockGetSpreadsheetContext).not.toHaveBeenCalled()
    })
  })
})
