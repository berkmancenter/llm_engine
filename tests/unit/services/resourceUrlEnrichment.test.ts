/* eslint-disable security/detect-non-literal-fs-filename */
import { jest } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { PDFLoader } from '@langchain/community/document_loaders/fs/pdf'

const ragDocumentsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-engine-rag-test-'))
process.env.RAG_DOCUMENTS_PATH = ragDocumentsPath

// jest.unstable_mockModule's relative path resolves as if this file were directly under
// tests/, regardless of its actual nesting depth — an established quirk elsewhere in this
// codebase (see e.g. moderatorNotifier.onConversationEvent.test.ts). Dynamic `import()` below
// uses normal, real relative paths.
const mockFetchUrlSafely = jest.fn<(url: string) => Promise<string | null>>()
jest.unstable_mockModule('../src/utils/fetchUrlSafely.js', () => ({
  default: mockFetchUrlSafely
}))

const mockGetChatPromptResponse = jest.fn<(...args: unknown[]) => Promise<unknown>>()
jest.unstable_mockModule('../src/agents/helpers/llmChain.js', () => ({
  getChatPromptResponse: mockGetChatPromptResponse
}))

const mockGetModelChat = jest.fn<(...args: unknown[]) => Promise<unknown>>()
jest.unstable_mockModule('../src/agents/helpers/getModelChat.js', () => ({
  getModelChat: mockGetModelChat,
  coreLLMPlatform: 'mock-platform',
  coreLLMModel: 'mock-model'
}))

const { enrichUrlResource, backfillPdfMetadata } = await import('../../../src/services/resource.service.js')
const resourceService = (await import('../../../src/services/resource.service.js')).default
const { BACKGROUND_DOCS_BASE } = await import('../../../src/agents/helpers/backgroundCollection.js')
const { default: Conversation } = await import('../../../src/models/conversation.model.js')

const STATIC_PAGE_HTML = `<html><body><p>${'A long, substantive article about distributed consensus algorithms and their real-world '.repeat(
  10
)}tradeoffs in production database systems, with enough text to clear the minimum-content guard.</p></body></html>`

const CONVERSATION_ID = 'conv-enrich-test'

function baseResource(overrides = {}) {
  return {
    source: 'speaker' as const,
    category: 'referenced' as const,
    title: '',
    participantVisible: true,
    url: 'https://example.com/article',
    ...overrides
  }
}

describe('enrichUrlResource', () => {
  afterEach(() => {
    jest.clearAllMocks()
    fs.rmSync(path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID), { recursive: true, force: true })
  })

  afterAll(() => {
    fs.rmSync(ragDocumentsPath, { recursive: true, force: true })
  })

  it('falls back to a derived title and writes no cache file when the fetch fails', async () => {
    mockFetchUrlSafely.mockResolvedValue(null)

    const result = await enrichUrlResource(CONVERSATION_ID, baseResource())

    expect(result.title).toBe('example.com/article')
    expect(result.fileName).toBeUndefined()
    expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
  })

  it('falls back the same way when the extracted text is below the minimum-content threshold', async () => {
    mockFetchUrlSafely.mockResolvedValue('<html><body><p>Too short</p></body></html>')

    const result = await enrichUrlResource(CONVERSATION_ID, baseResource())

    expect(result.title).toBe('example.com/article')
    expect(result.fileName).toBeUndefined()
    expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
  })

  it('writes a cache file and fills metadata fields on success', async () => {
    mockFetchUrlSafely.mockResolvedValue(STATIC_PAGE_HTML)
    mockGetChatPromptResponse.mockResolvedValue({
      title: 'Consensus at Scale',
      authors: ['Jane Smith'],
      year: '2024',
      description: 'A study of consensus algorithms.',
      summary: 'Covers Raft and Paxos tradeoffs.'
    })

    const result = await enrichUrlResource(CONVERSATION_ID, baseResource())

    expect(result.title).toBe('Consensus at Scale')
    expect(result.authors).toEqual(['Jane Smith'])
    expect(result.year).toBe('2024')
    expect(result.description).toBe('A study of consensus algorithms.')
    expect(result.summary).toBe('Covers Raft and Paxos tradeoffs.')
    expect(result.fileName).toBe(`${result._id!.toString()}.url.txt`)

    const cachedPath = path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID, result.fileName!)
    expect(fs.existsSync(cachedPath)).toBe(true)
    expect(fs.readFileSync(cachedPath, 'utf-8')).toContain('distributed consensus algorithms')
  })

  it('never overwrites fields the client already supplied', async () => {
    mockFetchUrlSafely.mockResolvedValue(STATIC_PAGE_HTML)
    mockGetChatPromptResponse.mockResolvedValue({
      title: 'LLM Title',
      authors: ['LLM Author'],
      year: '1999',
      description: 'LLM description',
      summary: 'LLM summary'
    })

    const result = await enrichUrlResource(
      CONVERSATION_ID,
      baseResource({ title: 'Client Title', authors: ['Client Author'], year: '2020' })
    )

    expect(result.title).toBe('Client Title')
    expect(result.authors).toEqual(['Client Author'])
    expect(result.year).toBe('2020')
    // description/summary were left blank by the client, so these do get filled.
    expect(result.description).toBe('LLM description')
    expect(result.summary).toBe('LLM summary')
  })

  it('still succeeds (falls back) when the LLM call throws', async () => {
    mockFetchUrlSafely.mockResolvedValue(STATIC_PAGE_HTML)
    mockGetChatPromptResponse.mockRejectedValue(new Error('LLM unavailable'))

    const result = await enrichUrlResource(CONVERSATION_ID, baseResource())

    // The cache file is still written (RAG embedding doesn't depend on the LLM call)...
    expect(result.fileName).toBe(`${result._id!.toString()}.url.txt`)
    // ...but metadata fields fall back since the LLM never returned anything.
    expect(result.title).toBe('example.com/article')
  })

  it('preserves a caller-supplied _id so the cache file name is stable', async () => {
    mockFetchUrlSafely.mockResolvedValue(STATIC_PAGE_HTML)
    mockGetChatPromptResponse.mockResolvedValue({ title: 'Some Title' })

    const { Types } = (await import('mongoose')).default
    const existingId = new Types.ObjectId()

    const result = await enrichUrlResource(CONVERSATION_ID, baseResource({ _id: existingId }))

    expect(result._id!.toString()).toBe(existingId.toString())
    expect(result.fileName).toBe(`${existingId.toString()}.url.txt`)
  })
})

describe('resourceService.enrichResourceIfUrlChanged (via updateResources gating)', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('does not enrich a resource with no url', async () => {
    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [],
      [{ source: 'speaker', category: 'referenced', title: 'No URL here', participantVisible: true }]
    )

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(reconciled[0].title).toBe('No URL here')
  })

  it('enriches a brand-new resource with a url', async () => {
    mockFetchUrlSafely.mockResolvedValue(STATIC_PAGE_HTML)
    mockGetChatPromptResponse.mockResolvedValue({ title: 'Fetched Title' })

    const reconciled = await resourceService.updateResources(CONVERSATION_ID, [], [baseResource()])

    expect(mockFetchUrlSafely).toHaveBeenCalledWith('https://example.com/article')
    expect(reconciled[0].title).toBe('Fetched Title')

    fs.rmSync(path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID), { recursive: true, force: true })
  })

  it('does not re-enrich when the url is unchanged from the existing resource', async () => {
    const existingId = new (await import('mongoose')).default.Types.ObjectId()
    const existing = baseResource({ _id: existingId, title: 'Already Enriched', fileName: `${existingId}.url.txt` })

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [existing],
      [{ ...baseResource({ title: 'Already Enriched' }), id: existingId.toString() }]
    )

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    // fileName is private/never client-resent, so it must be carried over from the existing resource.
    expect(reconciled[0].fileName).toBe(`${existingId}.url.txt`)
  })

  it('re-enriches when the url changed from the existing resource', async () => {
    mockFetchUrlSafely.mockResolvedValue(STATIC_PAGE_HTML)
    mockGetChatPromptResponse.mockResolvedValue({ title: 'New Fetched Title' })
    const existingId = new (await import('mongoose')).default.Types.ObjectId()
    const existing = baseResource({ _id: existingId, title: 'Old Title', url: 'https://example.com/old' })

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [existing],
      [{ ...baseResource({ title: '', url: 'https://example.com/new' }), id: existingId.toString() }]
    )

    expect(mockFetchUrlSafely).toHaveBeenCalledWith('https://example.com/new')
    expect(reconciled[0].title).toBe('New Fetched Title')

    fs.rmSync(path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID), { recursive: true, force: true })
  })

  it('never overwrites a resource that already has an uploaded PDF, even if the url field changes', async () => {
    const existingId = new (await import('mongoose')).default.Types.ObjectId()
    const existing = baseResource({ _id: existingId, title: 'Has PDF', fileName: `${existingId}.pdf` })

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [existing],
      [{ ...baseResource({ title: 'Has PDF', url: 'https://example.com/different' }), id: existingId.toString() }]
    )

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(reconciled[0].fileName).toBe(`${existingId}.pdf`)
  })

  it('detaches stale cached content — and deletes the cache file — when the url is cleared', async () => {
    const existingId = new (await import('mongoose')).default.Types.ObjectId()
    const existing = baseResource({
      _id: existingId,
      title: 'Had A URL',
      url: 'https://example.com/old',
      fileName: `${existingId}.url.txt`
    })
    const dir = path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${existingId}.url.txt`), 'stale cached text')

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [existing],
      [{ ...baseResource({ title: 'Had A URL', url: '' }), id: existingId.toString() }]
    )

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(reconciled[0].fileName).toBeUndefined()
    expect(fs.existsSync(path.join(dir, `${existingId}.url.txt`))).toBe(false)
  })

  it('leaves an uploaded PDF’s fileName alone when the url field is cleared (independent of url edits)', async () => {
    const existingId = new (await import('mongoose')).default.Types.ObjectId()
    const existing = baseResource({
      _id: existingId,
      title: 'Has PDF And Had A URL',
      url: 'https://example.com/old',
      fileName: `${existingId}.pdf`
    })

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [existing],
      [{ ...baseResource({ title: 'Has PDF And Had A URL', url: '' }), id: existingId.toString() }]
    )

    expect(reconciled[0].fileName).toBe(`${existingId}.pdf`)
  })

  it('does not enrich a non-static resource, even with a url', async () => {
    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [],
      [{ ...baseResource({ title: 'Live Schedule' }), type: 'liveSheet' }]
    )

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(reconciled[0].title).toBe('Live Schedule')
    expect(reconciled[0].fileName).toBeUndefined()
  })

  it('derives a fallback title for an untitled non-static resource, without fetching it', async () => {
    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [],
      [{ ...baseResource({ title: '', url: 'https://sheets.google.com/abc' }), type: 'liveSheet' }]
    )

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(reconciled[0].title).toBe('sheets.google.com/abc')
    expect(reconciled[0].fileName).toBeUndefined()
  })

  it('extracts a real title/description for an untitled livePage resource, without caching a fileName', async () => {
    mockFetchUrlSafely.mockResolvedValue(STATIC_PAGE_HTML)
    mockGetChatPromptResponse.mockResolvedValue({
      title: 'Community FAQ',
      description: 'Answers to common questions about this event.'
    })

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [],
      [{ ...baseResource({ title: '', url: 'https://docs.google.com/document/d/doc-123/edit' }), type: 'livePage' }]
    )

    expect(mockFetchUrlSafely).toHaveBeenCalledWith('https://docs.google.com/document/d/doc-123/export?format=html')
    expect(reconciled[0].title).toBe('Community FAQ')
    expect(reconciled[0].description).toBe('Answers to common questions about this event.')
    expect(reconciled[0].fileName).toBeUndefined()
  })

  it('does not re-fetch a livePage resource that already has a title and description', async () => {
    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [],
      [
        {
          ...baseResource({
            url: 'https://docs.google.com/document/d/doc-123/edit',
            title: 'Code of Conduct',
            description: 'Community guidelines'
          }),
          type: 'livePage'
        }
      ]
    )

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(reconciled[0].title).toBe('Code of Conduct')
    expect(reconciled[0].description).toBe('Community guidelines')
  })

  it('falls back to a derived title for an untitled livePage resource when the fetch fails', async () => {
    mockFetchUrlSafely.mockResolvedValue(null)

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [],
      [{ ...baseResource({ title: '', url: 'https://docs.google.com/document/d/doc-123/edit' }), type: 'livePage' }]
    )

    expect(reconciled[0].title).toBe('docs.google.com/document/d/doc-123/edit')
    expect(reconciled[0].fileName).toBeUndefined()
  })

  it('drops a stale cached fileName — and deletes the cache file — when switching a resource away from static', async () => {
    const existingId = new (await import('mongoose')).default.Types.ObjectId()
    const existing = baseResource({ _id: existingId, title: 'Was Static', fileName: `${existingId}.url.txt` })
    const dir = path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${existingId}.url.txt`), 'stale cached text')

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [existing],
      [{ ...baseResource({ title: 'Was Static', type: 'liveSheet' }), id: existingId.toString() }]
    )

    expect(mockFetchUrlSafely).not.toHaveBeenCalled()
    expect(reconciled[0].fileName).toBeUndefined()
    expect(fs.existsSync(path.join(dir, `${existingId}.url.txt`))).toBe(false)
  })

  it('drops a cached PDF fileName too — and deletes the file — when switching a resource away from static', async () => {
    const existingId = new (await import('mongoose')).default.Types.ObjectId()
    const existing = baseResource({ _id: existingId, title: 'Had A PDF', fileName: `${existingId}.pdf` })
    const dir = path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${existingId}.pdf`), 'stale pdf bytes')

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [existing],
      [{ ...baseResource({ title: 'Had A PDF', type: 'liveSheet' }), id: existingId.toString() }]
    )

    // A non-static resource is never embedded — a PDF left attached would otherwise keep being
    // indexed and searchable via search_resources even though the resource is no longer static.
    expect(reconciled[0].fileName).toBeUndefined()
    expect(fs.existsSync(path.join(dir, `${existingId}.pdf`))).toBe(false)
  })

  it('re-enriches when a resource switches back to static with the same url it had while non-static', async () => {
    mockFetchUrlSafely.mockResolvedValue(STATIC_PAGE_HTML)
    mockGetChatPromptResponse.mockResolvedValue({ title: 'Fetched Title' })
    const existingId = new (await import('mongoose')).default.Types.ObjectId()
    // Never actually enriched while it was 'liveSheet' — no fileName, same url it'll have again.
    const existing = baseResource({ _id: existingId, title: 'Back To Static', type: 'liveSheet' })

    const reconciled = await resourceService.updateResources(
      CONVERSATION_ID,
      [existing],
      [{ ...baseResource({ title: 'Back To Static' }), id: existingId.toString() }]
    )

    // A bare url-equality check against `existing` would wrongly treat this as a no-op and leave
    // the resource permanently un-enriched, since it was never enriched in the first place.
    expect(mockFetchUrlSafely).toHaveBeenCalledWith('https://example.com/article')
    expect(reconciled[0].fileName).toBe(`${existingId}.url.txt`)

    fs.rmSync(path.join(BACKGROUND_DOCS_BASE, CONVERSATION_ID), { recursive: true, force: true })
  })
})

describe('backfillPdfMetadata', () => {
  const RESOURCE_ID = '6b1c00000000000000000001'
  const FILE_PATH = '/fake/path/to/resource.pdf'

  afterEach(() => {
    jest.restoreAllMocks()
    jest.clearAllMocks()
  })

  function pdfResource(overrides = {}) {
    return {
      source: 'speaker' as const,
      category: 'referenced' as const,
      title: '',
      participantVisible: true,
      fileName: `${RESOURCE_ID}.pdf`,
      ...overrides
    }
  }

  function mockUpdateOne() {
    const exec = jest.fn<() => Promise<unknown>>().mockResolvedValue(undefined)
    return jest.spyOn(Conversation, 'updateOne').mockReturnValue({ exec } as never)
  }

  it('fills only the fields the client left missing, from the extracted PDF text', async () => {
    jest.spyOn(PDFLoader.prototype, 'load').mockResolvedValue([{ pageContent: 'Paper body text.', metadata: {} }])
    mockGetChatPromptResponse.mockResolvedValue({
      title: 'LLM Title',
      authors: ['LLM Author'],
      year: '2021',
      description: 'LLM description',
      summary: 'LLM summary'
    })
    const updateOneSpy = mockUpdateOne()

    await backfillPdfMetadata(CONVERSATION_ID, RESOURCE_ID, FILE_PATH, pdfResource({ title: 'Client Title', year: '2020' }))

    expect(updateOneSpy).toHaveBeenCalledWith(
      { _id: CONVERSATION_ID, 'resources._id': expect.anything() },
      { $set: { 'resources.$.authors': ['LLM Author'], 'resources.$.description': 'LLM description' } }
    )
  })

  it('never writes summary — that field belongs solely to the required-reading summarizePdf job', async () => {
    jest.spyOn(PDFLoader.prototype, 'load').mockResolvedValue([{ pageContent: 'Paper body text.', metadata: {} }])
    mockGetChatPromptResponse.mockResolvedValue({ title: 'LLM Title', summary: 'LLM summary' })
    const updateOneSpy = mockUpdateOne()

    await backfillPdfMetadata(CONVERSATION_ID, RESOURCE_ID, FILE_PATH, pdfResource())

    const call = updateOneSpy.mock.calls[0] as unknown as [unknown, { $set: Record<string, unknown> }]
    expect(Object.keys(call[1].$set)).not.toContain('resources.$.summary')
  })

  it('skips the PDF parse and the LLM call entirely when nothing is missing', async () => {
    const loadSpy = jest.spyOn(PDFLoader.prototype, 'load')
    const complete = pdfResource({ title: 'T', authors: ['A'], year: '2020', description: 'D' })

    await backfillPdfMetadata(CONVERSATION_ID, RESOURCE_ID, FILE_PATH, complete)

    expect(loadSpy).not.toHaveBeenCalled()
    expect(mockGetChatPromptResponse).not.toHaveBeenCalled()
  })

  it('never throws, and writes nothing, when the PDF cannot be parsed', async () => {
    jest.spyOn(PDFLoader.prototype, 'load').mockRejectedValue(new Error('corrupt pdf'))
    const updateOneSpy = mockUpdateOne()

    await expect(backfillPdfMetadata(CONVERSATION_ID, RESOURCE_ID, FILE_PATH, pdfResource())).resolves.toBeUndefined()
    expect(updateOneSpy).not.toHaveBeenCalled()
  })

  it('never throws, and writes nothing, when the metadata LLM call fails', async () => {
    jest.spyOn(PDFLoader.prototype, 'load').mockResolvedValue([{ pageContent: 'Paper body text.', metadata: {} }])
    mockGetChatPromptResponse.mockRejectedValue(new Error('LLM down'))
    const updateOneSpy = mockUpdateOne()

    await expect(backfillPdfMetadata(CONVERSATION_ID, RESOURCE_ID, FILE_PATH, pdfResource())).resolves.toBeUndefined()
    expect(updateOneSpy).not.toHaveBeenCalled()
  })
})
