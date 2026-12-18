import { tool } from '@langchain/core/tools'
import { z } from 'zod'
import config from '../../config/config.js'
import logger from '../../config/logger.js'
import { searchTavily } from './tavilySearch.js'
import Conversation from '../../models/conversation.model.js'

// ---------------------------------------------------------------------------
// Abstract web search interface — any provider must conform to this contract
// ---------------------------------------------------------------------------

export interface WebSearchResult {
  title: string
  url: string
  content: string
  rawContent?: string
  score: number
}

export interface WebSearchParams {
  query: string
  maxResults?: number
  includeDomains?: string[]
  excludeDomains?: string[]
  includeRawContent?: boolean
}

type WebSearchProvider = (params: WebSearchParams) => Promise<WebSearchResult[]>

// ---------------------------------------------------------------------------
// Provider registry (internal)
// ---------------------------------------------------------------------------

const providers = new Map<string, () => WebSearchProvider>()

export function registerWebSearchProvider(name: string, factory: () => WebSearchProvider): void {
  providers.set(name, factory)
}

function getProvider(): WebSearchProvider {
  const name = config.webSearchProvider
  const factory = providers.get(name)
  if (!factory) {
    const available = Array.from(providers.keys()).join(', ')
    logger.error(`Unknown web search provider "${name}". Available: ${available}`)
    return async () => []
  }
  return factory()
}

/**
 * Search the web using whichever provider is configured via WEB_SEARCH_PROVIDER.
 */
export async function searchWeb(params: WebSearchParams): Promise<WebSearchResult[]> {
  return getProvider()(params)
}

// ---------------------------------------------------------------------------
// Built-in provider: Tavily
// ---------------------------------------------------------------------------

registerWebSearchProvider(
  'tavily',
  () => (params: WebSearchParams) =>
    searchTavily({
      query: params.query,
      maxResults: params.maxResults,
      includeDomains: params.includeDomains,
      excludeDomains: params.excludeDomains,
      includeRawContent: params.includeRawContent
    })
)

// ---------------------------------------------------------------------------
// LangChain tool — provider-agnostic
// ---------------------------------------------------------------------------

// A snippet is already short; raw content is a full page, so it gets its own, larger cap — but
// still bounded, since includeRawContent can apply to every result in the same call.
const MAX_RAW_CONTENT_CHARS = 6_000

function formatResult(r: WebSearchResult, i: number): string {
  const rawContent = r.rawContent
    ? `\nFull page content: ${
        r.rawContent.length > MAX_RAW_CONTENT_CHARS ? `${r.rawContent.slice(0, MAX_RAW_CONTENT_CHARS)}…` : r.rawContent
      }`
    : ''
  return `[${i + 1}] ${r.title}\nURL: ${r.url}\n${r.content}${rawContent}`
}

export const webSearchTool = tool(
  async ({ query, maxResults, includeDomains, excludeDomains, includeRawContent }) => {
    const results = await searchWeb({ query, maxResults, includeDomains, excludeDomains, includeRawContent })
    if (results.length === 0) return 'No results found.'
    return results.map(formatResult).join('\n\n')
  },
  {
    name: 'web_search',
    description:
      'Search the public web for facts that are missing, uncertain, time-sensitive, or need verification beyond the event transcript and chat supplied in this request. ' +
      'Use when the user needs post-knowledge-cutoff updates, verifiable third-party details, or anything you would otherwise infer from memory instead of from cited context. ' +
      'Returns titled, numbered results with URLs and snippets. **Default:** if unsure whether context alone suffices, call this tool rather than guessing. ' +
      '**Omit only** when your entire reply will restate or tightly paraphrase information explicitly present in that supplied context and chat, with no material external factual claims. ' +
      '**When using results:** cite the source title and URL in your response.',
    schema: z.object({
      query: z.string().describe('The search query to look up on the web.'),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(5)
        .describe('Maximum number of results to return (default 5, max 20).'),
      includeDomains: z
        .array(z.string())
        .optional()
        .describe('Optional list of domains to restrict search to, e.g. ["arxiv.org", "nature.com"].'),
      excludeDomains: z.array(z.string()).optional().describe('Optional list of domains to exclude from search results.'),
      includeRawContent: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Set true to get each result's full page content in addition to its snippet — use this when a short snippet " +
            "likely won't have the specific detail you need (an exact time, a link, a full description), not for routine " +
            'queries where a snippet is enough.'
        )
    })
  }
)

function hostnameOf(value: string): string {
  try {
    return new URL(value).hostname
  } catch {
    try {
      return new URL(`https://${value}`).hostname
    } catch {
      return value
    }
  }
}

interface SearchDomainResource {
  hostname: string
  description?: string
}

/**
 * This conversation's `searchDomain`-type resources — not necessarily "the community's own
 * site": a single-event conversation can designate whatever third-party domains are relevant to
 * that event's topic (e.g. a specific journal or agency), unrelated to any site the community
 * itself runs. Each resource's `url` can be a bare domain or a full URL; either way this reduces
 * it to a hostname, which is what Tavily's includeDomains expects. Never throws — including on a
 * malformed conversationId — so a lookup failure just means no domain scoping, not a broken turn.
 */
async function getSearchDomainResources(conversationId: string): Promise<SearchDomainResource[]> {
  try {
    const conversation = await Conversation.findById(conversationId)
      .select('resources.type resources.url resources.description')
      .lean()
    return (conversation?.resources ?? [])
      .filter((r) => r.type === 'searchDomain' && r.url)
      .map((r) => ({ hostname: hostnameOf(r.url!), description: r.description }))
  } catch (err) {
    logger.warn(`webSearch: failed to look up searchDomain resources for conversation ${conversationId}: ${err}`)
    return []
  }
}

/**
 * The includeDomains sentence to append to any web_search usage block, when this conversation has
 * `searchDomain`-type resources configured. Shared between communityAssistant's registry-driven
 * buildWebSearchPrompt below and eventAssistant's own bespoke web-search rules
 * (buildEventAssistantToolSystemPrompt.ts), which has a hardcoded usage block rather than going
 * through the tool registry's prompt builders. Returns '' when there's nothing to add.
 */
export async function buildSearchDomainGuidance(conversationId?: string): Promise<string> {
  const domainResources = conversationId ? await getSearchDomainResources(conversationId) : []
  if (domainResources.length === 0) return ''

  return ` This conversation has designated site(s) especially relevant here: ${domainResources
    .map((d) => `${d.hostname}${d.description ? ` (${d.description})` : ''}`)
    .join(
      ', '
    )}. When a question is clearly about what one of these covers, pass its hostname as \`includeDomains\` to search just it — otherwise omit \`includeDomains\` for a wide-open search.`
}

/**
 * System prompt guidance for web_search. Frames it as a last resort after other tools, and — when
 * this conversation has `searchDomain`-type resources configured — tells the model it can scope a
 * search to just those via includeDomains, without losing the ability to search the open web for
 * anything else.
 */
export async function buildWebSearchPrompt(context?: { activeConversationId?: unknown }): Promise<string> {
  const conversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  const domainGuidance = await buildSearchDomainGuidance(conversationId)

  return `**Web search:**
Use \`web_search\` for general knowledge, current events, or anything the other available tools can't answer. Prefer other tools when the question clearly falls within their scope; for everything else, go to web search without exhausting irrelevant tools first. Cite sources inline — never state a fact from search results without attribution. Don't suggest the user check an external site without having searched it yourself first.${domainGuidance}`
}
