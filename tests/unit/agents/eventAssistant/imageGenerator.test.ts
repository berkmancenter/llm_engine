import { jest } from '@jest/globals'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGenerateContent = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule('../src/agents/helpers/getModelChat.js', () => ({
  getGoogleImageModel: () => ({ generateContent: mockGenerateContent }),
  imageGenerationLLMModel: 'test-image-model'
}))

const { generateVisualResponse, default: generateImageResponse } = await import(
  '../../../../src/agents/eventAssistant/imageGenerator.js'
)

const imagePart = { inlineData: { data: 'ZHJhd24=', mimeType: 'image/png' } }

function respondWith(parts: object[]) {
  mockGenerateContent.mockResolvedValue({ response: { candidates: [{ content: { parts } }] } })
}

const promptSent = () => mockGenerateContent.mock.calls[0][0].contents[0].parts[0].text as string

beforeEach(() => {
  mockGenerateContent.mockReset()
})

describe('generateVisualResponse', () => {
  it('asks for alt text of the finished image, using only the numbers given, and returns it', async () => {
    respondWith([imagePart, { text: ' Four bars, each shorter than the last. ' }])

    const result = await generateVisualResponse('A bar chart of outages by year.', 'Outages fell.', undefined, {
      writeAltText: true
    })

    expect(promptSent()).toMatch(/alt text/i)
    expect(promptSent()).toMatch(/only use numbers/i)
    expect(result).toEqual({
      success: true,
      imageData: 'ZHJhd24=',
      mimeType: 'image/png',
      altText: 'Four bars, each shorter than the last.'
    })
  })

  it('returns no alt text when the model wrote none', async () => {
    respondWith([imagePart])

    const result = await generateVisualResponse('A bar chart.', undefined, undefined, { writeAltText: true })

    expect(result).toEqual({ success: true, imageData: 'ZHJhd24=', mimeType: 'image/png' })
  })

  it('leaves the prompt and the result as they were when not asked for alt text', async () => {
    respondWith([{ text: 'Here is your diagram.' }, imagePart])

    const result = await generateVisualResponse('The water cycle.')

    expect(promptSent()).not.toMatch(/alt text/i)
    expect(result).toEqual({ success: true, imageData: 'ZHJhd24=', mimeType: 'image/png' })
  })
})

describe('generateImageResponse', () => {
  it('gives a /visual image a plain-text stand-in, so chat history and reports have text for it', async () => {
    respondWith([imagePart])

    const response = await generateImageResponse(
      {
        body: { sourceMessage: 'question-1', answer: 'Water evaporates, condenses and falls.', responseChannels: ['chat'] }
      },
      { channels: [{ name: 'chat' }] }
    )

    expect(response!.message).toMatchObject({ sourceMessage: 'question-1', text: 'Visual for the answer above.' })
  })
})
