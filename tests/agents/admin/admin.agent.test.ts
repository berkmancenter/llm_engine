import setupIntTest from '../../utils/setupIntTest.js'
import { insertUsers, registeredUser } from '../../fixtures/user.fixture.js'
import { insertTopics, newPublicTopic } from '../../fixtures/topic.fixture.js'
import { Conversation } from '../../../src/models/index.js'
import adminAgentType from '../../../src/agents/admin/agent.js'

setupIntTest()

const adminChannel = { name: 'admin' }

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
