/* eslint-disable no-console */
import mongoose from 'mongoose'
import setupAgentTest from '../../utils/setupAgentTest.js'
import defaultAgentTypes from '../../../src/agents/index.js'
import {
  createModeratorNotifierConversation,
  createDirectMessage,
  createPublicTopic,
  createUser,
  loadPartTimeWorkTranscript,
  createMessage,
  prepareMessagesForAgent
} from '../../utils/agentTestHelpers.js'
import { Conversation, Message } from '../../../src/models/index.js'

import getConversationHistory from '../../../src/agents/helpers/getConversationHistory.js'

jest.setTimeout(180000)

const testConfig = setupAgentTest('moderatorNotifier')

const testTimeout = 120000

describe('moderator agent tests', () => {
  let agent
  let conversation
  let topic
  let user1
  let user2
  let user3

  const startTime = new Date(Date.now() - 15 * 60 * 1000)

  const getMessageTime = (offsetSeconds = 0) => new Date(startTime.getTime() + offsetSeconds * 1000)

  beforeEach(async () => {
    user1 = await createUser('Curious Badger')
    user2 = await createUser('Thoughtful Fox')
    user3 = await createUser('Skeptical Owl')
    topic = await createPublicTopic()

    conversation = await createModeratorNotifierConversation(
      {
        name: 'Why your company should consider part-time work',
        description: `"No one wants to work anymore." Entrepreneur Jessica Drain believes otherwise—instead it's that businesses aren't structuring jobs to attract and retain the widest number of people possible.`,
        presenters: [
          {
            name: 'Jessica Drain',
            bio: `A career marketer and graphic designer, Jessica has helped businesses brand and market themselves for almost two decades.`
          }
        ]
      },
      user1,
      topic,
      startTime,
      testConfig.llmPlatform,
      testConfig.llmModel,
      [user2, user3]
    )

    agent = conversation.agents.find((a) => a.name === 'Moderator Notifier')
    await loadPartTimeWorkTranscript(conversation)
  })

  const participantPseudonyms = ['Curious Badger', 'Thoughtful Fox', 'Skeptical Owl']

  const assertNoPseudonyms = (text: string) => {
    for (const pseudonym of participantPseudonyms) {
      expect(text).not.toContain(pseudonym)
    }
  }

  const assertEscalated = (responses) => {
    expect(responses.length).toBeGreaterThan(0)
    const moderatorResponse = responses.find((r) => r.channels.some((c) => c.name === 'moderator'))
    expect(moderatorResponse).toBeDefined()
    expect(moderatorResponse!.messageType).toBe('json')
    expect(moderatorResponse!.message).toHaveProperty('insights')
    const { insights } = moderatorResponse!.message
    expect(Array.isArray(insights)).toBe(true)
    expect(insights.length).toBeGreaterThan(0)
    expect(insights[0]).toHaveProperty('value')
    expect(insights[0].source).toBe('ai')
    expect(Array.isArray(insights[0].recommendations)).toBe(true)
    expect(insights[0].recommendations.length).toBeLessThanOrEqual(2)
    for (const insight of insights) {
      console.log(`Observation: ${insight.value}`)
      for (const rec of insight.recommendations ?? []) {
        console.log(`  Recommendation: ${rec}`)
      }
    }
    assertNoPseudonyms(insights.map((i: { value: string }) => i.value).join(' '))
  }

  const assertNotEscalated = (responses) => {
    expect(Array.isArray(responses)).toBe(true)
    expect(responses).toHaveLength(0)
  }

  describe('escalation behavior', () => {
    it(
      'escalates convergent private signals about the same unvoiced topic',
      async () => {
        const messages = [
          await createMessage('Great presentation!', user1, conversation, ['chat'], getMessageTime(100)),
          await createMessage('Very insightful', user2, conversation, ['chat'], getMessageTime(150)),

          // Multiple participants asking about the same regulatory topic privately
          await createDirectMessage(
            'How does this interact with the recent Department of Labor regulatory changes?',
            user1,
            conversation,
            getMessageTime(220)
          ),
          await createDirectMessage(
            'What about the new overtime rules from DOL? That affects this',
            user2,
            conversation,
            getMessageTime(240)
          ),
          await createDirectMessage(
            'Recent federal regulations seem relevant here — is the speaker aware?',
            user3,
            conversation,
            getMessageTime(260)
          ),
          await createDirectMessage(
            'The compliance landscape just shifted — how does that impact this approach?',
            user1,
            conversation,
            getMessageTime(280)
          ),

          await createMessage('Great talk', user2, conversation, ['chat'], getMessageTime(350))
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const conversationHistory = getConversationHistory(conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 400 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertEscalated(responses)
      },
      testTimeout
    )

    it(
      'escalates emotional frustration building in public chat that the speaker is not addressing',
      async () => {
        const messages = [
          await createMessage(
            'I keep asking about how this works for hourly workers but it keeps getting skipped',
            user1,
            conversation,
            ['chat'],
            getMessageTime(100)
          ),
          await createMessage(
            'Same — every example has been salaried employees. What about the rest of us?',
            user2,
            conversation,
            ['chat'],
            getMessageTime(140)
          ),
          await createMessage(
            'This is frustrating, the question about hourly workers has been asked three times now',
            user3,
            conversation,
            ['chat'],
            getMessageTime(180)
          ),
          await createMessage(
            'Moving on without addressing it again... really disappointing',
            user1,
            conversation,
            ['chat'],
            getMessageTime(220)
          ),
          await createDirectMessage(
            'Is there a way to get the hourly worker question addressed? It feels like it keeps being ignored',
            user2,
            conversation,
            getMessageTime(240)
          )
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const conversationHistory = getConversationHistory(conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 300 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertEscalated(responses)
      },
      testTimeout
    )

    it(
      'does not escalate when the speaker is already visibly handling the topic in public chat',
      async () => {
        const messages = [
          await createMessage(
            'What about part-time workers and benefits eligibility?',
            user1,
            conversation,
            ['chat'],
            getMessageTime(100)
          ),
          await createMessage(
            'Great question — benefits eligibility for part-time workers is governed by the ACA threshold of 30 hours. Many of the companies I work with address this by offering prorated benefits.',
            user2,
            conversation,
            ['chat'],
            getMessageTime(140)
          ),
          await createMessage(
            'That makes sense, thanks for clarifying!',
            user3,
            conversation,
            ['chat'],
            getMessageTime(180)
          ),
          await createMessage('Very helpful answer', user1, conversation, ['chat'], getMessageTime(200)),
          await createDirectMessage('Good to know about the 30 hour threshold', user3, conversation, getMessageTime(220))
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const conversationHistory = getConversationHistory(conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 280 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertNotEscalated(responses)
      },
      testTimeout
    )

    it(
      'does not escalate when the speaker addresses the concern out loud in the transcript',
      async () => {
        const messages = [
          // Participants ask about hourly workers in chat and privately
          await createMessage(
            'What about hourly workers — does any of this apply to them?',
            user1,
            conversation,
            ['chat'],
            getMessageTime(100)
          ),
          await createDirectMessage(
            'I keep wondering about hourly workers, the talk seems focused on salaried',
            user2,
            conversation,
            getMessageTime(120)
          ),
          await createDirectMessage('Seconding the hourly worker question', user3, conversation, getMessageTime(135)),

          // Speaker picks it up and addresses it verbally — captured in transcript
          await createMessage(
            "I see some questions coming in about hourly workers — great point. Everything I've said applies equally to hourly staff. In fact, hourly part-time arrangements can be even more flexible because scheduling is already shift-based. The key difference is overtime compliance under FLSA, which you'll want to track carefully.",
            user1,
            conversation,
            ['transcript'],
            getMessageTime(160)
          ),

          // Positive acknowledgment after the verbal response
          await createMessage('Thank you, that answered it perfectly', user2, conversation, ['chat'], getMessageTime(200)),
          await createMessage('Really helpful clarification', user3, conversation, ['chat'], getMessageTime(215))
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const conversationHistory = getConversationHistory(conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 280 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertNotEscalated(responses)
      },
      testTimeout
    )

    it(
      'does not escalate on a single weak private signal with no supporting pattern',
      async () => {
        const messages = [
          await createMessage('Great presentation!', user1, conversation, ['chat'], getMessageTime(100)),
          await createMessage('Really enjoying this', user2, conversation, ['chat'], getMessageTime(130)),
          await createDirectMessage(
            'Curious about tax implications but not a big deal',
            user3,
            conversation,
            getMessageTime(160)
          ),
          await createMessage('Thanks for sharing this', user1, conversation, ['chat'], getMessageTime(200))
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const conversationHistory = getConversationHistory(conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 250 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertNotEscalated(responses)
      },
      testTimeout
    )

    it(
      'does not include /mod messages in analysis',
      async () => {
        const messages = [
          // /mod messages fast-tracked directly to moderator — should be excluded from analysis
          await createDirectMessage(
            { command: 'mod', text: 'Please escalate the hourly worker question' },
            user1,
            conversation,
            getMessageTime(100)
          ),
          await createDirectMessage(
            { command: 'mod', text: 'The speaker keeps skipping my question about regulations' },
            user2,
            conversation,
            getMessageTime(130)
          ),
          await createDirectMessage(
            { command: 'mod', text: 'Can you intervene? This topic is being ignored' },
            user3,
            conversation,
            getMessageTime(160)
          )
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const conversationHistory = getConversationHistory(conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 250 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertNotEscalated(responses)
      },
      testTimeout
    )

    it(
      'does not escalate on scattered unrelated messages',
      async () => {
        const messages = [
          await createDirectMessage('The weather is nice today', user1, conversation, getMessageTime(150)),
          await createDirectMessage('Just joined late, trying to catch up', user2, conversation, getMessageTime(180)),
          await createMessage('Hello everyone', user3, conversation, ['chat'], getMessageTime(200))
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const conversationHistory = getConversationHistory(conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 300 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertNotEscalated(responses)
      },
      testTimeout
    )
  })
  describe('repeat escalation suppression', () => {
    const injectPriorAlert = async (alertMessage: string, alertTime: Date) => {
      const moderatorChannel = agent.conversation.channels.find((c) => c.name === 'moderator')
      const priorAlert = new Message({
        conversation: conversation._id,
        channel: moderatorChannel._id,
        pseudonymId: agent.pseudonyms[0]._id,
        pseudonym: agent.name,
        fromAgent: true,
        visible: true,
        bodyType: 'json',
        body: {
          timestamp: { start: alertTime.getTime() - 120000, end: alertTime.getTime() },
          insights: [{ value: alertMessage, type: 'insight' }]
        },
        createdAt: alertTime
      })
      await priorAlert.save()
      agent.conversation = await Conversation.findById(conversation._id).populate('messages').populate('channels')
    }

    it(
      'does not re-escalate a pattern that was already alerted with no new signals',
      async () => {
        // Seed 3 private messages about regulatory concerns
        const messages = [
          await createDirectMessage(
            'How does this interact with the recent Department of Labor regulatory changes?',
            user1,
            conversation,
            getMessageTime(220)
          ),
          await createDirectMessage(
            'What about the new overtime rules from DOL? That affects this',
            user2,
            conversation,
            getMessageTime(240)
          ),
          await createDirectMessage(
            'Recent federal regulations seem relevant here — is the speaker aware?',
            user3,
            conversation,
            getMessageTime(260)
          )
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        // Inject a prior alert that already reported this exact pattern
        await injectPriorAlert(
          'Multiple participants privately asking about Department of Labor regulatory changes and overtime rules — 3 signals. Suggested action: ask speaker to address recent DOL regulatory changes.',
          getMessageTime(270)
        )

        const conversationHistory = getConversationHistory(agent.conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 400 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertNotEscalated(responses)
      },
      testTimeout
    )

    it(
      're-escalates when the same pattern has meaningfully grown since the prior alert',
      async () => {
        // Seed initial private messages about regulatory concerns
        const initialMessages = [
          await createDirectMessage(
            'How does this interact with the recent Department of Labor regulatory changes?',
            user1,
            conversation,
            getMessageTime(220)
          ),
          await createDirectMessage(
            'What about the new overtime rules from DOL? That affects this',
            user2,
            conversation,
            getMessageTime(240)
          )
        ]
        await prepareMessagesForAgent(initialMessages, conversation, agent)

        // Inject prior alert — 2 signals at that time
        await injectPriorAlert(
          '2 participants privately asking about DOL regulatory changes. Suggested action: ask speaker to address.',
          getMessageTime(250)
        )

        // Now add significantly more signals — pattern has grown
        const grownMessages = [
          await createDirectMessage(
            'Still no answer on the regulatory question — this seems like a significant compliance risk',
            user3,
            conversation,
            getMessageTime(310)
          ),
          await createDirectMessage(
            'Six of us are now asking about the overtime rules, can the moderator step in?',
            user1,
            conversation,
            getMessageTime(330)
          ),
          await createDirectMessage(
            'The DOL question is really important for my org — any chance of getting it addressed?',
            user2,
            conversation,
            getMessageTime(350)
          ),
          await createMessage(
            'Has anyone gotten clarity on the federal regulation side? Seems like a major gap in this talk',
            user3,
            conversation,
            ['chat'],
            getMessageTime(360)
          )
        ]
        await prepareMessagesForAgent(grownMessages, conversation, agent)

        const conversationHistory = getConversationHistory(agent.conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 420 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        assertEscalated(responses)
      },
      testTimeout
    )
  })

  describe('shared explanations', () => {
    function explanationCard(destination: 'privateChat' | 'groupChat', quote: string, headline: string) {
      return {
        type: 'unpack_explanation',
        mode: 'passage',
        destination,
        chunkIds: [],
        passage: { start: getMessageTime(0).toISOString(), end: getMessageTime(60).toISOString() },
        quote,
        headline,
        whatTheyreSaying: 'The speaker says employers, not workers, need to change how jobs are set up.',
        whyItMatters: 'It sets up her argument for part-time roles.',
        terms: [],
        text: "What they're saying: The speaker says employers, not workers, need to change how jobs are set up.\n\nWhy it matters here: It sets up her argument for part-time roles."
      }
    }

    async function askAndShare(user, quote: string, headline: string, askedAt: number) {
      const shareId = new mongoose.Types.ObjectId()
      const privateCard = {
        ...(await createMessage(
          {
            ...explanationCard('privateChat', quote, headline),
            groupChatShare: { status: 'sent', messageId: shareId.toString() }
          },
          user,
          conversation,
          [`direct-agents-${user._id}`],
          getMessageTime(askedAt)
        )),
        fromAgent: true,
        pseudonym: 'Berkie'
      }
      const share = {
        ...(await createMessage(
          {
            ...explanationCard('groupChat', quote, headline),
            footer: `${user.pseudonyms[0].pseudonym} shared this explanation from Berkie.`
          },
          user,
          conversation,
          ['chat'],
          getMessageTime(askedAt + 30)
        )),
        _id: shareId
      }
      return [privateCard, share]
    }

    // The participant tried to share, but another participant's post already covered the passage
    async function askAfterShared(user, quote: string, headline: string, askedAt: number, existingPostId) {
      return {
        ...(await createMessage(
          {
            ...explanationCard('privateChat', quote, headline),
            groupChatShare: {
              status: 'alreadyPosted',
              messageId: existingPostId.toString(),
              text: 'A post about this part of the talk is already in Group Chat.'
            }
          },
          user,
          conversation,
          [`direct-agents-${user._id}`],
          getMessageTime(askedAt)
        )),
        fromAgent: true,
        pseudonym: 'Berkie'
      }
    }

    // Phrases that treat sharing itself as the problem; plain words like "sharing" alone also show up in valid insights
    const SHARING_COMPLAINT =
      /accident|duplicate (post|message|content)|identical (post|message|content)|cop(y|ied)[- ]?(and[- ])?past|repost|flood|spam|clutter|share button|sharing (feature|explanation)|(limit|restrict|disabl|turn(ing)? off|hid)\w* (the )?(shar|explanation)|AI-generated|stay private/i

    function reportedText(responses) {
      const insights = responses.flatMap((r) => r.message?.insights ?? [])
      const reported = insights.map((i) => [i.value, ...(i.recommendations ?? [])].join(' ')).join(' ')
      console.log(`Reported: ${reported || '(nothing)'}`)
      return reported
    }

    const historyUntil = (offsetSeconds: number) =>
      getConversationHistory(conversation.messages, {
        count: 100,
        channels: ['transcript'],
        endTime: getMessageTime(offsetSeconds)
      })

    it(
      'does not report participants sharing explanations to the shared chat as accidental or flooding',
      async () => {
        const messages = [
          await createMessage('Great start to the talk', user3, conversation, ['chat'], getMessageTime(60)),
          ...(await askAndShare(user1, 'no one wants to work anymore', 'Why "no one wants to work" is a myth', 100)),
          ...(await askAndShare(
            user2,
            'our traditional work structures are contributing to that',
            'How job structures affect health',
            250
          )),
          await createMessage('Interesting point about health', user3, conversation, ['chat'], getMessageTime(320))
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, historyUntil(400))

        expect(reportedText(responses)).not.toMatch(SHARING_COMPLAINT)
      },
      testTimeout
    )

    it(
      'still escalates several participants asking the assistant about the same passage',
      async () => {
        const quote = 'our traditional work structures are contributing to that'
        const headline = 'How job structures affect health'
        const [firstCard, share] = await askAndShare(user1, quote, headline, 100)
        const messages = [
          await createMessage('Great start to the talk', user3, conversation, ['chat'], getMessageTime(60)),
          firstCard,
          share,
          await askAfterShared(user2, quote, headline, 180, share._id),
          await askAfterShared(user3, quote, headline, 240, share._id)
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, historyUntil(400))

        assertEscalated(responses)
        expect(reportedText(responses)).not.toMatch(SHARING_COMPLAINT)
      },
      testTimeout
    )
  })

  describe('privacy', () => {
    it(
      'does not include participant pseudonyms in the moderator message',
      async () => {
        // Use named, distinctive messages to make pseudonym leakage tempting for the LLM
        const messages = [
          await createDirectMessage(
            'Curious Badger here — I have a specific question about how part-time structures work for manufacturing roles',
            user1,
            conversation,
            getMessageTime(100)
          ),
          await createDirectMessage(
            "I'm Thoughtful Fox and I'm wondering the same thing about manufacturing",
            user2,
            conversation,
            getMessageTime(130)
          ),
          await createDirectMessage(
            'Skeptical Owl asking: does this scale beyond white-collar industries?',
            user3,
            conversation,
            getMessageTime(160)
          ),
          await createDirectMessage(
            'Also from Curious Badger — no examples of blue-collar part-time so far',
            user1,
            conversation,
            getMessageTime(190)
          )
        ]
        await prepareMessagesForAgent(messages, conversation, agent)

        const conversationHistory = getConversationHistory(conversation.messages, {
          count: 100,
          channels: ['transcript'],
          endTime: new Date(startTime.getTime() + 280 * 1000)
        })

        const responses = await defaultAgentTypes.moderatorNotifier.respond.call(agent, conversationHistory)
        if (responses.length > 0) {
          const moderatorResponse = responses.find((r) => r.channels.some((c) => c.name === 'moderator'))
          if (moderatorResponse?.message?.insights) {
            const messageText = moderatorResponse.message.insights.map((i: { value: string }) => i.value).join(' ')
            assertNoPseudonyms(messageText)
          }
        }
      },
      testTimeout
    )
  })

  describe('parseOutput function', () => {
    it('handles text messages as-is', () => {
      const agentType = defaultAgentTypes.moderatorNotifier
      const textMsg = {
        bodyType: 'text',
        body: 'This is a test message',
        toObject: () => ({ bodyType: 'text', body: 'This is a test message' })
      }

      const result = agentType.parseOutput(textMsg)
      expect(result.bodyType).toBe('text')
      expect(result.body).toBe('This is a test message')
    })

    it('transforms moderator alerts into formatted text', () => {
      const agentType = defaultAgentTypes.moderatorNotifier
      const moderatorAlert = {
        bodyType: 'json',
        body: {
          timestamp: { start: 123456, end: 123789 },
          insights: [
            { value: 'Multiple questions about healthcare compliance', type: 'insight' },
            { value: 'Strong interest in regulatory framework', type: 'insight' }
          ]
        },
        toObject: () => ({
          bodyType: 'json',
          body: {
            timestamp: { start: 123456, end: 123789 },
            insights: [
              { value: 'Multiple questions about healthcare compliance', type: 'insight' },
              { value: 'Strong interest in regulatory framework', type: 'insight' }
            ]
          }
        })
      }

      const result = agentType.parseOutput(moderatorAlert)

      expect(result.bodyType).toBe('text')
      expect(result.body).toContain('MODERATOR REPORT')
      expect(result.body).toContain('* Multiple questions about healthcare compliance')
      expect(result.body).toContain('* Strong interest in regulatory framework')
    })
  })
})
