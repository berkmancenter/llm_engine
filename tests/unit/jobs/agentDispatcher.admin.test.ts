import setupIntTest from '../../utils/setupIntTest.js'
import { insertUsers, registeredUser } from '../../fixtures/user.fixture.js'
import { publicTopic, privateTopic } from '../../fixtures/conversation.fixture.js'
import { insertTopics } from '../../fixtures/topic.fixture.js'
import { Agent, Conversation } from '../../../src/models/index.js'
import schedule from '../../../src/jobs/schedule.js'
import agentDispatcher from '../../../src/jobs/agentDispatcher.js'

/* Unlike agent.event.test.ts (which calls admin.onConversationEvent directly with a fake
   capabilities object), this file uses REAL Mongo documents and the REAL, unmocked
   capabilities.ts + access.assertCanRead chain — so it actually proves admin's two read grants
   route correctly: allTopics for conversationCreated (even with no topic at all yet, the whole
   reason that grant isn't allPublicTopics/topicIds-scoped — see capabilities.ts), and
   allPublicTopics for conversationStopped (a private event's summary must NOT reach this channel).
   Only schedule.conversationEvent is mocked, so no real agenda job runs. */

setupIntTest()

describe('agentDispatcher routes conversationCreated to admin via its real capabilities', () => {
  let adminAgent
  let scheduleSpy: jest.SpyInstance

  beforeEach(async () => {
    await insertUsers([registeredUser])

    // admin's own Slack-channel conversation — distinct from the newly created event
    // conversation the dispatched event is about.
    const adminConversation = new Conversation({
      name: 'Admin',
      owner: registeredUser._id,
      agents: [],
      messages: []
    })
    await adminConversation.save()

    adminAgent = new Agent({
      agentType: 'admin',
      conversation: adminConversation._id,
      active: true
    })
    await adminAgent.save()

    scheduleSpy = jest.spyOn(schedule, 'conversationEvent').mockResolvedValue(undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('notifies admin when a conversation is created with NO topic yet (a brand-new draft)', async () => {
    await agentDispatcher.dispatch(
      { type: 'conversationCreated', conversationId: 'draft-conv-id' },
      { type: 'conversation', id: 'draft-conv-id' }
    )

    expect(scheduleSpy).toHaveBeenCalledWith({
      agentId: adminAgent._id.toString(),
      event: { type: 'conversationCreated', conversationId: 'draft-conv-id' }
    })
  })

  it('notifies admin when a conversation is created WITH a topic', async () => {
    await agentDispatcher.dispatch(
      { type: 'conversationCreated', conversationId: 'conv-with-topic-id', topicId: 'topic-1' },
      { type: 'conversation', id: 'conv-with-topic-id', topicId: 'topic-1' }
    )

    expect(scheduleSpy).toHaveBeenCalledWith({
      agentId: adminAgent._id.toString(),
      event: { type: 'conversationCreated', conversationId: 'conv-with-topic-id', topicId: 'topic-1' }
    })
  })

  /* admin's own onConversationEvent handler already no-ops on anything but conversationCreated,
     but without this grant restriction agentDispatcher would still schedule (and trace) a wasted
     job for every participant joining every conversation in every topic, system-wide — the same
     shape of bug fixed for numberCruncher/communityAssistant. */
  it('does NOT notify admin for an unrelated event type', async () => {
    await agentDispatcher.dispatch(
      { type: 'participantJoined', conversationId: 'other-conv-id', userId: 'user-1', name: 'Alex' },
      { type: 'conversation', id: 'other-conv-id', topicId: 'topic-1', topicIsPrivate: false }
    )

    expect(scheduleSpy).not.toHaveBeenCalled()
  })
})

describe('agentDispatcher routes conversationStartingSoon to admin via its real capabilities', () => {
  let adminAgent
  let scheduleSpy: jest.SpyInstance

  beforeEach(async () => {
    await insertUsers([registeredUser])
    await insertTopics([publicTopic, privateTopic])

    const adminConversation = new Conversation({
      name: 'Admin',
      owner: registeredUser._id,
      agents: [],
      messages: []
    })
    await adminConversation.save()

    adminAgent = new Agent({
      agentType: 'admin',
      conversation: adminConversation._id,
      active: true
    })
    await adminAgent.save()

    scheduleSpy = jest.spyOn(schedule, 'conversationEvent').mockResolvedValue(undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('notifies admin for a scheduled event on a PUBLIC topic', async () => {
    await agentDispatcher.dispatch(
      { type: 'conversationStartingSoon', conversationId: 'starting-soon-conv-id', topicId: publicTopic._id.toString() },
      { type: 'conversation', id: 'starting-soon-conv-id', topicId: publicTopic._id.toString() }
    )

    expect(scheduleSpy).toHaveBeenCalledWith({
      agentId: adminAgent._id.toString(),
      event: {
        type: 'conversationStartingSoon',
        conversationId: 'starting-soon-conv-id',
        topicId: publicTopic._id.toString()
      }
    })
  })

  // Same allTopics grant as conversationCreated, not allPublicTopics like conversationStopped:
  // admin needs visibility into a private event's organizer nudge too, same reasoning as the
  // creation notice (see capabilities.ts) — and the dispatch here doesn't even populate
  // topicIsPrivate (see jobs/handlers/conversation.ts), so only allTopics could route this at all.
  it('notifies admin for a scheduled event on a PRIVATE topic too', async () => {
    await agentDispatcher.dispatch(
      { type: 'conversationStartingSoon', conversationId: 'starting-soon-conv-id', topicId: privateTopic._id.toString() },
      { type: 'conversation', id: 'starting-soon-conv-id', topicId: privateTopic._id.toString() }
    )

    expect(scheduleSpy).toHaveBeenCalledWith({
      agentId: adminAgent._id.toString(),
      event: {
        type: 'conversationStartingSoon',
        conversationId: 'starting-soon-conv-id',
        topicId: privateTopic._id.toString()
      }
    })
  })

  it('does NOT notify admin for an unrelated event type', async () => {
    await agentDispatcher.dispatch(
      { type: 'participantJoined', conversationId: 'other-conv-id', userId: 'user-1', name: 'Alex' },
      { type: 'conversation', id: 'other-conv-id', topicId: 'topic-1', topicIsPrivate: false }
    )

    expect(scheduleSpy).not.toHaveBeenCalled()
  })
})

describe('agentDispatcher routes conversationStopped to admin for PUBLIC topics only', () => {
  let adminAgent
  let scheduleSpy: jest.SpyInstance

  beforeEach(async () => {
    await insertUsers([registeredUser])
    await insertTopics([publicTopic, privateTopic])

    const adminConversation = new Conversation({
      name: 'Admin',
      owner: registeredUser._id,
      agents: [],
      messages: []
    })
    await adminConversation.save()

    adminAgent = new Agent({
      agentType: 'admin',
      conversation: adminConversation._id,
      active: true
    })
    await adminAgent.save()

    scheduleSpy = jest.spyOn(schedule, 'conversationEvent').mockResolvedValue(undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('notifies admin when a PUBLIC topic conversation stops', async () => {
    await agentDispatcher.dispatch(
      { type: 'conversationStopped', conversationId: 'stopped-conv-id', topicId: publicTopic._id.toString() },
      { type: 'conversation', id: 'stopped-conv-id', topicId: publicTopic._id.toString(), topicIsPrivate: false }
    )

    expect(scheduleSpy).toHaveBeenCalledWith({
      agentId: adminAgent._id.toString(),
      event: { type: 'conversationStopped', conversationId: 'stopped-conv-id', topicId: publicTopic._id.toString() }
    })
  })

  /* Unlike numberCruncher (allTopics, since it still has to price private-topic spend), admin's
     event-ended summary is scoped to allPublicTopics — a private event's wrap-up stays private to
     its own community, same as communityAssistant's own event_ended announcement. */
  it('does NOT notify admin when a PRIVATE topic conversation stops', async () => {
    await agentDispatcher.dispatch(
      { type: 'conversationStopped', conversationId: 'stopped-conv-id', topicId: privateTopic._id.toString() },
      { type: 'conversation', id: 'stopped-conv-id', topicId: privateTopic._id.toString(), topicIsPrivate: true }
    )

    expect(scheduleSpy).not.toHaveBeenCalled()
  })
})
