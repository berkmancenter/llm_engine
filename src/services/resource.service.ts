/* eslint-disable security/detect-non-literal-fs-filename */
import fs from 'fs'
import path from 'path'
import mongoose from 'mongoose'
import httpStatus from 'http-status'
import { z } from 'zod'
import { PDFLoader } from '@langchain/community/document_loaders/fs/pdf'
import backgroundCollection, { BACKGROUND_DOCS_BASE, buildFullCitation } from '../agents/helpers/backgroundCollection.js'
import { getModelChat, coreLLMPlatform, coreLLMModel } from '../agents/helpers/getModelChat.js'
import { getChatPromptResponse } from '../agents/helpers/llmChain.js'
import logger from '../config/logger.js'
import Conversation from '../models/conversation.model.js'
import schedule from '../jobs/schedule.js'
import websocketGateway from '../websockets/websocketGateway.js'
import ApiError from '../utils/ApiError.js'
import fetchUrlSafely from '../utils/fetchUrlSafely.js'
import htmlToPlainText from '../utils/htmlToPlainText.js'
import { getLivePageContext } from '../agents/tools/livePage.js'
import { Resource } from '../types/index.types.js'

const resourceSummarySchema = z.object({
  mainThesis: z.array(z.string()).describe('The central argument or purpose of the resource as 1–2 bullet points.'),
  keyFindings: z.array(z.string()).describe('The most important results or arguments as 2–4 bullet points.'),
  methodology: z
    .array(z.string())
    .optional()
    .describe(
      'The research method or study design as 1–2 bullet points. Omit entirely if the resource does not describe a specific method or study.'
    ),
  practicalRelevance: z
    .array(z.string())
    .describe('Why this matters or how it connects to real-world practice as 1–2 bullet points.')
})

export function formatSummary(s: z.infer<typeof resourceSummarySchema>) {
  /* The LLM occasionally returns a plain string for a single-item list field.
     Coerce to an array so .map() doesn't crash on malformed Bedrock tool-call output. */
  const toList = (items: unknown): string[] => (Array.isArray(items) ? (items as string[]) : [String(items)])
  const bullets = (items: unknown) =>
    toList(items)
      .map((b) => `- ${b}`)
      .join('\n')
  const sections = [
    `**Main Thesis**\n${bullets(s.mainThesis)}`,
    `**Key Findings**\n${bullets(s.keyFindings)}`,
    ...(s.methodology ? [`**Methodology**\n${bullets(s.methodology)}`] : []),
    `**Practical Relevance**\n${bullets(s.practicalRelevance)}`
  ]
  return sections.join('\n\n')
}

const PDF_MAX_CHARS_FOR_SUMMARY = 400_000

const SUMMARIZATION_PROMPT =
  'You are writing cognitive support summaries to help people with executive function differences ' +
  'or other cognitive needs quickly get up to speed on academic readings before an event. ' +
  'Each field should be a list of short, plain-English bullet points. ' +
  'Write like you are explaining to a smart non-specialist — no jargon, no complex sentence structure, ' +
  'no hedging phrases like "the authors argue" or "this paper posits". ' +
  'Every bullet should be a simple, direct statement. ' +
  'Target 150 words total across all fields.'

const summarizePdf = async (conversationId: string, resourceId: string, filePath: string, citation: string) => {
  /* Guard against a from-scratch retry after a mid-flight kill (autoscaler scale-down,
     rolling deploy): the final write below is a plain overwrite, so re-running is never
     incorrect, but without this check every retry burns a full duplicate LLM call before
     overwriting the same field. */
  const existing = await Conversation.findOne(
    { _id: conversationId, 'resources._id': new mongoose.Types.ObjectId(resourceId) },
    { 'resources.$': 1 }
  )
    .lean()
    .exec()
  if (existing?.resources?.[0]?.summary) {
    logger.info(`resource.service: resource ${resourceId} already summarized, skipping`)
    return
  }

  const loader = new PDFLoader(filePath)
  const docs = await loader.load()
  let content = docs.map((d) => d.pageContent).join('\n')
  if (content.length > PDF_MAX_CHARS_FOR_SUMMARY) {
    logger.warn(`resource.service: PDF for resource ${resourceId} exceeds ${PDF_MAX_CHARS_FOR_SUMMARY} chars, truncating`)
    content = content.slice(0, PDF_MAX_CHARS_FOR_SUMMARY)
  }

  const llm = await getModelChat(coreLLMPlatform, coreLLMModel)
  const structured = await getChatPromptResponse(
    llm,
    SUMMARIZATION_PROMPT,
    'Citation: {citation}\n\n{content}',
    { citation, content },
    undefined,
    resourceSummarySchema
  )
  const summary = formatSummary(structured as z.infer<typeof resourceSummarySchema>)

  await Conversation.updateOne(
    { _id: conversationId, 'resources._id': new mongoose.Types.ObjectId(resourceId) },
    { $set: { 'resources.$.summary': summary } }
  ).exec()

  logger.info(`resource.service: generated summary for resource ${resourceId}`)
}

const resourceMetadataSchema = z.object({
  title: z.string().optional().describe('A concise, descriptive title for this resource.'),
  authors: z.array(z.string()).optional().describe('Author names, if identifiable from the text.'),
  year: z.string().optional().describe('Publication or posting year, if identifiable from the text.'),
  description: z
    .string()
    .optional()
    .describe('A one-sentence description of what this resource is and why it might be relevant.'),
  summary: z.string().optional().describe('A short, plain-English summary of the content, 2-4 sentences.')
})

const RESOURCE_TEXT_MAX_CHARS_FOR_METADATA = 100_000
const MIN_EXTRACTED_TEXT_CHARS = 300

const RESOURCE_METADATA_SYSTEM_PROMPT =
  'You extract bibliographic metadata and a short summary from the text below for a reading list. ' +
  'Only use information actually present in the text; never invent an author, year, or title. ' +
  'Omit a field entirely if it cannot be determined from the text.'

/**
 * One shared LLM call, usable against extracted text from any source (a fetched web page, an
 * uploaded PDF, ...) — metadata extraction isn't specific to how the text was obtained. Each
 * caller decides which of the returned fields it actually applies (e.g. a PDF upload never
 * applies `summary`; that field has its own dedicated, required-reading-only pipeline — see
 * summarizePdf). Never throws: resolves `undefined` on any failure.
 */
export async function extractResourceMetadata(text: string): Promise<z.infer<typeof resourceMetadataSchema> | undefined> {
  try {
    const llm = await getModelChat(coreLLMPlatform, coreLLMModel)
    return (await getChatPromptResponse(
      llm,
      RESOURCE_METADATA_SYSTEM_PROMPT,
      '{content}',
      { content: text.slice(0, RESOURCE_TEXT_MAX_CHARS_FOR_METADATA) },
      undefined,
      resourceMetadataSchema
    )) as z.infer<typeof resourceMetadataSchema>
  } catch (err) {
    logger.warn(`resource.service: metadata extraction failed: ${err}`)
    return undefined
  }
}

function deriveFallbackTitle(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.hostname}${parsed.pathname !== '/' ? parsed.pathname : ''}`
  } catch {
    return url
  }
}

/**
 * Fetches a URL-only resource's page, caches its extracted text (reusing `fileName`, the same
 * field an uploaded PDF uses — see hasPdf.plugin.ts), and fills in whatever metadata fields the
 * client didn't already supply. Never throws and never fails the containing save: any fetch,
 * extraction, or LLM failure just falls back to a derived title with no cache file.
 */
export async function enrichUrlResource(conversationId: string, resource: Resource): Promise<Resource> {
  const resourceId = resource._id ?? new mongoose.Types.ObjectId()
  const base = { ...resource, _id: resourceId }

  const html = await fetchUrlSafely(resource.url!)
  if (!html) return { ...base, title: base.title || deriveFallbackTitle(resource.url!) }

  const text = htmlToPlainText(html)
  if (text.length < MIN_EXTRACTED_TEXT_CHARS) {
    logger.info(`resource.service: extracted text for ${resource.url} is below the minimum-content threshold, skipping`)
    return { ...base, title: base.title || deriveFallbackTitle(resource.url!) }
  }

  const dir = path.join(BACKGROUND_DOCS_BASE, conversationId)
  fs.mkdirSync(dir, { recursive: true })
  const fileName = `${resourceId.toString()}.url.txt`
  fs.writeFileSync(path.join(dir, fileName), text)

  const metadata = await extractResourceMetadata(text)

  return {
    ...base,
    fileName,
    title: base.title || metadata?.title || deriveFallbackTitle(resource.url!),
    authors: base.authors?.length ? base.authors : metadata?.authors,
    year: base.year || metadata?.year,
    description: base.description || metadata?.description,
    summary: base.summary || metadata?.summary
  }
}

/**
 * Fills whatever of title/authors/year/description an uploaded PDF's own resource entry is
 * missing, by extracting the same text the Chroma embedding step already parses out of the PDF.
 * Deliberately never touches `summary` — that field has its own dedicated pipeline
 * (summarizePdf, required-category readings only) and this would otherwise race it: this runs
 * synchronously inline on upload, summarizePdf is scheduled as a separate async job, and
 * summarizePdf's own idempotency guard treats a non-empty `summary` as "already done" and skips
 * — so if this filled `summary` first, the real cognitive-support summary would never run.
 * Never throws; skips the LLM call entirely (and the PDF parse) when nothing is actually missing.
 */
export async function backfillPdfMetadata(
  conversationId: string,
  resourceId: string,
  filePath: string,
  resource: Resource
): Promise<void> {
  if (resource.title && resource.authors?.length && resource.year && resource.description) return

  let text: string
  try {
    const loader = new PDFLoader(filePath)
    const docs = await loader.load()
    text = docs.map((d) => d.pageContent).join('\n')
  } catch (err) {
    logger.warn(`resource.service: failed to extract PDF text for metadata backfill on resource ${resourceId}: ${err}`)
    return
  }

  const metadata = await extractResourceMetadata(text)
  if (!metadata) return

  const fields: Record<string, unknown> = {}
  if (!resource.title && metadata.title) fields.title = metadata.title
  if (!resource.authors?.length && metadata.authors?.length) fields.authors = metadata.authors
  if (!resource.year && metadata.year) fields.year = metadata.year
  if (!resource.description && metadata.description) fields.description = metadata.description
  if (Object.keys(fields).length === 0) return

  await Conversation.updateOne(
    { _id: conversationId, 'resources._id': new mongoose.Types.ObjectId(resourceId) },
    { $set: Object.fromEntries(Object.entries(fields).map(([key, value]) => [`resources.$.${key}`, value])) }
  ).exec()
  logger.info(`resource.service: backfilled metadata for resource ${resourceId}: ${Object.keys(fields).join(', ')}`)
}

function withFallbackTitle(resource: Resource): Resource {
  return !resource.title && resource.url ? { ...resource, title: deriveFallbackTitle(resource.url) } : resource
}

/**
 * One-time title/description fill-in for a `livePage` resource, reusing the exact fetch
 * read_live_page itself does (agents/tools/livePage.ts's getLivePageContext — a Google Docs
 * export, or Tavily Extract for anything else) and the same metadata-extraction LLM call a
 * static resource gets.
 */
async function enrichLivePageResource(resource: Resource): Promise<Resource> {
  if (!resource.url || (resource.title && resource.description)) return withFallbackTitle(resource)

  const content = await getLivePageContext(resource.url)
  if (content.length < MIN_EXTRACTED_TEXT_CHARS) return withFallbackTitle(resource)

  const metadata = await extractResourceMetadata(content)
  return {
    ...resource,
    title: resource.title || metadata?.title || deriveFallbackTitle(resource.url),
    description: resource.description || metadata?.description
  }
}

/**
 * Enriches `resource` via enrichUrlResource when it's new or its `url` changed from `existing`
 * (the matched prior version, if any) — gates the expensive fetch+LLM work so it only runs once
 * per actual change, not on every unrelated save. Never overwrites a resource that already has
 * an uploaded PDF (fileName ending in `.pdf`): PDF upload is a deliberate separate action, and a
 * mere `url` text edit shouldn't silently replace it.
 */
async function enrichResourceIfUrlChanged(
  conversationId: string,
  resource: Resource,
  existing?: Resource
): Promise<Resource> {
  // Only a 'static' resource (the default) goes through fetch/cache/embed — a liveSheet, livePage,
  // or searchDomain resource is read fresh by its own tool at query time instead (see
  // agents/tools/liveSpreadsheet.ts, livePage.ts, webSearch.ts). Switching a resource away from
  // 'static' has to drop whatever fileName it was carrying — PDF upload included, unlike the url-
  // removal branch below where a PDF is deliberately left alone — because a non-static resource is
  // never embedded at all; leaving a PDF's fileName in place would keep it searchable via
  // search_resources even though the resource is no longer supposed to be static content. This
  // also keeps updateResources' "nothing changed, carry the old fileName forward" reconciliation
  // from treating the stale cache as current.
  if (resource.type && resource.type !== 'static') {
    // Joi allows an empty title when a url is present, same as a static resource — but a static
    // resource gets its fallback title from enrichUrlResource below, which this branch skips
    // entirely. Without deriving one here too, an untitled liveSheet/livePage/searchDomain
    // resource sails past Joi and fails at the Mongoose schema's required: true on save. A
    // A livePage resource gets a real title/description via enrichLivePageResource instead of
    // just the bare hostname fallback; liveSheet (tabular CSV, not prose) and searchDomain (a
    // domain, not a specific page) aren't a good fit for that and just get the plain fallback.
    const titled = resource.type === 'livePage' ? await enrichLivePageResource(resource) : withFallbackTitle(resource)
    if (existing?.fileName) {
      return { ...titled, fileName: undefined }
    }
    return titled
  }
  if (!resource.url) {
    /* Dropping a url (with no PDF taking its place) has to also drop whatever was cached from the
       old one — otherwise updateResources' "nothing changed, carry the old fileName forward"
       reconciliation (keyed on this function returning the exact same object back) would keep
       treating the stale cache as current: the orphan-file cleanup would never fire (the name is
       still referenced) and the next Chroma rebuild would keep re-embedding content for a url the
       organizer explicitly removed. Returning a distinct object here (instead of the bare
       `resource` reference) is what makes updateResources treat this as a real change instead of
       a no-op to carry forward. A PDF's fileName is left alone — it's independent of `url`. */
    if (existing?.fileName && !existing.fileName.endsWith('.pdf')) {
      return { ...resource, fileName: undefined }
    }
    return resource
  }
  if (existing?.fileName?.endsWith('.pdf')) return resource
  // Skipping re-enrichment on an unchanged url is only valid when `existing` was itself already
  // static — a resource arriving here from a non-static type (switched back to 'static' with the
  // same url text it had before) was never actually enriched, so comparing just the url would
  // treat it as a no-op and leave it permanently un-enriched.
  const existingWasStatic = !existing?.type || existing.type === 'static'
  if (existing && existingWasStatic && existing.url === resource.url) return resource

  return enrichUrlResource(conversationId, existing?._id ? { ...resource, _id: existing._id } : resource)
}

// The route this serves (POST /resources/:conversationId/:resourceId/pdf) already requires the
// updateConversation right, which only the admin role holds — see config/roles.ts. So any caller
// reaching here is already an admin; admins may upload to a conversation/topic regardless of who
// owns it, same as updateConversation itself (conversation.service/index.ts) already allows.
const savePdf = async (conversationId: string, resourceId: string, fileBuffer: Buffer) => {
  const conv = await Conversation.findOne({
    _id: conversationId,
    'resources._id': new mongoose.Types.ObjectId(resourceId)
  })
    .select('resources')
    .lean()
    .exec()

  if (!conv) {
    throw new ApiError(httpStatus.NOT_FOUND, `Resource ${resourceId} not found in conversation ${conversationId}`)
  }

  const dir = path.join(BACKGROUND_DOCS_BASE, conversationId)
  fs.mkdirSync(dir, { recursive: true })

  const resource = conv.resources.find((r) => r._id!.toString() === resourceId)
  // A resource can arrive here already carrying a cached-URL fileName (<id>.url.txt) set by
  // enrichUrlResource, if a client enriches a resource by URL and later uploads a PDF for the
  // same resource. fileName can only hold one value, so the upload below overwrites it — this
  // just cleans up the now-orphaned cache file, which would otherwise never be referenced again.
  if (resource?.fileName && !resource.fileName.endsWith('.pdf')) {
    const orphanPath = path.join(dir, resource.fileName)
    if (fs.existsSync(orphanPath)) {
      fs.unlinkSync(orphanPath)
      logger.info(`resource.service: deleted orphaned cached URL content ${orphanPath}`)
    }
  }

  const fileName = `${resourceId}.pdf`
  const filePath = path.join(dir, fileName)
  fs.writeFileSync(filePath, fileBuffer)
  logger.info(`resource.service: wrote PDF to ${filePath}`)

  await Conversation.updateOne(
    { _id: conversationId, 'resources._id': new mongoose.Types.ObjectId(resourceId) },
    { $set: { 'resources.$.fileName': fileName } }
  ).exec()

  if (resource) {
    try {
      await backgroundCollection.loadPdfIntoChroma(conversationId, { ...resource, fileName })
    } catch (err) {
      logger.warn(`resource.service: failed to load PDF into Chroma for resource ${resourceId}: ${err}`)
    }

    try {
      await backfillPdfMetadata(conversationId, resourceId, filePath, resource)
    } catch (err) {
      logger.warn(`resource.service: PDF metadata backfill failed for resource ${resourceId}: ${err}`)
    }

    if (resource.category === 'required') {
      const citation = buildFullCitation({ ...resource, fileName })
      await schedule.summarizePdf({ conversationId, resourceId, filePath, citation })
    }
  }
  return fileName
}

// Matches incoming resources to existing ones by id, carrying over fileName, and enriching any
// resource that's new or whose url changed (see enrichResourceIfUrlChanged). Also the sole entry
// point createConversation uses to enrich a brand-new conversation's resources (called with an
// empty oldResources array, which makes every resource take the "new" path below).
// Strips id (client-side correlation field), deletes orphaned PDF/cached-URL files, and rebuilds
// the Chroma collection.
const updateResources = async (
  conversationId: string,
  oldResources: Resource[],
  incomingResources: (Resource & { id?: string })[]
) => {
  const reconciled = await Promise.all(
    incomingResources.map(async ({ id, ...r }) => {
      const existing = id ? oldResources.find((old) => old._id!.toString() === id) : undefined
      const enriched = await enrichResourceIfUrlChanged(conversationId, r, existing)
      if (enriched !== r) return enriched
      return existing?.fileName ? { ...enriched, fileName: existing.fileName } : enriched
    })
  )

  for (const old of oldResources) {
    if (!old.fileName) continue
    const stillPresent = reconciled.some((r) => r.fileName === old.fileName)
    if (!stillPresent) {
      const filePath = path.join(BACKGROUND_DOCS_BASE, conversationId, old.fileName)
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath)
        logger.info(`resource.service: deleted orphaned file ${filePath}`)
      }
    }
  }

  try {
    await backgroundCollection.loadBackgroundCollection(conversationId, reconciled)
  } catch (err) {
    logger.warn(`resource.service: failed to rebuild Chroma collection for ${conversationId}: ${err}`)
  }

  return reconciled
}

// Used by the librarian agent to add AI-suggested resources for display — these are proposals
// the user hasn't acted on yet, not something to fetch or embed into RAG. Deliberately no
// enrichment here: a suggestion the user actually keeps goes through updateResources like any
// other resource edit, which enriches it then, on the url that's actually been confirmed.
const addResources = async (newResources: Resource[], conversationId: string) => {
  const conv = await Conversation.findByIdAndUpdate(
    conversationId,
    { $push: { resources: { $each: newResources } } },
    { new: true }
  )
    .select('resources')
    .exec()

  if (!conv) {
    throw new Error(`addResources: conversation ${conversationId} not found`)
  }

  websocketGateway.broadcastResourcesUpdated(conversationId, conv.resources as unknown[])
}

const deleteResources = async (conversationId: string) => {
  try {
    await backgroundCollection.deleteBackgroundCollection(conversationId)
  } catch (err) {
    logger.warn(`resource.service: failed to delete Chroma collection for ${conversationId}: ${err}`)
  }
  const dir = path.join(BACKGROUND_DOCS_BASE, conversationId)
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true })
    logger.info(`resource.service: removed background docs dir ${dir}`)
  }
}

const resourceService = { savePdf, summarizePdf, updateResources, addResources, deleteResources }
export default resourceService
