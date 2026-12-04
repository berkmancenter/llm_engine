/*
 * NextSpace's own client-facing URLs for an event. These paths are NextSpace's own routing
 * convention, hardcoded here rather than configurable: a frontend with different routing isn't
 * "NextSpace with different paths," it's a different Platform module (see types.ts) with its own
 * buildEventLinks. Participant, presentation, and moderator links open by channel passcode
 * without sign-in; the event page link goes through the (admin) login screen.
 */
import config from '../config/config.js'
import { TRANSCRIPT_CHANNEL, CHAT_CHANNEL, MODERATOR_CHANNEL, PREGAME_CHANNEL } from '../types/index.types.js'
import { EventLink, LinkableConversation } from './types.js'

const PARTICIPANT_PATH = '/assistant/'
const MODERATOR_PATH = '/moderator/'
const PRESENTATION_PATH = '/present/'

const conversationId = (conversation: LinkableConversation): string =>
  conversation.id ?? (typeof conversation._id === 'string' ? conversation._id : conversation._id?.toString() ?? '')

const passcodeFor = (conversation: LinkableConversation, channelName: string): string | undefined =>
  conversation.channels?.find((channel) => channel.name === channelName)?.passcode ?? undefined

/**
 * `conversationId` plus a repeated `channel=<name>,<passcode>`: the shape utils/channelParams.ts
 * parses on the way back in, so change both together. A channel with no passcode is dropped,
 * because its name alone grants no access and would only imply otherwise.
 */
const channelParams = (conversation: LinkableConversation, channelNames: string[]): URLSearchParams => {
  const params = new URLSearchParams({ conversationId: conversationId(conversation) })
  for (const name of channelNames) {
    const passcode = passcodeFor(conversation, name)
    if (passcode) params.append('channel', `${name},${passcode}`)
  }
  return params
}

const PARTICIPANT_CHANNELS = [TRANSCRIPT_CHANNEL, CHAT_CHANNEL, PREGAME_CHANNEL]

/** Safe to share with everyone invited to the meeting: carries no moderator passcode. */
const participantUrl = (conversation: LinkableConversation) =>
  `${config.nextspaceUrl}${PARTICIPANT_PATH}?${channelParams(conversation, PARTICIPANT_CHANNELS)}`

/** The participant view enlarged for a projector or shared screen; same channels, same passcodes. */
const presentationUrl = (conversation: LinkableConversation) =>
  `${config.nextspaceUrl}${PRESENTATION_PATH}?${channelParams(conversation, PARTICIPANT_CHANNELS)}`

/** Undefined without a moderator passcode (moderator support off) — a link missing its token
    would render but silently fail, which is worse than no link at all. */
const moderatorUrl = (conversation: LinkableConversation) => {
  if (!passcodeFor(conversation, MODERATOR_CHANNEL)) return undefined
  return `${config.nextspaceUrl}${MODERATOR_PATH}?${channelParams(conversation, [MODERATOR_CHANNEL, TRANSCRIPT_CHANNEL])}`
}

/**
 * The current participant/presentation/moderator links for a conversation, labeled for display.
 * Not gated on scheduledTime — unlike buildEventLinks below, this is for a caller (the on-demand
 * confirmation email, zoom.ts's poll link) that wants whatever's current regardless of whether
 * the links are also being persisted/shortened.
 */
function eventLinks(conversation: LinkableConversation): Record<string, EventLink> {
  const moderator = moderatorUrl(conversation)
  return {
    // Moderator first (when present) — the most sensitive link, and where it's always shown in
    // the on-demand confirmation email; object key order is what Object.values() iterates there.
    ...(moderator && { moderator: { url: moderator, label: 'Moderator link', description: 'keep this one private' } }),
    participant: { url: participantUrl(conversation), label: 'Participant link', description: 'share with anyone joining' },
    presentation: {
      url: presentationUrl(conversation),
      label: 'Presentation link',
      description: 'open on the shared screen'
    }
  }
}

/* Only when there's something scheduled worth distributing in advance — a join-now event starts
   immediately with nothing to share ahead of time. NextSpace's own call: another platform might
   reasonably have no such restriction, so this stays local rather than in the generic orchestrator. */
function buildEventLinks(conversation: LinkableConversation): Record<string, EventLink> | undefined {
  if (!conversation.scheduledTime) return undefined
  return eventLinks(conversation)
}

/** Where the organizer confirms and edits the event. Unlike the others, this requires an
    account: it routes through the (admin) login screen and lands on the admin view afterwards. */
function eventPageUrl(conversation: LinkableConversation): string {
  return `${config.adminAppHost}/login?redirectTo=/admin/${conversation.conversationType}/view/${conversationId(
    conversation
  )}`
}

const nextspace = { name: 'nextspace', buildEventLinks, eventLinks, eventPageUrl }

export default nextspace
