import verify from '../helpers/verify.js'
import { defaultLLMModel, defaultLLMPlatform } from '../helpers/getModelChat.js'
import Conversation from '../../models/conversation.model.js'
import { getConversationType } from '../../conversations/index.js'
import missingRequirements from '../../services/eventSetup/missingRequirements.js'
import emailService from '../../services/email.service.js'
import type { ConversationEvent, IAgent, IChannel } from '../../types/index.types.js'

// A literal ']' (or an unmatched '[') inside markdown link text closes the link early and
// corrupts everything after it — escape both so untrusted text (a conversation name, an event
// link's label) can't break the syntax it's being interpolated into.
function escapeLinkText(text: string): string {
  return text.replace(/[[\]]/g, '\\$&')
}

/* This agent only ever posts to its one dedicated 'chat' channel (see conversations/admin.ts) —
   never a DM. Broadcasting to the whole conversation.channels array unfiltered used to fail
   authChannels' direct-channel participant check whenever the host conversation picked up a
   direct channel too (this agent is never a participant in a human's DM), losing the
   notification entirely. Selecting by name instead means anything else that ever ends up on this
   conversation's channel list can't affect these notifications either way. */
function broadcastChannels(channels: IChannel[]): IChannel[] {
  return channels.filter((c) => c.name === 'chat')
}

/* Shared by handleConversationCreated and handleConversationStartingSoon below — both post
   essentially the same links/missing-requirements/resources summary, just with a different
   leading header line. `conversation` is the lean projection both handlers fetch (see either
   handler's own .select() for the exact fields this reads). */
function buildEventSummaryLines(conversation, headerLine: string): string[] {
  const conversationType = conversation.conversationType ? getConversationType(conversation.conversationType) : undefined
  const missing = missingRequirements(conversation, conversationType)
  const owner = conversation.owner as { username?: string; email?: string } | undefined
  const organizer = owner?.username || owner?.email || 'Unknown'

  const links = Object.values(conversation.eventLinks ?? {}).flatMap((platformLinks) =>
    Object.values(
      platformLinks as Record<string, { label: string; url: string; shortUrl?: string; description?: string }>
    ).map((link) => ({ label: link.label, url: link.shortUrl ?? link.url, description: link.description }))
  )

  const resourceCount = (conversation.resources ?? []).length
  const adminUrl = emailService.eventPageUrl(conversation)

  return [
    headerLine,
    missing.length > 0 && `Missing before this can run: ${missing.join(', ')}.`,
    resourceCount === 0 && `No background resources uploaded yet — [edit the event](${adminUrl}) to add any you want used.`,
    `organizer: ${organizer}`,
    links.length > 0 &&
      links
        .map((link) => `- [${escapeLinkText(link.label)}](${link.url})${link.description ? ` (${link.description})` : ''}`)
        .join('\n')
  ].filter((line): line is string => Boolean(line))
}

async function handleConversationCreated(this: IAgent, evt: ConversationEvent) {
  /* Projected, not the whole document: the post('findOne') hook in conversation.model.ts calls
     doc.populate('agents') when enableAgents is true, which crashes on a lean result (no
     .populate method) — excluding the field from the select keeps it falsy on doc, same as every
     other lean() read of this model. */
  const conversation = await Conversation.findById(evt.conversationId)
    .select('name conversationType draft owner eventLinks resources topic properties')
    .populate('owner', 'username email')
    .lean()
  if (!conversation) return []

  const adminUrl = emailService.eventPageUrl(conversation)

  // Plain markdown text (converted to Slack mrkdwn generically by the adapter's sendMessage, same
  // as every other agent's text response) rather than a Block Kit card — nothing here needs
  // interactivity, and no renderData is ever read by anything but the card it would have built.
  const headerEmoji = conversation.draft ? ':memo:' : ':white_check_mark:'
  const lines = buildEventSummaryLines(
    conversation,
    `${headerEmoji} **[${escapeLinkText(conversation.name)}](${adminUrl})** was just created${
      conversation.draft ? ' (draft)' : ''
    }.`
  )

  return [
    {
      visible: true,
      message: lines.join('\n\n'),
      messageType: 'text' as const,
      channels: broadcastChannels(this.conversation.channels)
    }
  ]
}

/* Fires once, ~1 hour before a scheduled event's start (see
   conversation.service/index.ts's scheduleConversationStartingSoon and
   jobs/handlers/conversation.ts's conversationStartingSoon handler) — independent of the
   pregame-feature-gated conversationWindowOpened/Countdown events. Deliberately not gated on
   conversation.draft: an incomplete draft about to start is exactly the case this reminder exists
   for, same as handleConversationCreated's own missing-requirements nudge above. */
async function handleConversationStartingSoon(this: IAgent, evt: ConversationEvent) {
  const conversation = await Conversation.findById(evt.conversationId)
    .select('name conversationType draft owner eventLinks resources topic properties')
    .populate('owner', 'username email')
    .lean()
  if (!conversation) return []

  const adminUrl = emailService.eventPageUrl(conversation)
  const lines = buildEventSummaryLines(
    conversation,
    `⏰ **[${escapeLinkText(conversation.name)}](${adminUrl})** starts in about an hour${
      conversation.draft ? ' (still a draft!)' : ''
    }.`
  )

  return [
    {
      visible: true,
      message: lines.join('\n\n'),
      messageType: 'text' as const,
      channels: broadcastChannels(this.conversation.channels)
    }
  ]
}

/* Public topics only — capabilities.ts grants conversationStopped via allPublicTopics, so a
   private event's job never reaches here, but a conversation can go public-to-private or vice
   versa after creation; re-deriving privacy here would need a topic fetch this handler otherwise
   has no reason to make, and the dispatcher's own grant is the source of truth for who gets
   notified, not a second opinion inside the handler (see agent.ts's own git history for why that
   duplicated check was removed). */
async function handleConversationStopped(this: IAgent, evt: ConversationEvent) {
  const conversation = await Conversation.findById(evt.conversationId)
    .select('name conversationType postEventAnalysis.summary')
    .lean()
  if (!conversation?.postEventAnalysis?.summary) return []

  const adminUrl = emailService.eventPageUrl(conversation)

  return [
    {
      visible: true,
      message: `:tada: **[${escapeLinkText(conversation.name)}](${adminUrl})** just wrapped up:\n\n${
        conversation.postEventAnalysis.summary
      }`,
      messageType: 'text' as const,
      channels: broadcastChannels(this.conversation.channels)
    }
  ]
}

const LIFECYCLE_HANDLERS = {
  conversationCreated: handleConversationCreated,
  conversationStopped: handleConversationStopped,
  conversationStartingSoon: handleConversationStartingSoon
  // future admin lifecycle reactions add a case here, not a new agent.
}

export default verify({
  name: 'Admin',
  description:
    'Posts internal notifications about conversation lifecycle events (currently: a conversation being ' +
    'created, including drafts, a scheduled event starting within the hour, and a public event ending) ' +
    'to a dedicated admin Slack channel.',
  priority: 100,
  maxTokens: undefined,
  defaultTriggers: {},
  llmTemplateVars: undefined,
  defaultLLMTemplates: undefined,
  defaultLLMPlatform,
  defaultLLMModel,
  ragCollectionName: undefined,

  async start() {
    return true
  },

  async stop() {
    return true
  },

  async onConversationEvent(evt: ConversationEvent) {
    const handler = LIFECYCLE_HANDLERS[evt.type as keyof typeof LIFECYCLE_HANDLERS]
    return handler ? handler.call(this, evt) : []
  }
})
