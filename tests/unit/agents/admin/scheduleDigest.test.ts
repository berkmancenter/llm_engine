import { jest } from '@jest/globals'

/* Every import below is dynamic, after the mocks are registered — a static import would
   transitively pre-load the real orgSchedule/llmChain/liveSpreadsheet modules first and
   silently defeat all three mocks (see tests/CLAUDE.md's ESM mocking section). */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetChatPromptResponse = jest.fn<(...args: any[]) => Promise<any>>()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetSpreadsheetContext = jest.fn<(...args: any[]) => Promise<any>>()
const mockWeekWindow = jest.fn()
const mockEasternWeekday = jest.fn()
const mockEasternHour = jest.fn()

jest.unstable_mockModule('../src/agents/helpers/llmChain.js', () => ({
  getSinglePromptResponse: jest.fn(),
  getRAGAugmentedResponse: jest.fn(),
  getChatPromptResponse: mockGetChatPromptResponse,
  shouldUseStructuredOutput: jest.fn(),
  pingLLM: jest.fn(),
  getStructuredResponseChain: jest.fn(),
  getAgentStructuredResponse: jest.fn(),
  extractToolCallTraceFromAgentResult: jest.fn(),
  extractCompleteSentences: jest.fn(),
  streamAgentAndReportChunks: jest.fn()
}))

jest.unstable_mockModule('../src/agents/tools/liveSpreadsheet.js', () => ({
  default: jest.fn(),
  parseGoogleSheetUrl: jest.fn(),
  getSpreadsheetContext: mockGetSpreadsheetContext,
  buildLiveSpreadsheetToolPrompt: jest.fn()
}))

jest.unstable_mockModule('../src/agents/admin/orgSchedule.js', () => ({
  weekWindow: mockWeekWindow,
  easternWeekday: mockEasternWeekday,
  easternHour: mockEasternHour,
  MS_PER_DAY: 24 * 60 * 60 * 1000
}))

const admin = (await import('../../../../src/agents/admin/agent.js')).default
const { Message, Conversation } = await import('../../../../src/models/index.js')
const { default: setupIntTest } = await import('../../../utils/setupIntTest.js')

setupIntTest()

const adminChannel = { name: 'chat' }
const fakeLLM = {}
const adminConversationId = '507f1f77bcf86cd799439011'
const scheduleSheetUrl = 'https://docs.google.com/spreadsheets/d/abc123/edit'

function buildContext(agentConfig: Record<string, unknown> = { scheduleSheetUrl }) {
  return {
    conversation: { _id: adminConversationId, channels: [adminChannel] },
    agentConfig,
    getLLM: async () => fakeLLM
  }
}

const REVIEW_WINDOW = { startIso: '2026-12-21', endIso: '2026-12-27', label: '2026-12-21 – 2026-12-27' }
const SNAPSHOT_WINDOW = { startIso: '2026-12-14', endIso: '2026-12-20', label: '2026-12-14 – 2026-12-20' }

describe('admin respond() — weekly schedule digest', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    mockGetChatPromptResponse.mockReset()
    mockGetSpreadsheetContext.mockReset()
    mockWeekWindow.mockReset()
    mockEasternWeekday.mockReset()
    mockEasternHour.mockReset()
  })

  it('runs the schedule review on Friday at 15:00 Eastern', async () => {
    mockEasternWeekday.mockReturnValue(5)
    mockEasternHour.mockReturnValue(15)
    mockWeekWindow.mockReturnValue(REVIEW_WINDOW)
    mockGetSpreadsheetContext.mockResolvedValue('')

    const responses = await admin.respond.call(buildContext())

    expect(responses).toEqual([])
    expect(mockGetSpreadsheetContext).toHaveBeenCalledWith(scheduleSheetUrl)
  })

  it('runs the schedule snapshot on Monday at 9:00 Eastern', async () => {
    mockEasternWeekday.mockReturnValue(1)
    mockEasternHour.mockReturnValue(9)
    mockWeekWindow.mockReturnValue(SNAPSHOT_WINDOW)
    mockGetSpreadsheetContext.mockResolvedValue('')

    const responses = await admin.respond.call(buildContext())

    expect(responses).toEqual([])
    expect(mockGetSpreadsheetContext).toHaveBeenCalledWith(scheduleSheetUrl)
  })

  // A delayed run landing on Monday's own later 15:00 tick acts as a harmless retry
  // opportunity for the snapshot (>= rather === on the hour check — see respond()'s own
  // comment), rather than silently missing the week the way an exact-match would.
  it('also runs the schedule snapshot on Monday at 15:00 Eastern (delayed-run tolerance)', async () => {
    mockEasternWeekday.mockReturnValue(1)
    mockEasternHour.mockReturnValue(15)
    mockWeekWindow.mockReturnValue(SNAPSHOT_WINDOW)
    mockGetSpreadsheetContext.mockResolvedValue('')

    const responses = await admin.respond.call(buildContext())

    expect(responses).toEqual([])
    expect(mockGetSpreadsheetContext).toHaveBeenCalledWith(scheduleSheetUrl)
  })

  it.each([
    [5, 9],
    [5, 14],
    [3, 12]
  ])('no-ops on any other day/hour combination (day %i, hour %i)', async (weekday, hour) => {
    mockEasternWeekday.mockReturnValue(weekday)
    mockEasternHour.mockReturnValue(hour)

    const responses = await admin.respond.call(buildContext())

    expect(responses).toEqual([])
    expect(mockGetSpreadsheetContext).not.toHaveBeenCalled()
  })

  describe('schedule review (Friday)', () => {
    beforeEach(() => {
      mockEasternWeekday.mockReturnValue(5)
      mockEasternHour.mockReturnValue(15)
      mockWeekWindow.mockReturnValue(REVIEW_WINDOW)
    })

    it('reports nothing when no schedule spreadsheet is configured', async () => {
      const responses = await admin.respond.call(buildContext({}))

      expect(responses).toEqual([])
      expect(mockGetSpreadsheetContext).not.toHaveBeenCalled()
      expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
    })

    it('reports nothing when the configured sheet cannot be fetched', async () => {
      mockGetSpreadsheetContext.mockResolvedValue('')

      const responses = await admin.respond.call(buildContext())

      expect(responses).toEqual([])
      expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
    })

    it('skips when a review was already posted recently (debounce)', async () => {
      mockGetSpreadsheetContext.mockResolvedValue('some rows')
      jest.spyOn(Message, 'findOne').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn<() => Promise<unknown>>().mockResolvedValue({ _id: 'existing' }) })
      } as never)

      const responses = await admin.respond.call(buildContext())

      expect(responses).toEqual([])
      expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
    })

    it('posts a formatted digest built from the structured LLM result', async () => {
      mockGetSpreadsheetContext.mockResolvedValue('row 1')
      jest.spyOn(Message, 'findOne').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn<() => Promise<unknown>>().mockResolvedValue(null) })
      } as never)
      mockGetChatPromptResponse.mockResolvedValue({
        events: [
          {
            eventName: 'Panel on AI Policy',
            date: '2026-12-22',
            suitableForPlatform: true,
            reason: 'Public panel discussion.'
          },
          { eventName: 'Budget deadline', date: '2026-12-23', suitableForPlatform: false, reason: 'Not a live gathering.' }
        ]
      })

      const responses = await admin.respond.call(buildContext())

      expect(responses).toHaveLength(1)
      expect(responses[0].responseKind).toBe('weeklyScheduleReview')
      expect(responses[0].channels).toEqual([adminChannel])
      // US MM/DD in the posted header, not the ISO form used internally for the LLM prompt.
      expect(responses[0].message).toContain('12/21 – 12/27')
      expect(responses[0].message).not.toContain(REVIEW_WINDOW.label)
      expect(responses[0].message).toContain('Panel on AI Policy')
      expect(responses[0].message).toContain(':white_check_mark:')
      expect(responses[0].message).toContain('Budget deadline')
      expect(responses[0].message).toContain(':heavy_minus_sign:')
      expect(responses[0].message).not.toContain('Public panel discussion.')
      expect(responses[0].message).not.toContain('Not a live gathering.')
      expect(mockGetChatPromptResponse).toHaveBeenCalledWith(
        fakeLLM,
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ label: REVIEW_WINDOW.label, schedule: 'row 1' }),
        undefined,
        expect.anything()
      )
    })
  })

  describe('schedule snapshot (Monday)', () => {
    beforeEach(() => {
      mockEasternWeekday.mockReturnValue(1)
      mockEasternHour.mockReturnValue(9)
      mockWeekWindow.mockReturnValue(SNAPSHOT_WINDOW)
    })

    it('reports nothing when no schedule spreadsheet is configured', async () => {
      const responses = await admin.respond.call(buildContext({}))

      expect(responses).toEqual([])
      expect(mockGetSpreadsheetContext).not.toHaveBeenCalled()
      expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
    })

    it('skips when a snapshot was already posted recently (debounce)', async () => {
      mockGetSpreadsheetContext.mockResolvedValue('some rows')
      jest.spyOn(Message, 'findOne').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn<() => Promise<unknown>>().mockResolvedValue({ _id: 'existing' }) })
      } as never)

      const responses = await admin.respond.call(buildContext())

      expect(responses).toEqual([])
      expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
    })

    it('marks events hosted, draft, or not yet hosted, cross-referencing platform conversations', async () => {
      mockGetSpreadsheetContext.mockResolvedValue('some rows')
      jest.spyOn(Message, 'findOne').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn<() => Promise<unknown>>().mockResolvedValue(null) })
      } as never)
      jest.spyOn(Conversation, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            lean: jest
              .fn<() => Promise<unknown>>()
              .mockResolvedValue([{ name: 'The Future of Work', scheduledTime: new Date('2026-12-16'), draft: false }])
          })
        })
      } as never)
      mockGetChatPromptResponse.mockResolvedValue({
        events: [
          {
            eventName: 'Future of Work Talk',
            date: '2026-12-16',
            hostedHere: true,
            matchedConversationName: 'The Future of Work',
            isDraft: false
          },
          {
            eventName: 'New Member Orientation',
            date: '2026-12-17',
            hostedHere: true,
            matchedConversationName: 'Orientation',
            isDraft: true
          },
          { eventName: 'External Conference', date: '2026-12-18', hostedHere: false }
        ]
      })

      const responses = await admin.respond.call(buildContext())

      expect(responses).toHaveLength(1)
      expect(responses[0].responseKind).toBe('weeklyScheduleSnapshot')
      // US MM/DD in the posted header, not the ISO form used internally for the LLM prompt.
      expect(responses[0].message).toContain('12/14 – 12/20')
      expect(responses[0].message).not.toContain(SNAPSHOT_WINDOW.label)
      expect(responses[0].message).toContain('Future of Work Talk')
      expect(responses[0].message).toContain('hosted as "The Future of Work"')
      expect(responses[0].message).toContain(':memo:')
      expect(responses[0].message).toContain('External Conference')
      expect(responses[0].message).toContain(':heavy_minus_sign:')
      // The matched candidate's own links/resource reminder (buildEventSummaryLines), appended
      // under its bullet — the new behavior this test now also covers.
      expect(responses[0].message).toContain('Missing before this can run')
      expect(responses[0].message).toContain('organizer:')
    })
  })
})
