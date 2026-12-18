import { jest } from '@jest/globals'

/* A static import of agentTestHelpers.js (or setupIntTest.js) would transitively load the real
   fetchUrlSafely.js/tavilySearch.js before the mocks below register — under ESM a mock must be
   in place before the first evaluation of its target anywhere in the import graph, so every
   import here is dynamic, even the tier-1 tests that don't touch either mock. See
   openThreads.test.ts. */
const mockFetchUrlSafely = jest.fn<(url: string) => Promise<string | null>>()
jest.unstable_mockModule('../src/utils/fetchUrlSafely.js', () => ({ default: mockFetchUrlSafely }))

const mockExtractTavily = jest.fn<(url: string) => Promise<string | null>>()
// webSearch.ts also imports searchTavily from this same module — it's pulled into this test
// file's module graph transitively (via agentTestHelpers.js below), not by livePage.ts itself,
// but the mock factory has to provide every real export or that unrelated import fails to link.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockSearchTavily = jest.fn<(...args: any[]) => Promise<any[]>>().mockResolvedValue([])
jest.unstable_mockModule('../src/agents/tools/tavilySearch.js', () => ({
  extractTavily: mockExtractTavily,
  searchTavily: mockSearchTavily
}))

const {
  default: createLivePageTools,
  getLivePageContext,
  buildLivePageToolPrompt
} = await import('../../../../src/agents/tools/livePage.js')
const { default: setupIntTest } = await import('../../../utils/setupIntTest.js')
const { createUser, createPublicTopic, createConversation } = await import('../../../utils/agentTestHelpers.js')

setupIntTest()

async function createConversationWithPage(title: string, url: string, description?: string) {
  const user = await createUser(`${title} Tester`)
  const topic = await createPublicTopic()
  return createConversation(
    {
      name: `${title} Conversation`,
      resources: [{ source: 'speaker', category: 'referenced', type: 'livePage', title, url, description }]
    },
    user,
    topic
  )
}

describe('getLivePageContext', () => {
  beforeEach(() => {
    mockFetchUrlSafely.mockReset()
    mockExtractTavily.mockReset()
  })

  test('fetches a Google Docs link via its HTML export, not Tavily Extract', async () => {
    mockFetchUrlSafely.mockResolvedValue('<p>Be excellent to each other.</p>')

    await getLivePageContext('https://docs.google.com/document/d/doc-123/edit')

    expect(mockFetchUrlSafely).toHaveBeenCalledWith('https://docs.google.com/document/d/doc-123/export?format=html')
    expect(mockExtractTavily).not.toHaveBeenCalled()
  })

  test('converts the fetched Google Docs HTML to plain text', async () => {
    mockFetchUrlSafely.mockResolvedValue('<html><body><p>Be excellent to each other.</p></body></html>')

    const result = await getLivePageContext('https://docs.google.com/document/d/doc-123/edit')

    expect(result).toBe('Be excellent to each other.')
  })

  test('does not mistake a non-Google-Docs URL containing "/document/d/" for a Google Doc', async () => {
    mockExtractTavily.mockResolvedValue('Extracted content.')

    const result = await getLivePageContext('https://evil.example/document/d/doc-123/edit')

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(mockExtractTavily).toHaveBeenCalledWith('https://evil.example/document/d/doc-123/edit')
    expect(result).toBe('Extracted content.')
  })

  test('returns an empty string when the Google Docs fetch fails', async () => {
    mockFetchUrlSafely.mockResolvedValue(null)

    const result = await getLivePageContext('https://docs.google.com/document/d/doc-123/edit')

    expect(result).toBe('')
  })

  test('extracts any other URL via Tavily, not a plain fetch', async () => {
    mockExtractTavily.mockResolvedValue('Plain page content.')

    const result = await getLivePageContext('https://example.org/faq')

    expect(mockExtractTavily).toHaveBeenCalledWith('https://example.org/faq')
    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(result).toBe('Plain page content.')
  })

  test('returns an empty string when Tavily Extract returns nothing', async () => {
    mockExtractTavily.mockResolvedValue(null)

    const result = await getLivePageContext('https://example.org/faq')

    expect(result).toBe('')
  })

  test('truncates a very large extracted page rather than returning it all', async () => {
    mockExtractTavily.mockResolvedValue('word '.repeat(2000))

    const result = await getLivePageContext('https://example.org/faq')

    expect(result.length).toBeLessThan(8_100)
    expect(result.endsWith('…')).toBe(true)
  })
})

describe('createLivePageTools', () => {
  beforeEach(() => {
    mockFetchUrlSafely.mockReset()
    mockExtractTavily.mockReset()
  })

  test('returns no tool when the conversation has no livePage resource', async () => {
    const user = await createUser('No Page Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation({ name: 'No Page Conversation' }, user, topic)

    expect(await createLivePageTools(conversation._id.toString())).toHaveLength(0)
  })

  test('returns the read_live_page tool when a livePage resource is configured', async () => {
    mockFetchUrlSafely.mockResolvedValue('<p>Be excellent to each other.</p>')
    const conversation = await createConversationWithPage(
      'Code of Conduct',
      'https://docs.google.com/document/d/doc-123/edit'
    )

    const [readLivePageTool] = await createLivePageTools(conversation._id.toString())
    const result = await readLivePageTool.invoke({})

    expect(readLivePageTool.name).toBe('read_live_page')
    expect(result).toBe('Be excellent to each other.')
  })

  test('picks the matching page by title when more than one is configured', async () => {
    mockFetchUrlSafely.mockImplementation(async () => '<p>Be excellent to each other.</p>')
    mockExtractTavily.mockResolvedValue('Other content.')
    const user = await createUser('Multi Page Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation(
      {
        name: 'Multi Page Conversation',
        resources: [
          {
            source: 'speaker',
            category: 'referenced',
            type: 'livePage',
            title: 'Code of Conduct',
            url: 'https://docs.google.com/document/d/doc-123/edit'
          },
          {
            source: 'speaker',
            category: 'referenced',
            type: 'livePage',
            title: 'Speaker FAQ',
            url: 'https://example.org/faq'
          }
        ]
      },
      user,
      topic
    )

    const [readLivePageTool] = await createLivePageTools(conversation._id.toString())
    const result = await readLivePageTool.invoke({ title: 'Speaker FAQ' })

    expect(result).toBe('Other content.')
  })

  test('returns a clear message when the page has nothing to show', async () => {
    mockExtractTavily.mockResolvedValue(null)
    const conversation = await createConversationWithPage('Speaker FAQ', 'https://example.org/faq')

    const [readLivePageTool] = await createLivePageTools(conversation._id.toString())
    const result = await readLivePageTool.invoke({})

    expect(result).toBe('Could not read "Speaker FAQ".')
  })
})

describe('buildLivePageToolPrompt', () => {
  test('returns null without a conversationId', async () => {
    expect(await buildLivePageToolPrompt()).toBeNull()
  })

  test('returns null when the conversation has no livePage resource', async () => {
    const user = await createUser('No Page Prompt Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation({ name: 'No Page Prompt Conversation' }, user, topic)

    expect(await buildLivePageToolPrompt(conversation._id.toString())).toBeNull()
  })

  test('lists the configured page by title', async () => {
    const conversation = await createConversationWithPage(
      'Code of Conduct',
      'https://docs.google.com/document/d/doc-123/edit',
      'Community guidelines'
    )

    const prompt = await buildLivePageToolPrompt(conversation._id.toString())
    expect(prompt).toContain('read_live_page')
    expect(prompt).toContain('"Code of Conduct": Community guidelines')
  })
})
