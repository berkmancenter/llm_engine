import admin from '../../../../src/agents/admin/agent.js'
import Conversation from '../../../../src/models/conversation.model.js'

const adminChannel = { name: 'chat', direct: false }
const directChannel = { name: 'direct-topic1-user1', direct: true, participants: [] }

function buildContext(channels: unknown[] = [adminChannel]) {
  return { conversation: { _id: 'admin-conv-id', channels } }
}

function mockCreatedConversation(overrides: Record<string, unknown> = {}) {
  jest.spyOn(Conversation, 'findById').mockReturnValue({
    select: jest.fn().mockReturnValue({
      populate: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: 'c1',
          name: 'The Future of Work',
          conversationType: 'eventAssistant',
          draft: true,
          owner: { username: 'alice', email: 'alice@example.com' },
          eventLinks: {},
          ...overrides
        })
      })
    })
  } as never)
}

describe('admin onConversationEvent', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('posts a plain-text message naming what is missing, even for a topic-less draft', async () => {
    mockCreatedConversation()

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationCreated',
      conversationId: 'c1'
    })

    expect(responses).toHaveLength(1)
    expect(responses[0].visible).toBe(true)
    expect(responses[0].messageType).toBe('text')
    expect(responses[0].responseKind).toBeUndefined()
    expect(responses[0].channels).toEqual([adminChannel])
    expect(responses[0].message).toContain(':memo:')
    expect(responses[0].message).toContain('The Future of Work')
    expect(responses[0].message).toContain('(draft)')
    // No topic on this conversation (a brand-new draft may not have one yet) — missingRequirements
    // flags exactly that, and the handler never needed a topicId to read or report on it.
    expect(responses[0].message).toContain('a series')
    expect(responses[0].message).toContain('No background resources uploaded yet')
    expect(responses[0].message).toContain('edit the event')
    expect(responses[0].message).toContain('organizer: alice')
    expect(responses[0].message).toContain('/admin/eventAssistant/view/c1')
  })

  it('excludes a direct channel from the broadcast, so a stray DM on the host conversation cannot break this', async () => {
    mockCreatedConversation()

    const responses = await admin.onConversationEvent.call(buildContext([adminChannel, directChannel]), {
      type: 'conversationCreated',
      conversationId: 'c1'
    })

    expect(responses[0].channels).toEqual([adminChannel])
  })

  it('does not ask for resources again once some have been uploaded', async () => {
    mockCreatedConversation({ resources: [{ name: 'Slides' }, { name: 'Background reading' }] })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationCreated',
      conversationId: 'c1'
    })

    expect(responses[0].message).not.toContain('No background resources uploaded yet')
  })

  it('falls back to the owner email when no username is set', async () => {
    mockCreatedConversation({ owner: { email: 'bob@example.com' } })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationCreated',
      conversationId: 'c1'
    })

    expect(responses[0].message).toContain('organizer: bob@example.com')
  })

  it('reports nothing missing and no draft badge for a fully set-up event', async () => {
    // No conversationType: missingRequirements only has conversation.topic to check against,
    // decoupling this from whatever properties the real eventAssistant type happens to require.
    mockCreatedConversation({ draft: false, topic: 'topic-1', conversationType: undefined })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationCreated',
      conversationId: 'c1'
    })

    expect(responses[0].message).toContain(':white_check_mark:')
    expect(responses[0].message).not.toContain(':memo:')
    expect(responses[0].message).not.toContain('(draft)')
    expect(responses[0].message).not.toContain('Missing before this can run')
  })

  it('flattens event links across platforms, preferring the short URL', async () => {
    mockCreatedConversation({
      topic: 'topic-1',
      eventLinks: {
        zoom: {
          moderator: {
            label: 'Moderator link',
            url: 'https://example.org/long/moderator',
            shortUrl: 'https://brk.mn/mod'
          },
          participant: {
            label: 'Participant link',
            url: 'https://example.org/long/participant'
          }
        }
      }
    })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationCreated',
      conversationId: 'c1'
    })

    expect(responses[0].message).toContain('Moderator link')
    expect(responses[0].message).toContain('https://brk.mn/mod')
    expect(responses[0].message).toContain('Participant link')
    expect(responses[0].message).toContain('https://example.org/long/participant')
  })

  it('escapes a ] in the conversation name so it cannot close the markdown link early', async () => {
    mockCreatedConversation({ name: 'Q&A: What is [our] strategy]?' })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationCreated',
      conversationId: 'c1'
    })

    // The escaped name, immediately followed by the link's closing "](url)" — proves the link
    // syntax wasn't cut short at the first unescaped ']' in the name.
    expect(responses[0].message).toContain('[Q&A: What is \\[our\\] strategy\\]?](')
  })

  it('escapes a ] in an event link label too', async () => {
    mockCreatedConversation({
      topic: 'topic-1',
      eventLinks: { zoom: { moderator: { label: 'Moderator [internal]', url: 'https://example.org/mod' } } }
    })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationCreated',
      conversationId: 'c1'
    })

    expect(responses[0].message).toContain('[Moderator \\[internal\\]](https://example.org/mod)')
  })

  it('returns nothing when the conversation no longer exists', async () => {
    jest.spyOn(Conversation, 'findById').mockReturnValue({
      select: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) })
      })
    } as never)

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationCreated',
      conversationId: 'missing'
    })

    expect(responses).toEqual([])
  })

  it('ignores other event types', async () => {
    const findByIdSpy = jest.spyOn(Conversation, 'findById')

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStarted',
      conversationId: 'c1'
    })

    expect(responses).toEqual([])
    expect(findByIdSpy).not.toHaveBeenCalled()
  })
})

function mockStoppedConversation(overrides: Record<string, unknown> = {}) {
  jest.spyOn(Conversation, 'findById').mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: 'c1',
        name: 'The Future of Work',
        conversationType: 'eventAssistant',
        postEventAnalysis: { summary: 'A lively discussion about remote work policy.' },
        ...overrides
      })
    })
  } as never)
}

describe('admin onConversationEvent — conversationStopped', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('posts a plain-text message with the post-event summary', async () => {
    mockStoppedConversation()

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStopped',
      conversationId: 'c1'
    })

    expect(responses).toHaveLength(1)
    expect(responses[0].visible).toBe(true)
    expect(responses[0].messageType).toBe('text')
    expect(responses[0].responseKind).toBeUndefined()
    expect(responses[0].channels).toEqual([adminChannel])
    expect(responses[0].message).toContain(':tada:')
    expect(responses[0].message).toContain('The Future of Work')
    expect(responses[0].message).toContain('A lively discussion about remote work policy.')
    expect(responses[0].message).toContain('/admin/eventAssistant/view/c1')
  })

  it('escapes a ] in the conversation name so it cannot close the markdown link early', async () => {
    mockStoppedConversation({ name: 'Q&A: What is [our] strategy]?' })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStopped',
      conversationId: 'c1'
    })

    expect(responses[0].message).toContain('[Q&A: What is \\[our\\] strategy\\]?](')
  })

  it('posts nothing when the conversation has no post-event summary yet', async () => {
    mockStoppedConversation({ postEventAnalysis: undefined })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStopped',
      conversationId: 'c1'
    })

    expect(responses).toEqual([])
  })

  it('returns nothing when the conversation no longer exists', async () => {
    jest.spyOn(Conversation, 'findById').mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) })
    } as never)

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStopped',
      conversationId: 'missing'
    })

    expect(responses).toEqual([])
  })
})

describe('admin onConversationEvent — conversationStartingSoon', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('posts the same links/missing-requirements/resources summary as conversationCreated, with a starting-soon header', async () => {
    mockCreatedConversation({ draft: false, topic: 'topic-1', conversationType: undefined })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStartingSoon',
      conversationId: 'c1'
    })

    expect(responses).toHaveLength(1)
    expect(responses[0].visible).toBe(true)
    expect(responses[0].messageType).toBe('text')
    expect(responses[0].channels).toEqual([adminChannel])
    expect(responses[0].message).toContain('⏰')
    expect(responses[0].message).toContain('The Future of Work')
    expect(responses[0].message).toContain('starts in about an hour')
    expect(responses[0].message).not.toContain('(still a draft!)')
    expect(responses[0].message).toContain('organizer: alice')
  })

  // The whole point of this reminder: an organizer who never fixed a draft, or never uploaded
  // resources, gets nudged again right before it matters — not gated on draft status the way
  // auto-start/adapter-pre-start jobs are (see jobs/handlers/conversation.ts's own comment).
  it('still reports what is missing and flags the draft, for a draft about to start', async () => {
    mockCreatedConversation()

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStartingSoon',
      conversationId: 'c1'
    })

    expect(responses[0].message).toContain('(still a draft!)')
    expect(responses[0].message).toContain('a series')
    expect(responses[0].message).toContain('No background resources uploaded yet')
  })

  it('does not ask for resources again once some have been uploaded', async () => {
    mockCreatedConversation({ resources: [{ name: 'Slides' }] })

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStartingSoon',
      conversationId: 'c1'
    })

    expect(responses[0].message).not.toContain('No background resources uploaded yet')
  })

  it('returns nothing when the conversation no longer exists', async () => {
    jest.spyOn(Conversation, 'findById').mockReturnValue({
      select: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) })
      })
    } as never)

    const responses = await admin.onConversationEvent.call(buildContext(), {
      type: 'conversationStartingSoon',
      conversationId: 'missing'
    })

    expect(responses).toEqual([])
  })
})
