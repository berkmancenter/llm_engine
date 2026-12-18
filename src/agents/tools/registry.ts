import type { StructuredToolInterface } from '@langchain/core/tools'
import logger from '../../config/logger.js'
import { webSearchTool, buildWebSearchPrompt } from './webSearch.js'
import { searchSemanticScholarTool, getSemanticScholarRecommendationsTool } from './semanticScholar.js'
import createEventHistoryTools, { TopicRef, buildEventHistoryToolsPrompt } from './eventHistory.js'
import Topic from '../../models/topic.model.js'
import { bkcArchiveWikiTools, buildArchiveWikiToolsPrompt } from './bkcArchiveWiki.js'
import createMemberBioTools, { buildMemberBioToolsPrompt } from './memberBios.js'
import createResourceSearchTools, { buildResourceSearchToolsPrompt } from './resourceSearch.js'
import createOpenThreadsTools from './openThreads.js'
import createLiveSpreadsheetTools, { buildLiveSpreadsheetToolPrompt } from './liveSpreadsheet.js'
import createLivePageTools, { buildLivePageToolPrompt } from './livePage.js'

/**
 * A factory that returns one or more LangChain tools, optionally async.
 * Factories receive an optional context object so tools that need runtime data
 * (e.g. eventHistory tools need topic IDs) can be created dynamically.
 */
type ToolContext = Record<string, unknown>
type ToolFactory = (
  context?: ToolContext
) =>
  | StructuredToolInterface[]
  | StructuredToolInterface
  | Promise<StructuredToolInterface[]>
  | Promise<StructuredToolInterface>

type ToolPromptBuilder = (context?: ToolContext) => string | null | Promise<string | null>

const factories = new Map<string, ToolFactory>()
const promptBuilders = new Map<string, ToolPromptBuilder>()

/**
 * Register a tool factory under a given name.
 * Call at module init time — idempotent (last-write wins).
 */
export function registerTool(name: string, factory: ToolFactory): void {
  factories.set(name, factory)
}

/**
 * Register a system-prompt guidance builder for a tool.
 * The builder receives the same context object as the tool factory.
 * Return null to suppress the section (e.g. when the tool is not configured).
 */
export function registerToolPrompt(name: string, builder: ToolPromptBuilder): void {
  promptBuilders.set(name, builder)
}

/**
 * Assemble system-prompt guidance for a list of tool names.
 * Sections are separated by a blank line. Unknown names are silently skipped.
 */
export async function buildToolsGuidance(names: string[], context?: ToolContext): Promise<string> {
  const sections: string[] = []
  for (const name of names) {
    const builder = promptBuilders.get(name)
    if (!builder) continue
    const result = await Promise.resolve(builder(context))
    if (result) sections.push(result)
  }
  return sections.length > 0 ? `${sections.join('\n\n')}\n\n` : ''
}

/**
 * Resolve an array of tool names into LangChain tool instances.
 * Unknown names are logged as warnings and skipped.
 *
 * Deduplicates by the resolved tool's own `.name` — some registry keys are intentional
 * aliases for the same underlying tool object (e.g. `tavily_search` -> `web_search`),
 * and requesting both would otherwise bind the identical schema twice. Anthropic's
 * cache-eligible prefix is `tools` + `system` combined, so a duplicated schema isn't
 * just wasted tokens on every call, it's wasted tokens on every CACHED call too.
 */
export async function getTools(names: string[], context?: ToolContext): Promise<StructuredToolInterface[]> {
  const tools: StructuredToolInterface[] = []
  const seenNames = new Set<string>()
  for (const name of names) {
    const factory = factories.get(name)
    if (!factory) {
      logger.warn(`Tool registry: unknown tool "${name}" — skipping`)
      continue
    }
    const result = await Promise.resolve(factory(context))
    const resolved = Array.isArray(result) ? result : [result]
    for (const tool of resolved) {
      if (seenNames.has(tool.name)) continue
      seenNames.add(tool.name)
      tools.push(tool)
    }
  }
  return tools
}

/**
 * List all registered tool names (useful for diagnostics).
 */
export function listRegisteredTools(): string[] {
  return Array.from(factories.keys())
}

// ---------------------------------------------------------------------------
// Built-in registrations
// ---------------------------------------------------------------------------

registerTool('tavily_search', () => webSearchTool)
registerTool('web_search', () => webSearchTool)
registerToolPrompt('web_search', (context) => buildWebSearchPrompt(context))
registerTool('search_semantic_scholar', () => searchSemanticScholarTool)
registerTool('get_semantic_scholar_recommendations', () => getSemanticScholarRecommendationsTool)

registerTool('bkc_archive_wiki', () => bkcArchiveWikiTools)
registerToolPrompt('bkc_archive_wiki', () => (bkcArchiveWikiTools.length > 0 ? buildArchiveWikiToolsPrompt() : null))

// Event history tools load topics from DB at request time.
// Accepts topicIds (string[]) for scoped access, falling back to pre-resolved topics for
// callers (e.g. eventAssistant) that still pass them directly.
registerTool('event_history', async (context) => {
  const topicIds = context?.topicIds
  let topics: TopicRef[] | undefined = Array.isArray(context?.topics) ? (context.topics as TopicRef[]) : undefined

  if (Array.isArray(topicIds) && topicIds.every((id) => typeof id === 'string')) {
    const ids = topicIds as string[]
    const docs =
      ids.length > 0
        ? await Topic.find({ _id: { $in: ids } })
            .select('_id name description')
            .lean()
        : await Topic.find({ private: false, isDeleted: false }).select('_id name description').lean()
    topics = docs.map((t) => ({ id: t._id.toString(), name: t.name, description: t.description }))
  }

  if (!topics || topics.length === 0) {
    logger.warn('Tool registry: event_history requested but no topics could be resolved from context')
    return []
  }
  const activeConversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  return createEventHistoryTools(topics, { activeConversationId })
})
registerToolPrompt('event_history', async (context) => {
  const topicIds = Array.isArray(context?.topicIds) ? (context.topicIds as string[]) : []
  return buildEventHistoryToolsPrompt(false, topicIds)
})

// Member bio search loads its per-conversation collection at request time from the active
// conversation — there's no cross-room roster to scope, unlike event_history's topics.
registerTool('member_bios', (context) => {
  const conversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  if (!conversationId) {
    logger.warn('Tool registry: member_bios requested but no activeConversationId in context')
    return []
  }
  return createMemberBioTools({ conversationId })
})
registerToolPrompt('member_bios', () => buildMemberBioToolsPrompt())

registerTool('resource_search', (context) => {
  const conversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  if (!conversationId) {
    logger.warn('Tool registry: resource_search requested but no activeConversationId in context')
    return []
  }
  return createResourceSearchTools({ conversationId })
})
registerToolPrompt('resource_search', (context) => buildResourceSearchToolsPrompt(context))

// Reads this conversation's liveSheet/livePage-type resources on demand, fresh each call —
// resolves to no tool at all when the conversation has no matching resource. See
// agents/tools/liveSpreadsheet.ts and livePage.ts.
registerTool('read_spreadsheet', (context) => {
  const conversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  if (!conversationId) return []
  return createLiveSpreadsheetTools(conversationId)
})
registerToolPrompt('read_spreadsheet', (context) => {
  const conversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  return buildLiveSpreadsheetToolPrompt(conversationId)
})

registerTool('read_live_page', (context) => {
  const conversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  if (!conversationId) return []
  return createLivePageTools(conversationId)
})
registerToolPrompt('read_live_page', (context) => {
  const conversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  return buildLivePageToolPrompt(conversationId)
})

// Open threads each past conversation's stop-time extraction flagged as worth revisiting (see
// lifecycle.ts), falling back to a live equivalent over this conversation's own group chat
// history when no past conversation has any — pairs with event_history, which grounds a chosen
// one with a real transcript excerpt. Backs proactiveGroupAgent's resurface_past_discussion goal.
registerTool('open_threads', (context) => {
  const topicIds = Array.isArray(context?.topicIds) ? (context.topicIds as string[]) : []
  const activeConversationId = typeof context?.activeConversationId === 'string' ? context.activeConversationId : undefined
  if (topicIds.length === 0 && !activeConversationId) {
    logger.warn('Tool registry: open_threads requested but no topicIds or activeConversationId in context')
    return []
  }
  return createOpenThreadsTools({ topicIds, activeConversationId })
})
