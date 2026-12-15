import { AgentCapabilities } from '../../types/index.types.js'

/**
 * Admin reads every conversationCreated event system-wide — including a brand-new draft with no
 * topic yet — so it can post a creation summary to one fixed internal Slack channel regardless of
 * which community or topic (if any) the conversation belongs to. allTopics, not
 * allPublicTopics/topicIds-scoped: allPublicTopics requires scope.topicIsPrivate !== true, which
 * can't be evaluated for a conversation with no topic at all.
 *
 * It also reads conversationStopped, but only across PUBLIC topics (allPublicTopics, same grant
 * communityAssistant uses for its own event-ended announcement) — a private event's summary stays
 * private to its own community, same as every other post-event agent (see numberCruncher's
 * capabilities comment).
 */
export default function (): AgentCapabilities {
  return {
    read: [
      // Scoped to conversationCreated: onConversationEvent only ever acts on these event types, so
      // an unrestricted grant would still let agentDispatcher schedule (and trace) a job for every
      // other event type too, each one immediately no-op'd by the handler's own early return.
      // Widen these lists as onConversationEvent grows more cases.
      { type: 'allTopics' as const, events: ['conversationCreated'] },
      { type: 'allPublicTopics' as const, events: ['conversationStopped'] }
    ],
    write: [{ type: 'ownConversation' as const }]
  }
}
