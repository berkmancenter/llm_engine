import { jest } from '@jest/globals'

/* A static import of agentTestHelpers.js (or setupIntTest.js) would transitively load the real
   fetchUrlSafely.js before the mock below registers — under ESM a mock must be in place before
   the first evaluation of its target anywhere in the import graph, so every import here is
   dynamic, even the tier-1 tests that don't touch the mock. See openThreads.test.ts. */
const mockFetchUrlSafely = jest.fn<(url: string) => Promise<string | null>>()
jest.unstable_mockModule('../src/utils/fetchUrlSafely.js', () => ({ default: mockFetchUrlSafely }))

const {
  default: createLiveSpreadsheetTools,
  getSpreadsheetContext,
  buildLiveSpreadsheetToolPrompt,
  parseGoogleSheetUrl
} = await import('../../../../src/agents/tools/liveSpreadsheet.js')
const { default: setupIntTest } = await import('../../../utils/setupIntTest.js')
const { createUser, createPublicTopic, createConversation } = await import('../../../utils/agentTestHelpers.js')

setupIntTest()

async function createConversationWithSheet(title: string, url: string, description?: string) {
  const user = await createUser(`${title} Tester`)
  const topic = await createPublicTopic()
  return createConversation(
    {
      name: `${title} Conversation`,
      resources: [{ source: 'speaker', category: 'referenced', type: 'liveSheet', title, url, description }]
    },
    user,
    topic
  )
}

describe('parseGoogleSheetUrl', () => {
  test('parses the spreadsheet id and gid from an edit URL', () => {
    expect(parseGoogleSheetUrl('https://docs.google.com/spreadsheets/d/sheet-123/edit#gid=456')).toEqual({
      spreadsheetId: 'sheet-123',
      gid: '456'
    })
  })

  test('parses the spreadsheet id from a CSV export URL', () => {
    expect(parseGoogleSheetUrl('https://docs.google.com/spreadsheets/d/sheet-123/export?format=csv&gid=456')).toEqual({
      spreadsheetId: 'sheet-123',
      gid: '456'
    })
  })

  test('omits gid when the URL has none', () => {
    expect(parseGoogleSheetUrl('https://docs.google.com/spreadsheets/d/sheet-123/edit')).toEqual({
      spreadsheetId: 'sheet-123',
      gid: undefined
    })
  })

  test('returns null for a non-spreadsheet URL', () => {
    expect(parseGoogleSheetUrl('https://example.org/not-a-sheet')).toBeNull()
  })
})

describe('getSpreadsheetContext', () => {
  beforeEach(() => {
    mockFetchUrlSafely.mockReset()
  })

  test('fetches the public CSV export URL parsed from the sheet URL', async () => {
    mockFetchUrlSafely.mockResolvedValue('Event,Date\nAI Policy Panel,2026-12-20')

    await getSpreadsheetContext('https://docs.google.com/spreadsheets/d/sheet-123/edit#gid=456')

    expect(mockFetchUrlSafely).toHaveBeenCalledWith(
      'https://docs.google.com/spreadsheets/d/sheet-123/export?format=csv&gid=456',
      /text\/csv/i
    )
  })

  test('formats each row as labeled key: value pairs using the header row', async () => {
    mockFetchUrlSafely.mockResolvedValue(
      'Event,Date,Location\nAI Policy Panel,2026-12-20,Online\nOpen Mic,2026-12-22,Room 3'
    )

    const result = await getSpreadsheetContext('https://docs.google.com/spreadsheets/d/sheet-123/edit')

    expect(result).toBe(
      'Event: AI Policy Panel | Date: 2026-12-20 | Location: Online\nEvent: Open Mic | Date: 2026-12-22 | Location: Room 3'
    )
  })

  test('returns an empty string when the URL is not a spreadsheet link', async () => {
    const result = await getSpreadsheetContext('https://example.org/not-a-sheet')
    expect(result).toBe('')
    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
  })

  test('returns an empty string when the fetch fails', async () => {
    mockFetchUrlSafely.mockResolvedValue(null)

    const result = await getSpreadsheetContext('https://docs.google.com/spreadsheets/d/sheet-123/edit')

    expect(result).toBe('')
  })

  test('truncates a very large sheet by whole rows, and says how many were omitted', async () => {
    const rows = Array.from({ length: 2000 }, (_, i) => `Event ${i},2026-12-${(i % 28) + 1}`).join('\n')
    mockFetchUrlSafely.mockResolvedValue(`Event,Date\n${rows}`)

    const result = await getSpreadsheetContext('https://docs.google.com/spreadsheets/d/sheet-123/edit')

    expect(result.length).toBeLessThan(16_500)
    // Never cuts a row in half — every line in the result is a complete "Event: ... | Date: ..." row
    // except the final note.
    const lines = result.split('\n')
    const noteLine = lines.pop()!
    const omittedMatch = noteLine.match(/^…\((\d+) more rows omitted — call again with `query` to find a specific row\)$/)
    expect(omittedMatch).not.toBeNull()
    // 2000 real rows far exceeds MAX_ROWS (500) — the reported count has to reflect every row that
    // never made it into the dump, not just however many of the first 500 didn't fit under the
    // character cap. A count that only looked at the post-MAX_ROWS subset would wrongly report far
    // fewer than ~1500 omitted here.
    expect(Number(omittedMatch![1])).toBeGreaterThan(1500)
    for (const line of lines) {
      expect(line).toMatch(/^Event: Event \d+ \| Date: 2026-12-\d+$/)
    }
  })

  test('drops rows with more columns than the header rather than showing truncated data', async () => {
    mockFetchUrlSafely.mockResolvedValue(
      'Event,Date\nAI Policy Panel,2026-12-20\nBad Row,2026-12-21,extra,unescaped,comma\nOpen Mic,2026-12-22'
    )

    const result = await getSpreadsheetContext('https://docs.google.com/spreadsheets/d/sheet-123/edit')

    expect(result).not.toContain('Bad Row')
    expect(result).toBe('Event: AI Policy Panel | Date: 2026-12-20\nEvent: Open Mic | Date: 2026-12-22')
  })

  test('filters to rows matching query, case-insensitively against any cell', async () => {
    mockFetchUrlSafely.mockResolvedValue(
      'Event,Date,Location\nAI Policy Panel,2026-12-20,Online\nOpen Mic,2026-12-22,Room 3'
    )

    const result = await getSpreadsheetContext('https://docs.google.com/spreadsheets/d/sheet-123/edit', '2026-12-22')

    expect(result).toBe('Event: Open Mic | Date: 2026-12-22 | Location: Room 3')
  })

  test('returns an empty string when query matches no rows', async () => {
    mockFetchUrlSafely.mockResolvedValue('Event,Date\nAI Policy Panel,2026-12-20')

    const result = await getSpreadsheetContext('https://docs.google.com/spreadsheets/d/sheet-123/edit', 'nonexistent')

    expect(result).toBe('')
  })
})

describe('createLiveSpreadsheetTools', () => {
  beforeEach(() => {
    mockFetchUrlSafely.mockReset()
  })

  test('returns no tool when the conversation has no liveSheet resource', async () => {
    const user = await createUser('No Sheet Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation({ name: 'No Sheet Conversation' }, user, topic)

    expect(await createLiveSpreadsheetTools(conversation._id.toString())).toHaveLength(0)
  })

  test('returns the read_spreadsheet tool when a liveSheet resource is configured', async () => {
    mockFetchUrlSafely.mockResolvedValue('Event,Date\nAI Policy Panel,2026-12-20')
    const conversation = await createConversationWithSheet(
      'Event Schedule',
      'https://docs.google.com/spreadsheets/d/sheet-123/edit'
    )

    const [readSpreadsheetTool] = await createLiveSpreadsheetTools(conversation._id.toString())
    const result = await readSpreadsheetTool.invoke({})

    expect(readSpreadsheetTool.name).toBe('read_spreadsheet')
    expect(result).toBe('Event: AI Policy Panel | Date: 2026-12-20')
  })

  test('picks the matching sheet by title when more than one is configured', async () => {
    mockFetchUrlSafely.mockImplementation(async (url: string) =>
      url.includes('sheet-other') ? 'Name\nOther' : 'Event,Date\nAI Policy Panel,2026-12-20'
    )
    const user = await createUser('Multi Sheet Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation(
      {
        name: 'Multi Sheet Conversation',
        resources: [
          {
            source: 'speaker',
            category: 'referenced',
            type: 'liveSheet',
            title: 'Event Schedule',
            url: 'https://docs.google.com/spreadsheets/d/sheet-123/edit'
          },
          {
            source: 'speaker',
            category: 'referenced',
            type: 'liveSheet',
            title: 'Speaker Roster',
            url: 'https://docs.google.com/spreadsheets/d/sheet-other/edit'
          }
        ]
      },
      user,
      topic
    )

    const [readSpreadsheetTool] = await createLiveSpreadsheetTools(conversation._id.toString())
    const result = await readSpreadsheetTool.invoke({ title: 'Speaker Roster' })

    expect(result).toBe('Name: Other')
  })

  test('returns a clear message when the sheet has nothing to show', async () => {
    mockFetchUrlSafely.mockResolvedValue(null)
    const conversation = await createConversationWithSheet(
      'Event Schedule',
      'https://docs.google.com/spreadsheets/d/sheet-123/edit'
    )

    const [readSpreadsheetTool] = await createLiveSpreadsheetTools(conversation._id.toString())
    const result = await readSpreadsheetTool.invoke({})

    expect(result).toBe('No data found in "Event Schedule".')
  })

  test('passes query through to filter rows', async () => {
    mockFetchUrlSafely.mockResolvedValue('Event,Date\nAI Policy Panel,2026-12-20\nOpen Mic,2026-12-22')
    const conversation = await createConversationWithSheet(
      'Event Schedule',
      'https://docs.google.com/spreadsheets/d/sheet-123/edit'
    )

    const [readSpreadsheetTool] = await createLiveSpreadsheetTools(conversation._id.toString())
    const result = await readSpreadsheetTool.invoke({ query: '2026-12-22' })

    expect(result).toBe('Event: Open Mic | Date: 2026-12-22')
  })

  test('returns a clear message when query matches nothing', async () => {
    mockFetchUrlSafely.mockResolvedValue('Event,Date\nAI Policy Panel,2026-12-20')
    const conversation = await createConversationWithSheet(
      'Event Schedule',
      'https://docs.google.com/spreadsheets/d/sheet-123/edit'
    )

    const [readSpreadsheetTool] = await createLiveSpreadsheetTools(conversation._id.toString())
    const result = await readSpreadsheetTool.invoke({ query: '2099-01-01' })

    expect(result).toBe('No rows in "Event Schedule" match "2099-01-01".')
  })
})

describe('buildLiveSpreadsheetToolPrompt', () => {
  test('returns null without a conversationId', async () => {
    expect(await buildLiveSpreadsheetToolPrompt()).toBeNull()
  })

  test('returns null when the conversation has no liveSheet resource', async () => {
    const user = await createUser('No Sheet Prompt Tester')
    const topic = await createPublicTopic()
    const conversation = await createConversation({ name: 'No Sheet Prompt Conversation' }, user, topic)

    expect(await buildLiveSpreadsheetToolPrompt(conversation._id.toString())).toBeNull()
  })

  test('lists the configured sheet by title', async () => {
    const conversation = await createConversationWithSheet(
      'Event Schedule',
      'https://docs.google.com/spreadsheets/d/sheet-123/edit',
      'Upcoming events'
    )

    const prompt = await buildLiveSpreadsheetToolPrompt(conversation._id.toString())
    expect(prompt).toContain('read_spreadsheet')
    expect(prompt).toContain('"Event Schedule": Upcoming events')
  })
})
