import {
  searchWeb,
  registerWebSearchProvider,
  webSearchTool,
  buildWebSearchPrompt
} from '../../../src/agents/tools/webSearch.js'
import type { WebSearchResult, WebSearchParams } from '../../../src/agents/tools/webSearch.js'
import setupIntTest from '../../utils/setupIntTest.js'
import { createUser, createPublicTopic, createConversation } from '../../utils/agentTestHelpers.js'

setupIntTest()

describe('Web Search Abstraction', () => {
  test('searchWeb delegates to the configured provider', async () => {
    const mockResults: WebSearchResult[] = [{ title: 'Test', url: 'https://example.com', content: 'snippet', score: 0.9 }]
    const mockProvider = jest.fn<Promise<WebSearchResult[]>, [WebSearchParams]>().mockResolvedValue(mockResults)

    registerWebSearchProvider('test_provider', () => mockProvider)

    // Temporarily override the config to use our test provider
    const config = (await import('../../../src/config/config.js')).default
    const original = config.webSearchProvider
    config.webSearchProvider = 'test_provider'

    try {
      const results = await searchWeb({ query: 'hello world', maxResults: 3 })
      expect(results).toEqual(mockResults)
      expect(mockProvider).toHaveBeenCalledWith({
        query: 'hello world',
        maxResults: 3
      })
    } finally {
      config.webSearchProvider = original
    }
  })

  test('searchWeb returns empty array for unknown provider', async () => {
    const config = (await import('../../../src/config/config.js')).default
    const original = config.webSearchProvider
    config.webSearchProvider = 'nonexistent_provider'

    try {
      const results = await searchWeb({ query: 'test' })
      expect(results).toEqual([])
    } finally {
      config.webSearchProvider = original
    }
  })

  test('tavily provider is registered by default', async () => {
    const config = (await import('../../../src/config/config.js')).default
    expect(config.webSearchProvider).toBe('tavily')
  })

  describe('web_search tool formatting', () => {
    test('includes full page content inline when a result has rawContent', async () => {
      const mockResults: WebSearchResult[] = [
        {
          title: 'Event Page',
          url: 'https://example.org/events',
          content: 'An upcoming event',
          rawContent: 'Full page text here.',
          score: 0.8
        }
      ]
      const mockProvider = jest.fn<Promise<WebSearchResult[]>, [WebSearchParams]>().mockResolvedValue(mockResults)
      registerWebSearchProvider('test_provider_raw', () => mockProvider)

      const config = (await import('../../../src/config/config.js')).default
      const original = config.webSearchProvider
      config.webSearchProvider = 'test_provider_raw'

      try {
        const result = await webSearchTool.invoke({ query: 'test', includeRawContent: true })
        expect(mockProvider).toHaveBeenCalledWith(expect.objectContaining({ includeRawContent: true }))
        expect(result).toContain('An upcoming event')
        expect(result).toContain('Full page content: Full page text here.')
      } finally {
        config.webSearchProvider = original
      }
    })

    test('omits the full page content line when a result has no rawContent', async () => {
      const mockResults: WebSearchResult[] = [
        { title: 'Page', url: 'https://example.org', content: 'A snippet', score: 0.8 }
      ]
      const mockProvider = jest.fn<Promise<WebSearchResult[]>, [WebSearchParams]>().mockResolvedValue(mockResults)
      registerWebSearchProvider('test_provider_no_raw', () => mockProvider)

      const config = (await import('../../../src/config/config.js')).default
      const original = config.webSearchProvider
      config.webSearchProvider = 'test_provider_no_raw'

      try {
        const result = await webSearchTool.invoke({ query: 'test' })
        expect(result).not.toContain('Full page content:')
      } finally {
        config.webSearchProvider = original
      }
    })
  })
})

describe('buildWebSearchPrompt', () => {
  test('omits domain guidance without activeConversationId context', async () => {
    const prompt = await buildWebSearchPrompt()
    expect(prompt).not.toContain('designated site(s)')
  })

  test('omits domain guidance when the conversation has no searchDomain resources', async () => {
    const user = await createUser('No Domain Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation({ name: 'No Domain Conversation' }, user, topic)

    const prompt = await buildWebSearchPrompt({ activeConversationId: conversation._id.toString() })
    expect(prompt).not.toContain('designated site(s)')
  })

  test('lists the configured domains and how to use them', async () => {
    const user = await createUser('Domain Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation(
      {
        name: 'Domain Conversation',
        resources: [
          { source: 'speaker', category: 'referenced', type: 'searchDomain', title: 'Our site', url: 'example.org' },
          {
            source: 'speaker',
            category: 'referenced',
            type: 'searchDomain',
            title: 'Partner site',
            url: 'https://partner.example.org/events'
          }
        ]
      },
      user,
      topic
    )

    const prompt = await buildWebSearchPrompt({ activeConversationId: conversation._id.toString() })
    expect(prompt).toContain('example.org, partner.example.org')
    expect(prompt).toContain('includeDomains')
  })

  test("includes each domain resource's description as context for when to use it", async () => {
    const user = await createUser('Domain Description Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation(
      {
        name: 'Domain Description Conversation',
        resources: [
          {
            source: 'speaker',
            category: 'referenced',
            type: 'searchDomain',
            title: 'Event agency',
            url: 'aipolicy.example.gov',
            description: "this event's official source for policy updates"
          }
        ]
      },
      user,
      topic
    )

    const prompt = await buildWebSearchPrompt({ activeConversationId: conversation._id.toString() })
    expect(prompt).toContain("aipolicy.example.gov (this event's official source for policy updates)")
  })
})
