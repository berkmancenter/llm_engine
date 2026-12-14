import { jest } from '@jest/globals'
import setupIntTest from '../../utils/setupIntTest.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetAgentStructuredResponse = jest.fn<(...args: any[]) => Promise<any>>()

jest.unstable_mockModule('../src/agents/helpers/llmChain.js', () => ({
  getAgentStructuredResponse: mockGetAgentStructuredResponse,
  getChatPromptResponse: jest.fn(),
  extractCompleteSentences: jest.fn()
}))

const { default: communityAssistant } = await import('../../../src/agents/communityAssistant/communityAssistant.js')
const { default: websocketGateway } = await import('../../../src/websockets/websocketGateway.js')

setupIntTest()

const BOT_NAME = 'Berkie'
const chatChannel = { name: 'chat' }

function buildContext() {
  return {
    _id: 'agent-1',
    agentConfig: { botName: BOT_NAME, tools: [], topicIds: [] as string[], notifications: [] as string[] },
    conversation: { _id: 'conv-1', channels: [chatChannel], messages: [], behaviorPolicy: undefined },
    getLLM: async () => ({ fakeLlm: true })
  }
}

function voiceMsg(body: string) {
  return { _id: 'm-1', body, bodyType: 'text', channels: ['transcript'], pseudonym: 'Casey' }
}

describe('communityAssistant voice output — </voice> paraphrase split', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('requests a hard break at </voice> and streams only the paraphrase, never the full answer', async () => {
    const chunkSpy = jest.spyOn(websocketGateway, 'broadcastMessageChunk').mockResolvedValue()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockGetAgentStructuredResponse.mockImplementation(async (...args: any[]) => {
      const options = args[7]
      options.onChunk('<voice>Lunch is at noon.</voice>')
      options.onChunk('Full agenda: lunch at noon, then breakouts at one.')
      return '<voice>Lunch is at noon.</voice>Full agenda: lunch at noon, then breakouts at one.'
    })
    const context = buildContext()

    const responses = await communityAssistant.respond.call(
      context,
      { messages: [] },
      voiceMsg(`hey ${BOT_NAME} what time is lunch`)
    )

    // getAgentStructuredResponse's options arg (8th positional param)
    const options = mockGetAgentStructuredResponse.mock.calls[0][7]
    expect(options.hardBreakMarker).toBe('</voice>')

    const streamedTexts = chunkSpy.mock.calls.map((call) => call[2].text).filter(Boolean)
    expect(streamedTexts).toEqual(['Lunch is at noon.'])

    // The split, not the raw marker-laden text, is what gets posted to chat.
    expect(responses[0].message).toBe('Full agenda: lunch at noon, then breakouts at one.')
    expect(responses[0].message).not.toContain('<voice>')
    expect(responses[0].voiceText).toBe('Lunch is at noon.')
  })

  it('falls back to the full text, with no literal <voice> tag, when the model never closes the marker', async () => {
    jest.spyOn(websocketGateway, 'broadcastMessageChunk').mockResolvedValue()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockGetAgentStructuredResponse.mockImplementation(async (...args: any[]) => {
      const options = args[7]
      options.onChunk('<voice>Started a paraphrase but never closed it.')
      return '<voice>Started a paraphrase but never closed it.'
    })
    const context = buildContext()

    const responses = await communityAssistant.respond.call(
      context,
      { messages: [] },
      voiceMsg(`hey ${BOT_NAME} what time is lunch`)
    )

    expect(responses[0].message).toBe('Started a paraphrase but never closed it.')
    expect(responses[0].message).not.toContain('<voice>')
    expect(responses[0].voiceText).toBeNull()
  })

  it('does not inject hardBreakMarker or filter chunks for a non-voice message', async () => {
    const chunkSpy = jest.spyOn(websocketGateway, 'broadcastMessageChunk').mockResolvedValue()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockGetAgentStructuredResponse.mockImplementation(async (...args: any[]) => {
      const options = args[7]
      options?.onChunk?.('A normal chat answer.')
      return 'A normal chat answer.'
    })
    const context = { ...buildContext(), agentConfig: { ...buildContext().agentConfig, streaming: true } }

    const responses = await communityAssistant.respond.call(
      context,
      { messages: [] },
      { _id: 'm-2', body: `${BOT_NAME} tell me something`, bodyType: 'text', channels: ['chat'] }
    )

    const options = mockGetAgentStructuredResponse.mock.calls[0][7]
    expect(options.hardBreakMarker).toBeUndefined()

    const streamedTexts = chunkSpy.mock.calls.map((call) => call[2].text).filter(Boolean)
    expect(streamedTexts).toEqual(['A normal chat answer.'])
    expect(responses[0].message).toBe('A normal chat answer.')
    expect(responses[0].voiceText).toBeNull()
  })
})
