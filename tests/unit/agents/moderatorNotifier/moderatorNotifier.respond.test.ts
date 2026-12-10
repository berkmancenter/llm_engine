import { jest } from '@jest/globals'
import mongoose from 'mongoose'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetChatPromptResponse = jest.fn<(...args: any[]) => Promise<any>>()

jest.unstable_mockModule('../src/agents/helpers/llmChain.js', () => ({
  getChatPromptResponse: mockGetChatPromptResponse
}))

// The transcript search needs a vector store; these tests only check the chat text sent to the model
jest.unstable_mockModule('../src/agents/helpers/transcript.js', () => ({
  default: {
    getTranscript: () => '',
    searchTranscript: async () => ({ chunks: '' })
  }
}))

const { default: moderatorNotifier } = await import('../../../../src/agents/moderatorNotifier/moderatorNotifier.js')
const { default: Message } = await import('../../../../src/models/message.model.js')

const MINUTE = 60 * 1000
const conversationId = new mongoose.Types.ObjectId()
const participantId = new mongoose.Types.ObjectId()
const privateChatName = `direct-agents-${participantId}`
const pseudonym = 'Curious Badger'

const headline = 'What the speaker meant by "error budget"'
const quote = 'Missing it eats the error budget.'
const explanationText =
  "What they're saying: Missing the reliability target uses up the budget for mistakes.\n\nWhy it matters here: Feature work stops next."

function card(destination: 'privateChat' | 'groupChat', extra: Record<string, unknown> = {}) {
  return {
    type: 'unpack_explanation',
    mode: 'passage',
    destination,
    chunkIds: [],
    passage: { start: new Date().toISOString(), end: new Date().toISOString() },
    quote,
    whatTheyreSaying: 'Missing the reliability target uses up the budget for mistakes.',
    whyItMatters: 'Feature work stops next.',
    terms: [],
    headline,
    text: explanationText,
    ...extra
  }
}

function message(fields: Record<string, unknown>) {
  const createdAt = (fields.createdAt as Date) ?? new Date(Date.now() - MINUTE)
  return new Message({
    _id: new mongoose.Types.ObjectId(),
    conversation: conversationId,
    owner: participantId,
    pseudonym,
    pseudonymId: new mongoose.Types.ObjectId(),
    bodyType: 'text',
    fromAgent: false,
    visible: true,
    createdAt,
    updatedAt: createdAt,
    ...fields
  })
}

function groupChatShare(extra: Record<string, unknown> = {}) {
  return message({
    bodyType: 'json',
    body: card('groupChat', { footer: `${pseudonym} shared this.` }),
    channels: ['chat'],
    ...extra
  })
}

function privateChatCard(share?: { status: string; messageId: string }) {
  return message({
    bodyType: 'json',
    body: card('privateChat', share ? { groupChatShare: share } : {}),
    channels: [privateChatName],
    fromAgent: true,
    pseudonym: 'Berkie',
    createdAt: new Date(Date.now() - 2 * MINUTE)
  })
}

function buildContext(messages: unknown[]) {
  return {
    name: 'Moderator Notifier',
    getLLM: async () => 'fake-llm',
    llmTemplates: {},
    conversation: {
      _id: conversationId,
      name: 'Reliability engineering',
      messages,
      channels: [
        { name: 'chat', direct: false },
        { name: 'moderator', direct: false },
        {
          name: privateChatName,
          direct: true,
          participants: [{ __t: 'User', activePseudonym: { pseudonym } }],
          populate: async () => undefined
        }
      ]
    }
  }
}

async function promptInputFor(messages: unknown[]) {
  await moderatorNotifier.respond.call(buildContext(messages), { messages: [], end: new Date() })
  const [, , , input] = mockGetChatPromptResponse.mock.calls[0]
  return input as { sharedChatHistory: string; privateMessages: string }
}

describe('moderatorNotifier respond: Unpacker cards in the prompt', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetChatPromptResponse.mockResolvedValue({
      shouldEscalate: false,
      isNewPattern: false,
      reasoning: 'nothing to report',
      confidenceScore: 0
    })
  })

  it('shows a shared explanation as one line in each chat, without the explanation itself', async () => {
    const share = groupChatShare()
    const privateCard = privateChatCard({ status: 'sent', messageId: share._id.toString() })

    const { sharedChatHistory, privateMessages } = await promptInputFor([privateCard, share])

    expect(sharedChatHistory).toContain(`${pseudonym}: shared the assistant's explanation of a passage (title: ${headline}`)
    expect(privateMessages).toContain(
      `Assistant (to ${pseudonym}): "explained, because the participant asked, a passage (title: ${headline}; quote: ${quote}), and the participant shared it to the shared chat"`
    )
    expect(sharedChatHistory).not.toContain('Missing the reliability target')
    expect(privateMessages).not.toContain('Missing the reliability target')
  })

  it('leaves the stored messages unchanged', async () => {
    const share = groupChatShare()
    const privateCard = privateChatCard({ status: 'sent', messageId: share._id.toString() })

    await promptInputFor([privateCard, share])

    expect(share.bodyType).toBe('json')
    expect((share.body as { text: string }).text).toBe(explanationText)
    expect((privateCard.body as { text: string }).text).toBe(explanationText)
  })

  it('leaves no trace of a share a moderator hid', async () => {
    const share = groupChatShare({ hiddenByAdmin: true })
    const privateCard = privateChatCard({ status: 'sent', messageId: share._id.toString() })

    const { sharedChatHistory, privateMessages } = await promptInputFor([privateCard, share])

    expect(sharedChatHistory).not.toContain(headline)
    expect(privateMessages).toContain(`explained, because the participant asked, a passage (title: ${headline}`)
    expect(privateMessages).not.toContain('shared')
  })

  it('still notes a visible share after more than 100 Group Chat messages follow it', async () => {
    const share = groupChatShare({ createdAt: new Date(Date.now() - 30 * MINUTE) })
    const privateCard = privateChatCard({ status: 'sent', messageId: share._id.toString() })
    const laterChat = Array.from({ length: 101 }, (_, i) =>
      message({ body: `Chat message ${i}`, channels: ['chat'], createdAt: new Date(Date.now() - (20 - i / 10) * MINUTE) })
    )

    const { sharedChatHistory, privateMessages } = await promptInputFor([share, privateCard, ...laterChat])

    expect(sharedChatHistory).not.toContain(headline)
    expect(privateMessages).toContain('and the participant shared it to the shared chat')
  })

  it("shows the assistant's own Group Chat explanation as posted by the assistant", async () => {
    const post = groupChatShare({ fromAgent: true, pseudonym: 'Berkie' })

    const { sharedChatHistory } = await promptInputFor([post, message({ body: 'Great talk', channels: ['chat'] })])

    expect(sharedChatHistory).toContain(`Assistant: posted an explanation of a passage (title: ${headline}`)
    expect(sharedChatHistory).not.toContain('Missing the reliability target')
  })

  it('passes other messages through unchanged, catch-up summaries included', async () => {
    const catchUp = message({
      bodyType: 'json',
      body: { type: 'catch_up_summary', text: 'In short: the speaker covered error budgets.' },
      channels: [privateChatName],
      fromAgent: true,
      pseudonym: 'Berkie'
    })
    const chat = message({ body: 'Is anyone else lost?', channels: ['chat'] })

    const { sharedChatHistory, privateMessages } = await promptInputFor([catchUp, chat])

    expect(sharedChatHistory).toContain(`${pseudonym}: Is anyone else lost?`)
    expect(privateMessages).toContain('In short: the speaker covered error budgets.')
  })
})
