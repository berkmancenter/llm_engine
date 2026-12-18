import { tool, type StructuredToolInterface } from '@langchain/core/tools'
import { z } from 'zod'
import fetchUrlSafely from '../../utils/fetchUrlSafely.js'
import htmlToPlainText from '../../utils/htmlToPlainText.js'
import { extractTavily } from './tavilySearch.js'
import logger from '../../config/logger.js'
import Conversation from '../../models/conversation.model.js'
import type { Resource } from '../../types/index.types.js'

// Same reasoning as liveSpreadsheet's cap: bound a live, uncached fetch so it can't flood context.
const MAX_CONTEXT_CHARS = 8_000

/**
 * A Google Docs share/edit link rewritten to its public HTML export URL — the same export
 * Google serves to any browser, so no API key or service account is needed, and content
 * extraction can reuse the exact fetchUrlSafely + htmlToPlainText pipeline a static URL resource
 * already goes through. Returns null for any other URL, which falls back to Tavily Extract below.
 * Checks the actual hostname (not just a path substring) so e.g. https://evil.example/document/d/x
 * isn't misidentified as a Google Doc.
 */
function googleDocsExportUrl(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.hostname !== 'docs.google.com') return null

  const match = parsed.pathname.match(/\/document\/d\/([a-zA-Z0-9_-]+)/)
  return match ? `https://docs.google.com/document/d/${encodeURIComponent(match[1])}/export?format=html` : null
}

function truncate(text: string): string {
  return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}…` : text
}

/**
 * Fetches a live page's current content fresh on every call (no cache). A Google Docs link is
 * fetched directly via its HTML export — fast, free, and reliable, since that export is always
 * plain static markup. Any other URL goes through Tavily's Extract API instead of a plain fetch:
 * real-world pages are routinely JS-rendered, paywalled, or otherwise resistant to a bare
 * HTML-to-text pass, which Extract is built to handle. Never throws: a missing, unshared, or
 * unreachable page just means an empty result, so the caller can treat this as "nothing to show"
 * rather than a hard error.
 */
export async function getLivePageContext(url: string): Promise<string> {
  const docsExportUrl = googleDocsExportUrl(url)
  if (docsExportUrl) {
    const html = await fetchUrlSafely(docsExportUrl)
    if (!html) {
      logger.warn(`livePage: could not fetch ${docsExportUrl}`)
      return ''
    }
    return truncate(htmlToPlainText(html))
  }

  const content = await extractTavily(url)
  if (!content) {
    logger.warn(`livePage: could not extract ${url}`)
    return ''
  }
  return truncate(content)
}

async function findLivePages(conversationId: string): Promise<Resource[]> {
  try {
    const conversation = await Conversation.findById(conversationId)
      .select('resources.type resources.title resources.url resources.description')
      .lean()
    return (conversation?.resources ?? []).filter((r) => r.type === 'livePage' && r.url)
  } catch (err) {
    logger.warn(`livePage: failed to look up livePage resources for conversation ${conversationId}: ${err}`)
    return []
  }
}

/**
 * `read_live_page`: an on-demand lookup of this conversation's `livePage`-type resources, fetched
 * fresh on each call rather than embedded into RAG — unlike a `static` resource, this is meant to
 * always reflect the page's current content, not a snapshot from whenever it was added. Takes an
 * optional `title` to disambiguate when more than one is configured. Resolves to no tool at all
 * when this conversation has no `livePage` resources.
 */
export default async function createLivePageTools(conversationId: string): Promise<StructuredToolInterface[]> {
  const pages = await findLivePages(conversationId)
  if (pages.length === 0) return []

  const readLivePageTool = tool(
    async ({ title }: { title?: string }) => {
      const page = (title && pages.find((p) => p.title === title)) || pages[0]
      const content = await getLivePageContext(page.url!)
      return content || `Could not read "${page.title}".`
    },
    {
      name: 'read_live_page',
      description:
        "Read the current content of one of this community's live pages (e.g. a policy or FAQ kept up " +
        'to date elsewhere) — always fetched fresh, so it reflects the latest edits. Prefer this over ' +
        'search_resources or web_search for anything one of these pages covers.',
      schema: z.object({
        title: z.string().optional().describe('Which page to read, by title — only needed when more than one is available.')
      })
    }
  )

  return [readLivePageTool]
}

/**
 * System prompt guidance for read_live_page, listing each configured page by title. Returns null
 * when this conversation has no `livePage` resources.
 */
export async function buildLivePageToolPrompt(conversationId?: string): Promise<string | null> {
  if (!conversationId) return null
  const pages = await findLivePages(conversationId)
  if (pages.length === 0) return null

  const list = pages.map((p) => `"${p.title}"${p.description ? `: ${p.description}` : ''}`).join(', ')
  return `**Live pages:**
Use \`read_live_page\` for the current, up-to-date content of: ${list}. Always fetched fresh — prefer it over search_resources or web_search for anything one of these covers.`
}
