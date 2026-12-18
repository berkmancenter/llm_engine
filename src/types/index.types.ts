import { z } from 'zod'

import mongoose from 'mongoose'
import type { HideContext } from '../utils/messageVisibility.js'
import type { EventLink } from '../platforms/types.js'

/* What a generated output (summary, artifact version, recap card) was built from, recorded when it is written.
   Absent on anything generated before this existed: treat that as "unknown", never as clean. Private on every
   model that stores it, like Message.hiddenByAdmin, so it never reaches a client. */
export interface GenerationProvenance {
  /* Every message the generator read, after hidden ones were left out. */
  sourceMessageIds: Array<mongoose.Types.ObjectId | string>
  /* Owners of those messages. */
  authorIds: Array<mongoose.Types.ObjectId | string>
  /* Which generator wrote it, e.g. 'conversationSummary'. */
  generator: string
  generatedAt: Date
  /* Fingerprint of the hidden set at generation time (see hiddenSetHash). */
  hiddenSetHash?: string
  /* Artifact versions only: the earlier version whose payload was merged in (topic graph). Its own provenance
     applies on top of this one's. */
  carriedForwardFrom?: mongoose.Types.ObjectId | string
  /* Recap cards: which messages each quote on the card came from, by position (e.g. 'spike:0', 'reception:1:spark'). */
  quoteSources?: Array<{ ref: string; messageIds: Array<mongoose.Types.ObjectId | string> }>
}

/* Everything an LLM extracts from a conversation once it stops, grouped so each new postEvent
   artifact (see costPhase: 'postEvent') is one more key here instead of another top-level field
   on Conversation. Each piece of content keeps its own provenance, since that describes what THAT
   extraction was built from, not the group as a whole. */
export interface PostEventAnalysis {
  summary?: string
  summaryProvenance?: GenerationProvenance
  /* Questions or ideas genuinely discussed in this meeting that could benefit from further
     discussion. */
  openThreads?: string[]
  openThreadsProvenance?: GenerationProvenance
}

/* The structured fields an Outlook invite's .ics attachment states outright, parsed by the email
   webhook with no LLM involved. uid identifies a recurring series (every instance shares one) and
   pairs with startDate to recognize an invite already handled. */
export interface ParsedInvite {
  uid?: string
  summary?: string
  description?: string
  location?: string
  startDate?: Date
  endDate?: Date
  organizer?: string // organizer email from the .ics ORGANIZER field, mailto: stripped
}

/* The trust boundary in one shape: `invite` is attacker-supplied .ics file content (anyone can put
   any UID or ORGANIZER in a raw .ics), while `fromAddress` is the envelope From that the email
   webhook actually received. Identity resolution keys off fromAddress; ORGANIZER is only ever
   compared against it. body is the email's plain-text body alongside the .ics attachment; the
   .ics fields still win on conflict, body only fills in what they leave out (see
   planner.service.ts's INVITE_SYSTEM_PROMPT). */
export interface InboundInvite {
  fromAddress: string
  invite: ParsedInvite
  body?: string
  /* The Reply-To header off the webhook payload, a header value and not body text, so it
     carries the same trust level as fromAddress. Used instead of fromAddress to resolve the
     organizer when fromAddress's domain is a configured relay (e.g. zoom.us) rather than the
     real sender — see resolveOrganizer in emailSetup.service.ts. */
  replyToAddress?: string
  /* True when Postmark's spam scan found DKIM_VALID_AU in X-Spam-Tests: the From domain itself
     signed the message, so From is not a forged header. The Reply-To relay fallback in
     resolveOrganizer only runs when this is true — fromAddress alone is trivially spoofable
     (anyone can claim From: no-reply@zoom.us), so trusting a sender-controlled Reply-To on an
     unverified From would let anyone impersonate any allowlisted organizer. */
  fromDomainSigned?: boolean
}

/* A plain inbound email with no .ics attachment (see emailSetup.service.ts's
   createConversationFromEmail). fromName is the sender's display name off the webhook payload
   (Postmark's FromName), used to name the event when there's no subject; messageId is Postmark's
   MessageID, the dedup key for this path since there's no invite UID to use instead. */
export interface InboundEmail {
  fromAddress: string
  fromName?: string
  subject?: string
  body?: string
  messageId?: string
  /* Same trust level and purpose as InboundInvite.replyToAddress — a webinar invite forwarded
     with no .ics attachment (e.g. a Zoom webinar email) takes this path instead of
     createConversationFromInvite, but can still arrive From a trusted relay domain, so the same
     Reply-To fallback in resolveOrganizer must be available here too. */
  replyToAddress?: string
  /* Same meaning as InboundInvite.fromDomainSigned — see resolveOrganizer in
     emailSetup.service.ts. */
  fromDomainSigned?: boolean
}

export interface PaginateResults<T> {
  results: Array<T>
  page: number
  limit: number
  totalPages: number
  totalResults: number
}

export interface IPseudonym {
  _id?: mongoose.Types.ObjectId
  token: string
  pseudonym: string
  active: boolean
  isDeleted: boolean
  conversations: string[]
  funFact?: string
  /* Marks this entry as a member's real name rather than a pseudonym. A real-name
     entry can never be activated or deleted (see userService.activatePseudonym /
     deletePseudonym) and is exempt from the 5-pseudonym cap. Immutable once set —
     see pseudonymSchema. */
  isRealName?: boolean
  /* Trimmed/whitespace-collapsed/lower-cased copy of `pseudonym`, set only on
     real-name entries, used to scope uniqueness per conversation without letting
     incidental case/whitespace differences create duplicate-looking roster rows. */
  normalizedPseudonym?: string
}

export interface IBaseUser {
  _id?: mongoose.Types.ObjectId
  activePseudonym?: IPseudonym
  __t?: string
}

export interface IUserPreferences {
  visualResponse?: boolean
}

export interface IUser {
  goodReputation?: boolean
  // null (distinct from undefined) is a deliberate "no role" value — see ensureSystemUsers,
  // which relies on it to bypass the schema's 'participant' default.
  role?: string | null
  systemAccount?: boolean
  password?: string
  email?: string
  username: string
  dataExportOptOut?: boolean
  pseudonyms: mongoose.Types.DocumentArray<IPseudonym>
  preferences?: IUserPreferences
  bio?: string
  interests?: string
}

export interface ITopic {
  _id?: mongoose.Types.ObjectId
  id?: string
  slug?: string
  name: string
  description?: string
  defaultSortAverage?: number
  followed?: boolean
  conversations: IConversation[]
  votingAllowed: boolean
  owner: IUser
  conversationCreationAllowed: boolean
  private: boolean
  passcode?: number
  /* Shared secret a client must present to read this topic's artifacts. Minted lazily on
     first artifact creation, so a topic that has never had one carries no key. Kept apart
     from `passcode` on purpose: that one unlocks a private topic itself, and an artifact
     link must never be able to clear it. See artifact.service.ts. */
  artifactPasscode?: string
  archivable: boolean
  archived?: boolean
  isDeleted?: boolean
  isArchiveNotified?: boolean
  archiveEmail?: string
  followers: IFollower[]
  latestMessageCreatedAt?: Date
  messageCount?: number
  conversationCount?: number
  // Marks a Topic we auto-created instead of the organizer, so we can find it again by owner +
  // source instead of by its (renamable) name. See findOrCreateEmailTopic in topic.service.ts.
  source?: 'email'
}

export interface Vote {
  owner?: IUser
  pseudonym?: string
  reason?: string
}

export interface PromptOption {
  value: string
  label: string
  description?: string
}

export interface MessagePrompt {
  type: 'multipleChoice' | 'singleChoice' | 'text' | 'number' | 'date' | 'custom'
  options?: PromptOption[]
  placeholder?: string
  validation?: {
    required?: boolean
    min?: number
    max?: number
    pattern?: string
  }
}

export interface IMessage {
  _id?: mongoose.Types.ObjectId
  owner?: IBaseUser
  body: string | Record<string, unknown>
  bodyType?: string
  source?: { type: string; id?: string; [key: string]: unknown }
  channels?: string[]
  conversation: IConversation
  fromAgent: boolean
  pause: number
  visible: boolean
  count?: number
  pseudonym: string
  pseudonymId: mongoose.Types.ObjectId
  active?: boolean
  isDeleted?: boolean
  upVotes: Vote[]
  downVotes: Vote[]
  parentMessage?: mongoose.Types.ObjectId
  answersPrompt?: mongoose.Types.ObjectId
  createdAt?: Date
  updatedAt?: Date
  replyCount?: number
  /* Admin-hidden (see utils/messageVisibility.ts). The raw flag never leaves the server; clients
     see `hidden: true` only where an admin is shown a message that others cannot see. */
  hiddenByAdmin?: boolean
  hidden?: boolean
  /* Not stored: filled from the author's current role on the way out, and only in a conversation
     with useRealNames. See withOwnerIsAdmin in message.service.ts. */
  ownerIsAdmin?: boolean
  prompt?: MessagePrompt
  /* Adapter-specific rich content (e.g. Slack Block Kit). Persisted so the
     Slack adapter can read it when forwarding the message to Slack's API.
     Kept as unknown[] to avoid platform-specific types in the shared model. */
  blocks?: unknown[]
  /* Neutral render instruction persisted alongside blocks. The Slack adapter
     renders responseKind + renderData into blocks when sending. */
  responseKind?: string
  renderData?: unknown
  /* The scalar metrics a curatedVibesSummary card was built from (one row for a single-event
     recap, several for a trend), quote-free like a stored snapshot. Never rendered to Slack;
     it lets a later thread reply answer a follow-up question from the same numbers rather than
     recomputing or refusing. */
  metricsContext?: unknown
  /* What a generated card (renderData) was built from. Absent on cards that predate it. */
  provenance?: GenerationProvenance
}

export interface IFollower {
  user: mongoose.Types.ObjectId
  conversation: mongoose.Types.ObjectId
  topic: mongoose.Types.ObjectId
}

// A conversation's membership roster, imported from a CSV (see member.service.ts).
// One record per conversation + email; the record exists before the person's account does,
// so userAccount stays unset until they first sign in.
export interface IConversationMembership {
  conversation: mongoose.Types.ObjectId
  email: string
  name: string
  bio?: string
  interests?: string
  inviteState: 'pending' | 'invited' | 'failed'
  inviteError?: string | null
  joined: boolean
  lastPublicResendAt?: Date | null
  status: 'active' | 'removed'
  userAccount?: mongoose.Types.ObjectId
  // Keyed by adapter type (e.g. 'slack', 'zoom') — stores the external platform's user ID
  // so incoming messages from adapters that identify users differently than by email can still
  // be routed to the right account.
  externalIds?: Record<string, string>
  introduced?: boolean
  createdAt?: Date
  updatedAt?: Date
}

export interface IAgentIntroduction {
  conversation: mongoose.Types.ObjectId
  user: mongoose.Types.ObjectId
  agent: mongoose.Types.ObjectId
  channel: string
  intros: Omit<AgentResponse<unknown>, 'channels'>[]
  createdAt?: Date
  updatedAt?: Date
}

// Later Unpacker modes and destinations are added to these lists, never renamed
export const UNPACK_MODES = ['lastMinute', 'passage'] as const
export type UnpackMode = (typeof UNPACK_MODES)[number]
export const UNPACK_DESTINATIONS = ['privateChat', 'groupChat'] as const
export type UnpackDestination = (typeof UNPACK_DESTINATIONS)[number]
export const UNPACK_REQUEST_STATUSES = ['previewed', 'sent'] as const
export type UnpackRequestStatus = (typeof UNPACK_REQUEST_STATUSES)[number]
export const UNPACK_EXPLANATION_STATUSES = ['generating', 'ready'] as const
export type UnpackExplanationStatus = (typeof UNPACK_EXPLANATION_STATUSES)[number]
export const UNPACK_GROUP_POST_STATUSES = ['posting', 'posted'] as const
export const UNPACK_VISUAL_TYPE = 'unpack_visual'
// Message bodies clients draw as Unpacker cards or inside them, so only the server may post them
export const UNPACK_CARD_TYPES = ['unpack_explanation', 'catch_up_summary', UNPACK_VISUAL_TYPE]
export type UnpackGroupPostStatus = (typeof UNPACK_GROUP_POST_STATUSES)[number]

// Offsets count UTF-16 code units (JavaScript string indexes) into each chunk's saved body
export interface UnpackRange {
  startMessageId: string
  startOffset: number
  endMessageId: string
  endOffset: number
}

export interface UnpackTranscriptChunk {
  _id: mongoose.Types.ObjectId
  body: string
  createdAt: Date
}

export interface UnpackPassage {
  key: string
  range: UnpackRange
  pieces: { chunk: UnpackTranscriptChunk; text: string }[]
  quote: string
}

export interface UnpackVisual {
  description: string
  altText: string
}

export interface UnpackVisualImage {
  data: string
  mimeType: string
  altText: string
}

export interface UnpackPassageSections {
  whatTheyreSaying: string
  whyItMatters: string
  headline: string
  visual: UnpackVisual | null
}

interface IUnpackStoredRange {
  startMessageId: mongoose.Types.ObjectId
  startOffset: number
  endMessageId: mongoose.Types.ObjectId
  endOffset: number
}

// Stores the user ID, never a pseudonym, since one user can hold several pseudonyms
export interface IUnpackRequest {
  conversation: mongoose.Types.ObjectId
  user: mongoose.Types.ObjectId
  mode: UnpackMode
  status: UnpackRequestStatus
  // Private Chat is added before posting, so it can wait here while the explanation is written; Group Chat after
  destinations: UnpackDestination[]
  chunkIds: mongoose.Types.ObjectId[]
  quote: string
  passageKey?: string
  explanation?: mongoose.Types.ObjectId
  range?: IUnpackStoredRange
  requestMessage?: mongoose.Types.ObjectId
  answerMessage?: mongoose.Types.ObjectId
  // When the participant pressed Send to Private Chat; a send after a failed explanation replaces it
  sentAt?: Date
  // Set with status `sent` before the card is saved, and removed once it is, so counts skip a post that may yet fail
  postingCard?: boolean
  createdAt?: Date
}

// One row per passage, shared by everyone who asks about it
export interface IUnpackPassageExplanation extends Partial<UnpackPassageSections> {
  _id: mongoose.Types.ObjectId
  conversation: mongoose.Types.ObjectId
  passageKey: string
  range?: IUnpackStoredRange
  chunkIds: mongoose.Types.ObjectId[]
  quote: string
  passage?: { start: Date; end: Date }
  status: UnpackExplanationStatus
  generatingSince?: Date
  contextUntil?: Date
  createdAt?: Date
  updatedAt?: Date
}

// Saved before the post, so a second post sharing any chunk is refused; `posting` until the post is saved
export interface IUnpackGroupPost {
  _id: mongoose.Types.ObjectId
  conversation: mongoose.Types.ObjectId
  // Lets a participant who shares their own card again get their own post back instead of alreadyPosted. The
  // assistant's own posts have none, since several people's asks led to them
  ask?: mongoose.Types.ObjectId
  chunkIds: mongoose.Types.ObjectId[]
  message: mongoose.Types.ObjectId
  status: UnpackGroupPostStatus
  createdAt?: Date
}

// A row the AI model has finished: the only kind a card or preview can be built from
export type ReadyUnpackPassageExplanation = IUnpackPassageExplanation &
  UnpackPassageSections & { status: 'ready'; range: IUnpackStoredRange; passage: { start: Date; end: Date } }

// A preview's explanation, as the UnpackPreview schema requires it, whether built from a saved row or a sent card
export interface UnpackAskerGroup {
  _id: mongoose.Types.ObjectId
  users: mongoose.Types.ObjectId[]
}

export interface UnpackAskCount {
  chunkId: string
  count: number
  youAsked: boolean
}

export type UnpackCountEvent = Pick<UnpackAskCount, 'chunkId' | 'count'>

export type UnpackGroupChatStatus = 'posted' | 'hidden'

export interface UnpackAskedPassage {
  chunkId: string
  createdAt: string
  text: string
  count: number
  groupChat: UnpackGroupChatStatus | null
}

export interface UnpackGroupPostEvent {
  chunkId: string
  status: UnpackGroupChatStatus | null
}

export interface UnpackPreviewExplanation {
  range: UnpackRange
  chunkIds: string[]
  passage: { start: string; end: string }
  quote: string
  whatTheyreSaying: string
  whyItMatters: string
  headline: string
  // Always empty: clients built before terms were dropped read its length, so it stays until they're gone
  terms: []
  visual: UnpackVisual | null
}

// What posting an Unpacker card needs: the event, its assistant, and the sender's Private Chat when already found
export interface UnpackEvent {
  conversation
  assistant
  senderPrivateChat?
}

export interface UnpackExplanation {
  type: 'unpack_explanation'
  mode: 'passage'
  destination: UnpackDestination
  chunkIds: string[]
  passage: { start: string; end: string }
  quote: string
  whatTheyreSaying: string
  whyItMatters: string
  headline?: string
  range?: UnpackRange
  // Always empty, like the preview's
  terms?: []
  // Set when a visual message linked to this card will follow, saying it was drawn or that drawing failed
  expectsVisual?: true
  // Only on Private Chat cards: when the participant pressed Send, which can be well before the card posted
  requestedAt?: string
  // Only on Group Chat posts: says who shared it, or why the assistant posted it
  footer?: string
  // Only on the assistant's own Group Chat posts: how many people had asked when it posted
  askCount?: number
  // Only on Private Chat cards, while a Group Chat post a moderator hid on its own covers part of the passage
  sharingDisabled?: boolean
  // Only on Private Chat cards: the result of the participant's latest share, so it survives a reload
  groupChatShare?: { status: 'sent'; messageId: string } | { status: 'alreadyPosted'; messageId: string; text: string }
  // plain-text copy for chat history and clients that can't render the card
  text: string
}

export const CATCH_UP_REFUSAL_REASONS = [
  'noTranscript',
  'noPassagesSent',
  'rateLimited',
  'chunkNotInTranscript',
  'passageTooLong',
  'unpackFailed'
] as const
export type CatchUpRefusalReason = (typeof CATCH_UP_REFUSAL_REASONS)[number]

export interface CatchUpSummarySections {
  inShort: string
  whatTheyCovered: string[]
  // Null unless the speaker announced what's next; the prompt forbids guessing
  comingUp: string | null
}

export interface CatchUpSummary extends CatchUpSummarySections {
  type: 'catch_up_summary'
  requestMessage: string
  chunkIds: string[]
  passage: { start: string; end: string }
  // The newest passage ended over a minute before the request, so the summary covers older speech
  earlierSpeech: boolean
  text: string
}

export interface CatchUpRefused {
  type: 'catch_up_refused'
  requestMessage: string
  reason: CatchUpRefusalReason
  text: string
}

export interface CatchUpCardOptions {
  candidates: UnpackTranscriptChunk[]
  latestEnd: Date | null
  askedAt: Date
  channels: IChannel[]
  request: { mode: 'lastMinute'; destination: 'privateChat' }
}

// One row per minted invite link (see invite.service.ts). Only hashes of the token and
// nonce are stored; the raw values exist nowhere but the email and the recipient's browser.
export interface IMemberInvite {
  membership: mongoose.Types.ObjectId
  tokenHash: string
  expiresAt: Date
  consumedAt?: Date | null
  invalidatedAt?: Date | null
  nonceHash?: string | null
  nonceExpiresAt?: Date | null
  createdAt?: Date
  updatedAt?: Date
}

// One row per minted organizer-confirmation link (see organizerConfirmation.service.ts), the
// gate a relayed invite's resolved organizer must click through before the conversation can
// ever leave draft (see isConversationDraft's pendingOrganizerConfirmation check). Same shape as
// IMemberInvite and for the same reasons: only hashes stored, a nonce split so a mail scanner's
// GET pre-fetch can't burn the token in place of a real click.
export interface IOrganizerConfirmation {
  conversation: mongoose.Types.ObjectId
  tokenHash: string
  expiresAt: Date
  consumedAt?: Date | null
  invalidatedAt?: Date | null
  nonceHash?: string | null
  nonceExpiresAt?: Date | null
  createdAt?: Date
  updatedAt?: Date
}

// Every conversation type that records a live transcript stores it in a channel with this name
export const TRANSCRIPT_CHANNEL = 'transcript' as const
/* Live here (a leaf module), not in eventAssistant.ts: these describe channels eventAssistant
   declares, but they're used far beyond it (zoom.ts, nextspace.ts, transcript.service.ts, ...),
   and a leaf-level consumer needs to reference them without importing conversations/ back
   through adapters/, which risks a circular import. */
export const PARTICIPANT_CHANNEL = 'participant' as const
export const MODERATOR_CHANNEL = 'moderator' as const
export const CHAT_CHANNEL = 'chat' as const
export const IMAGE_GEN_CHANNEL = 'image-gen' as const
export const PREGAME_CHANNEL = 'pregame' as const

export const ChannelZodSchema = z.object({
  name: z.string(),
  passcode: z.string().nullable(),
  direct: z.boolean(),
  participants: z.array(z.any()).optional()
})

export enum Direction {
  INCOMING = 'incoming',
  OUTGOING = 'outgoing',
  BOTH = 'both'
}

export interface IChannel {
  _id?: mongoose.Types.ObjectId
  name: string
  passcode: string | null
  direct: boolean
  participants?: IBaseUser[]
}

/* One `channel=<name>,<passcode>` pair off a request's query string. The passcode is optional
   because a channel configured without one is opened by name alone. */
export interface ChannelCredential {
  name: string
  passcode?: string
}

export interface AdapterChannelConfig {
  direct?: boolean
  agent?: mongoose.Types.ObjectId | string
  name?: string
  direction: Direction
  config?: Record<string, unknown>
  users?: string
}

export interface IAdapter {
  _id?: mongoose.Types.ObjectId
  type: string
  config: Record<string, unknown>
  conversation: IConversation
  active: boolean
  audioChannels?: AdapterChannelConfig[]
  chatChannels?: AdapterChannelConfig[]
  dmChannels?: AdapterChannelConfig[]
}

export type ExperimentAgent =
  | { agent: IAgent; agentType?: never; experimentValues?: Record<string, unknown> }
  | { agentType: string; agent?: IAgent; experimentValues?: Record<string, unknown> }

export interface IExperiment {
  name: string
  description?: string
  baseConversation: IConversation
  createdBy: IUser
  createdAt: Date
  status: 'running' | 'completed' | 'failed' | 'not started'
  agents?: ExperimentAgent[]
  resultConversation?: IConversation
  executedAt?: Date
}

/* Names a real validator (see conversations/propertyFormats.ts), not a regex, so security rules
   like the Zoom-host check parse the value rather than pattern-match it. Extend the union and add
   the matching validator together. */
export type PropertyFormat = 'zoomUrl'

/* Names a real async resolver (see conversations/propertyResolvers.ts) that rewrites a property's
   submitted value before anything else reads it — format validation included, since a resolver
   can exist precisely to fix a value that would otherwise fail one (e.g. a short link standing in
   for the URL it redirects to). */
export type PropertyResolver = 'shortLink'

export interface ConfigProperty {
  name: string
  as?: string // destination key (supports dot notation for nesting); defaults to name
  required: boolean
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'enum'
  label?: string
  default?: string | number | boolean | object
  description?: string
  options?: Array<object>
  validationKeys?: string[]
  itemKey?: string
  schema?: Array<object>
  format?: PropertyFormat // extra validation beyond `type`, run on create and for draft status
  resolve?: PropertyResolver // rewrite the submitted value before validation/templating sees it
  showForPlatforms?: string[] // only show this property when the conversation is on one of these platforms
}

export interface PropertyRef {
  $ref: string // dot-notation path into resolved properties (including feature sub-objects)
  as?: string // destination key in agent params (supports dot notation for nesting); defaults to last segment of $ref
}

export type PropertyBinding = ConfigProperty | PropertyRef

export interface ChannelConfig {
  name: string
  passcode?: string | null
  direct?: boolean
}

export interface AgentConfig {
  name: string
  properties?: PropertyBinding[]
}

export interface FeatureAgentConfig {
  name: string // agent type name
  properties?: PropertyBinding[] // wiring from resolved properties into agent config
}

/**
 * A feature instance stored on a conversation document.
 *
 * `enabled` is tri-state:
 *   true      = organizer turned this on
 *   false     = organizer turned this off
 *   undefined = conversation predates this feature; falls back to FeatureConfig.default
 *
 * New records should always set `enabled` explicitly. A missing `enabled` field
 * just means the record was written before this field existed.
 */
export interface Feature {
  name: string
  enabled?: boolean
  config?: Record<string, unknown>
}

export interface FeatureHolder {
  conversationType?: string
  features?: Feature[]
}

export interface FeatureConfig {
  name: string
  label: string
  description?: string
  agents: FeatureAgentConfig[]
  default: boolean
  properties?: ConfigProperty[]
  // Which platform area this feature belongs to. Omitting it is a compile error.
  category: 'assistant' | 'group-chat' | 'transcript' | 'resources'
  // Slash command without the leading slash (e.g. "mindmap"). Omit for passive features.
  slashCommand?: string
  // Setup instruction (e.g. how to enable the feature).
  prerequisite?: string
  // Whether the participant can control this feature (toggle or slash command). false = runs automatically.
  userControlled: boolean
  // Agent type that replies to participants who use this feature, for features that answer in its Private Chat
  respondingAgent?: string
  // Present in /features responses. Absent in static type definitions.
  enabled?: boolean
}

export interface PlatformConfig {
  name: string
  label?: string
  /** Plain-language description of this platform, injected into agent system prompts at runtime. */
  description?: string
}

export interface AdapterConfig {
  type: string
  config?: Record<string, unknown>
  audioChannels?: AdapterChannelConfig[]
  chatChannels?: AdapterChannelConfig[]
  dmChannels?: AdapterChannelConfig[]
}

export interface ConversationType {
  name: string
  label?: string
  description: string
  platforms: PlatformConfig[]
  properties: ConfigProperty[]
  features?: FeatureConfig[]
  agents?: AgentConfig[]
  // $ref/as entries resolved the same way an agent's own `properties` are, but landing
  // directly on the created conversation document instead of an agent's agentConfig.
  propertyBindings?: PropertyBinding[]
  channels?: ChannelConfig[]
  enableDMs?: string[]
  adapters?: Record<string, AdapterConfig>
  /* Default for a conversation of this type's own useRealNames flag (see IConversation),
     applied at creation only — see conversation.service/index.ts's createConversation. A
     caller can still override it explicitly in the create body; this is just the type's
     fallback when they don't. */
  useRealNames?: boolean
  enforceMembership?: boolean
  /* Marks a conversation type whose channel exists to operate the system rather than to
     host a discussion — the ops bots' own Slack channels. Reporting that runs over "every
     conversation" excludes these, so a report doesn't end up describing the channel it is
     posting into. Unset means a normal conversation: anything not explicitly flagged is
     included, so a custom or injected type (see setConversationTypes) is reported on by
     default rather than silently skipped. */
  adminChannel?: boolean
}

export interface Profile {
  name: string
  bio?: string
  alternateName?: string
}

export interface ITranscript {
  vectorStore?: {
    embeddingsPlatform: string
    embeddingsModelName: string
  }
  status: 'active' | 'paused' | 'stopped' | 'deleted'
}

export interface Resource {
  _id?: mongoose.Types.ObjectId
  source: 'speaker' | 'ai'
  category: 'required' | 'referenced' | 'suggested'
  // 'static' (the default) is fetched once and embedded for search_resources; 'liveSheet' and
  // 'livePage' are fetched fresh on every tool call instead (read_spreadsheet/read_live_page);
  // 'searchDomain' scopes web_search's includeDomains rather than being fetched at all. May be
  // absent on a resource saved before this field existed and read back via .lean() — treat a
  // missing value the same as 'static'.
  type?: 'static' | 'liveSheet' | 'livePage' | 'searchDomain'
  title: string
  authors?: string[]
  year?: string
  url?: string
  fileName?: string // on-disk name; an uploaded PDF (*.pdf) or a cached URL fetch (*.url.txt) (private — stripped from API responses)
  hasPdf?: boolean // derived from fileName's extension; true only when a PDF is attached
  citation?: string // full formatted citation
  description?: string // creator-provided relevance note
  summary?: string // AI-generated; populated async for required readings
  relevanceReason?: string // librarian one-liner
  participantVisible: boolean
  addedAt?: Date
}

/* Organizer-authored, exact-wording event content to be displayed in full, rather than retrieved by relevance. See
   src/models/schemas/announcement.schema.ts and src/agents/helpers/voiceDirectives.ts. */
export interface Announcement {
  _id?: mongoose.Types.ObjectId
  name: string // short label, spoken to trigger it, e.g. "kudos"
  title?: string // optional organizer-facing display label
  body: string
  createdAt?: Date
  updatedAt?: Date
  // Schema method (see announcement.schema.ts) — splits `body` into read-aloud segments.
  // Declared here since Announcement describes the hydrated subdocument shape wherever it's
  // accessed (e.g. conversation.announcements), not just data.
  segments(): string[]
}

export interface TriggerCondition {
  scope: 'event' | 'participant'
  condition: string
}

export interface ConversationGoal {
  id: string
  label: string
  description: string
  channel: 'groupChat' | 'dm'
  silenceCompatible?: boolean
  triggers: {
    conditions: TriggerCondition[]
    participantRequirements?: { minMessageCount?: number }
    minConfidence: number
  }
  guardrails: string[]
  outputContract: {
    format: 'text' | 'poll'
    pollConfig?: PollConfig
    pollInstructions?: string
  }
  examples: string[]
  /* Named tools (see src/agents/tools/registry.ts) this goal needs available to make its own
     decision — resolved generically by runInterventionAnalysis, not special-cased per goal. A
     goal chosen without the agent loop actually invoking one of these is treated as ungrounded
     and discarded, the same as any other decline. */
  tools?: string[]
}

export interface ConversationContext {
  conversationType?: string
  purpose?: string
  // Why this conversation, why now — the motivation/occasion behind holding it.
  rationale?: string
  // The central question(s) the session is wrestling with.
  centralQuestions?: string[]
  // Known tensions or disagreements worth surfacing, rather than glossing over.
  knownTensions?: string[]
  scope?: {
    inScope?: string[]
    outOfScope?: string[]
  }
  // What the organizer hopes people leave with.
  desiredTakeaway?: string
  audience?: {
    expertiseLevel?: 'beginner' | 'mixed' | 'expert'
    assumedBackgroundKnowledge?: 'low' | 'lowToMedium' | 'medium' | 'high'
    type?: string[]
    description?: string
  }
  contentSensitivity?: {
    level?: 'standard' | 'elevated' | 'high'
    domains?: string[]
  }
}

export interface QaBehavior {
  responseLength: 'short' | 'medium' | 'long'
  clarifyWhenAmbiguous?: boolean
  addContextWhenUseful?: boolean
  answerScope: 'helpUserUnderstandTheLecture' | 'broaderSubjectArea' | 'companyContextOnly' | 'open'
  allowFollowUpDialogue?: boolean
}

export interface DmPolicy {
  qaBehavior?: QaBehavior
  proactivePolicy?: {
    initiativeLevel: 'passive' | 'lightlyProactive' | 'moderatelyProactive' | 'highlyProactive'
    minContributionMinutes?: number
    socialSensitivity: 'low' | 'medium' | 'high'
  }
  guardrails?: string[]
}

export interface GroupChatPolicy {
  qaBehavior?: QaBehavior
  proactivePolicy?: {
    initiativeLevel: 'passive' | 'lightlyProactive' | 'moderatelyProactive' | 'highlyProactive'
    minContributionMinutes?: number
    socialSensitivity: 'low' | 'medium' | 'high'
  }
  pollPolicy?: {
    allowed?: boolean
  }
  guardrails?: string[]
}

export interface BehaviorPolicy {
  globalPolicy?: {
    tone: 'clearNeutral' | 'warmSupportive' | 'playful' | 'professional'
    verbosity: 'brief' | 'medium' | 'detailed'
    formality: 'casual' | 'semiFormal' | 'formal'
    jargonLevel: 'low' | 'lowToMedium' | 'medium' | 'high'
    safetyPosture: 'standard' | 'strict'
    citationBehavior?: string
    uncertaintyBehavior?: string
    guardrails?: string[]
  }
  channels?: {
    dm?: DmPolicy
    groupChat?: GroupChatPolicy
  }
}

export interface IConversation {
  _id?: mongoose.Types.ObjectId
  messages: Array<IMessage>
  slug?: string
  name: string
  description?: string
  conversationType?: string
  platforms?: string[]
  /* Platform name -> link key -> EventLink, built by src/platforms/*.ts (see Platform.buildEventLinks).
     Absent entirely when no platform present had anything to distribute (see createConversation). */
  eventLinks?: Record<string, Record<string, EventLink>>
  moderators?: Profile[]
  presenters?: Profile[]
  followers: Array<IFollower>
  agents: Array<IAgent>
  channels: Array<IChannel>
  scheduledTime?: Date
  scheduledEndTime?: Date
  /* Minutes before scheduledTime that the preEvent window opens */
  preEventMinutes?: number
  startTime?: Date
  endTime?: Date
  adapters: Array<IAdapter>
  enableDMs: string[]
  experimental?: boolean
  analyticsRefs?: Map<string, string> // Which analytics source(s) hold this event's data, by name, e.g. { matomo: "<segment id>" }.
  experiments: IExperiment[]
  properties?: Record<string, unknown>
  features?: Feature[]
  active?: boolean
  /* Server-computed: true until all fields required to run this conversation as a scheduled
     event are present and valid (see conversation.service/lifecycle.ts). Read-only from the
     client's perspective: conversation.service recomputes it on every create/update. */
  draft?: boolean
  locked?: boolean
  enableAgents?: boolean
  /* Whether a poster's real-name pseudonym entry (rather than their active anonymous
     pseudonym) gets stamped on their messages here — see resolveDisplayName in
     message.service.ts. Set only at creation, from the create body or else the
     conversation type's own useRealNames default (see ConversationType); update always
     ignores it, so an owner can never flip anonymity on or off mid-conversation. */
  useRealNames?: boolean
  enforceMembership?: boolean
  /* Owner ids whose messages an admin has hidden in this conversation. Server-only. */
  hiddenAuthors?: mongoose.Types.ObjectId[]
  autoStop?: boolean
  /* Same shared secret as ITopic.artifactPasscode, for artifacts scoped to this
     conversation rather than its topic. Minted lazily; see artifact.service.ts. */
  artifactPasscode?: string
  owner: IUser
  topic: ITopic
  // How this conversation was created, when not the standard event-creation form. Deliberately
  // open-ended (mirrors the model's Mixed type) so a future creation path can store whatever
  // shape it needs; inviteUid is the one shape in use today.
  // The .ics UID of the inbound invite is stored at source.inviteUid; used to detect a webhook
  // retry of the same invite before creating a duplicate (see emailSetup.service.ts).
  source?: {
    [key: string]: unknown
  }
  transcript?: ITranscript
  followed?: boolean
  resources: Resource[]
  announcements: Announcement[]
  createdAt?: Date
  updatedAt?: Date
  messageCount(): number
  postEventAnalysis?: PostEventAnalysis
  goals?: string[]
  conversationContext?: ConversationContext
  behaviorPolicy?: BehaviorPolicy
}

export interface IPoll {
  title: string
  slug: string
  description?: string
  locked: boolean
  owner: IUser
  threshold?: number
  expirationDate?: Date
  conversation: IConversation
  multiSelect: boolean
  allowNewChoices: boolean
  choicesVisible: boolean
  responseCountsVisible: boolean
  onlyOwnChoicesVisible: boolean
  whenResultsVisible: string
  responsesVisibleToNonParticipants: boolean
  responsesVisible: boolean
  choices?: IPollChoice[]
}

export type PollConfig = Partial<
  Pick<
    IPoll,
    | 'multiSelect'
    | 'allowNewChoices'
    | 'choicesVisible'
    | 'responseCountsVisible'
    | 'onlyOwnChoicesVisible'
    | 'whenResultsVisible'
    | 'responsesVisible'
    | 'responsesVisibleToNonParticipants'
    | 'threshold'
    | 'expirationDate'
  >
>

export interface IPollChoice {
  _id?: mongoose.Types.ObjectId
  text: string
  poll: IPoll
}

export interface IPollResponse {
  choice: IPollChoice
  removed: boolean
  owner: IUser
  poll: IPoll
}

export interface PollResponseModel extends mongoose.Model<IPollResponse> {
  replaceObjectsWithIds(pollResponse: IPollResponse): IPollResponse
}

/* Which container an artifact belongs to. Exactly one of IArtifact.topic /
   IArtifact.conversation is set, and this says which — stored rather than inferred so a
   query can filter on it without testing two fields for null. */
export type ArtifactScope = 'topic' | 'conversation'

/* What the `artifact:version` socket event carries: enough to refetch the version over
   HTTP and to tell which container it belongs to, and never the content itself. */
export interface ArtifactVersionNotice {
  artifactId: string
  versionNumber: number
  scope: ArtifactScope
  topicId: string
  conversationId?: string
}

/* What the `artifact:generationFailed` socket event carries: a background generation run
   errored, or found nothing worth writing (see jobs/handlers/conceptGraph.ts). */
export interface ArtifactGenerationFailedNotice {
  artifactId: string
  reason: string
}

/* The base of the artifact discriminator hierarchy: a shared object that emerges from one
   or more conversations. Everything a client needs to list and label an artifact lives
   here; everything that differs by kind lives in the version payload, so a new kind is a
   new discriminator plus a payload validator and touches no route.

   Content is deliberately absent. An artifact's content is the payload of its current
   IArtifactVersion, because every revision is kept — see artifact.service.ts. */
export interface IArtifact {
  _id?: mongoose.Types.ObjectId
  id?: string
  /* The discriminator key mongoose stamps on save, e.g. 'DocumentArtifact'. Present on the
     document; the toJSON transform republishes it as `type` below, which is the name the
     API uses in both directions. */
  __t?: string
  /* What `__t` is called in every request and response: the create body sends it, the
     serialized artifact carries it, and a client picks its renderer from it. */
  type?: string
  scope: ArtifactScope
  /* Set when scope is 'topic'. Also set for a conversation-scoped artifact, denormalized
     from the conversation, so "every artifact under this topic" stays one indexed query
     rather than a lookup through conversations. */
  topic?: ITopic | mongoose.Types.ObjectId
  /* Set only when scope is 'conversation'. */
  conversation?: IConversation | mongoose.Types.ObjectId
  title: string
  description?: string
  /* Points at the newest version, so reading the current artifact is one populate rather
     than a sort over the version collection. */
  currentVersion?: IArtifactVersion | mongoose.Types.ObjectId
  /* The newest version's number, and the allocator for the next one: appendVersion claims
     a number by incrementing this field, which is what keeps two concurrent appends from
     both writing the same version. 0 on an artifact whose first version has not landed
     yet. See artifact.service.ts. */
  currentVersionNumber?: number
  /* Whoever asked for the artifact — an organizer through the API, or the agent that
     produced it. Both are BaseUser documents. */
  createdBy?: IBaseUser | mongoose.Types.ObjectId
  /* No further versions may be appended. The artifact and its history stay readable. */
  locked?: boolean
  /* Tracks an in-flight or failed background generation run. Undefined on an artifact that
     predates this field, which callers should treat as 'ready'. See
     conceptGraph/index.ts's enqueueGeneration and jobs/handlers/conceptGraph.ts. */
  generationStatus?: 'ready' | 'pending' | 'failed'
  /* Set alongside generationStatus: 'failed'; cleared whenever a new generation starts or
     succeeds. */
  generationError?: string
  /* When the current 'pending' claim was taken; a claim older than the job lock lifetime is
     treated as abandoned. */
  generationStartedAt?: Date
  isDeleted?: boolean
  createdAt?: Date
  updatedAt?: Date
}

/* One immutable revision of an artifact. Nothing updates or deletes these: an edit appends
   a new one and repoints IArtifact.currentVersion, which is what makes the full history
   available through the versions API. */
export interface IArtifactVersion {
  _id?: mongoose.Types.ObjectId
  id?: string
  artifact: IArtifact | mongoose.Types.ObjectId
  /* 1-based and strictly increasing per artifact, enforced by a unique compound index.
     Callers address a version by this rather than by id, since it is the number a client
     shows. Not guaranteed contiguous: an append that claims a number and then fails to
     write leaves that number unused. */
  versionNumber: number
  /* Kind-specific content, validated against the artifact discriminator's schema in
     src/models/artifact.model/registry.ts before it is written. Mixed in the model because
     each discriminator defines its own shape. */
  payload: Record<string, unknown>
  createdBy?: IBaseUser | mongoose.Types.ObjectId
  /* Free-text note on what changed, for a history view. */
  note?: string
  /* What the payload was generated from. Absent on versions that predate it or were written by a person. */
  provenance?: GenerationProvenance
  createdAt?: Date
}

/* A document artifact's payload: prose the client renders. The first and simplest kind. */
export interface DocumentArtifactPayload {
  body: string
}

/* Where a node in a concept graph came from. Every field is optional: a graph assembled
   from a whole event has no single message to point at, while one built live from the
   transcript can attribute nearly every node. `conversationId` is worth carrying even
   though the artifact knows its own container, because a topic-scoped graph draws on
   several conversations. */
export interface GraphNodeProvenance {
  conversationId?: string
  /* The message this node came from. Note that on a graph generated under the Chatham
     House Rule this is the one field that can re-identify a contributor, since the message
     it names has an owner — see the FUTURE CONSIDERATION note in
     services/conceptGraph/assemble.ts before widening who can read it. */
  messageId?: string
  pseudonym?: string
  /* The poll this node came from. Unlike messageId, this can never re-identify a
     contributor — a poll tally is aggregate by construction, naming no one, so it carries
     none of messageId's Chatham House caveat above. */
  pollId?: string
}

/* An idea or entity in a concept graph. `id` is opaque and stable so a rename stays an
   edit to one node rather than a delete plus a create, which is what keeps two versions of
   the graph diffable; `label` is what the client draws. */
export interface GraphConcept {
  id: string
  label: string
  /* One plain sentence saying what this concept means in this discussion, as the model wrote
     it. Carried straight through from the extraction. A concept folded into this one (see
     services/conceptGraph/consolidate.ts) has its own gloss appended here as well, so a reader of
     this node alone still sees it; the member's gloss on its own is kept in its
     GraphFoldedConcept record. */
  gloss?: string
  /* Labels of concepts folded into this one because the graph outgrew CONCEPT_CAP
     (topicGraph.ts) — distinct from an ordinary cross-session synonym merge, which leaves no
     trace here since the two labels really were the same idea. A folded concept was a
     genuinely distinct idea, consolidated for space, so its label is kept so a reader can
     still find it. Derived from ConceptGraphPayload.foldedConcepts where those exist (every
     record whose `foldedInto` is this concept), kept so clients that predate the records still
     list them; a version written before the records existed has only these labels. */
  foldedFrom?: string[]
  /* Every conversation this concept came up in: the de-duplicated, order-preserving union of
     the conversations behind it, kept through same-label merges and CONCEPT_CAP folds.
     `provenance.conversationId` stays the first one (where the concept originated); this is
     what lets a concept raised in several sessions say so. Ids only — nothing identifying. */
  conversationIds?: string[]
  /* Opaque, keyed (HMAC) id that is safe to send to analytics, unlike `id`, which is a slug
     of discussion text. Added on read only when ANALYTICS_ID_SECRET is set; never stored. */
  analyticsId?: string
  /* Id of the GraphOriginPrompt this concept came out of. */
  origin?: string
  provenance?: GraphNodeProvenance
}

/* A relationship between concepts, reified as its own node rather than left as an edge.
   That is what lets one contribution join three or more concepts at once, which a plain
   edge cannot express — and why concepts never reference each other directly. */
export interface GraphContribution {
  id: string
  /* The relationship's name, and the label a client renders on the node itself:
     'anchors', 'co-governs'. Kept short on purpose — it has to fit next to a diamond. */
  kind: string
  /* What the conversation actually said about this relationship, in a sentence: the
     hover or side-panel text behind the node's short `kind` label. Normally a paraphrase.
     A verbatim quotation is allowed only inside quotation marks and only when it carries
     no personally identifying information — see conceptGraph/quoteSafety.ts, which
     enforces both halves of that rule. */
  statement?: string
  /* Ids of the GraphConcepts this relationship joins. */
  concepts: string[]
  /* Id of the GraphOriginPrompt this contribution came out of. */
  origin?: string
  provenance?: GraphNodeProvenance
}

/* The prompt or question a concept or contribution came out of: the third node kind.
   Attached by a direct `origin` reference rather than through a contribution, since an
   origin is attribution rather than a relationship between concepts. */
export interface GraphOriginPrompt {
  id: string
  text: string
  /* Opaque, keyed (HMAC) id that is safe to send to analytics, unlike `id`, which is a slug
     of discussion text. Added on read only when ANALYTICS_ID_SECRET is set; never stored. */
  analyticsId?: string
  provenance?: GraphNodeProvenance
}

/* A concept graph artifact's payload. Every array is optional and defaults to empty, so
   the artifact can be created when an event starts and fill in as it runs. Nothing about
   layout is stored — position, size and colour are all derived by the client. */
export interface ConceptGraphPayload {
  concepts: GraphConcept[]
  contributions: GraphContribution[]
  originPrompts: GraphOriginPrompt[]
  /* Every conversation that contributed to the graph, oldest event first. Written by the
     series (topic) refinement, which is the only graph that draws on more than one
     conversation; a single-conversation graph omits it. */
  sessions?: GraphSession[]
  /* Every concept folded away to keep the graph (series or event) within CONCEPT_CAP, one record each.
     Absent when nothing has been folded, and on versions written before folds were recorded. */
  foldedConcepts?: GraphFoldedConcept[]
}

/* A concept folded into another because the series or event graph outgrew CONCEPT_CAP
   (services/conceptGraph/topicGraph.ts). Kept beside `concepts` rather than in it, so a client
   that knows nothing about folds still draws only the capped surface.

   Carries no provenance on purpose: only conversation ids, which are safe to show every reader.
   Every string here (label, gloss) is one the concept already had before it was folded, and was
   screened then; nothing is written for the fold itself. */
export interface GraphFoldedConcept {
  /* Derived from the label like a concept's id, and unique across every node array. */
  id: string
  label: string
  /* Id of the surface concept this was folded into. Always a top-level concept: when that
     survivor is itself folded later, every record pointing at it is re-pointed to the new one. */
  foldedInto: string
  gloss?: string
  conversationIds?: string[]
  /* Ids of contributions that named this concept before the fold re-pointed them at
     `foldedInto`. Only contributions still in the payload: one the fold collapsed onto a single
     concept, or merged into an identical edge, is gone and is not listed. */
  contributions?: string[]
  /* Set when the deterministic fallback made this fold, rather than the model judging the two
     concepts related. */
  forced?: boolean
}

/* One conversation (session) behind a concept graph. Only fields safe to show every reader
   of the graph: never a participant name or pseudonym. */
export interface GraphSession {
  conversationId: string
  /* 1-based position when the sessions are ordered by event date, ascending. */
  order: number
  /* The conversation's name. Omitted when the conversation could not be loaded. */
  title?: string
  /* ISO 8601 start of the event (scheduled time when it never started). Omitted when unknown. */
  date?: string
  /* Id of this event's own concept graph artifact. Omitted when the event has none (too little content,
     nothing survived assembly) and on series versions written before event graphs were linked. */
  artifactId?: string
}

/**
 * ====================================
 *
 * Agent related types go below
 *
 * ====================================
 */

/**
 * @enum {number}
 */
export const AgentMessageActions = {
  OK: 0,
  REJECT: 1,
  CONTRIBUTE: 2
}

export type AgentMessageAction = (typeof AgentMessageActions)[keyof typeof AgentMessageActions]

export const AgentMessageActionSchema = z.nativeEnum(AgentMessageActions)

export interface AgentEvaluation {
  action: AgentMessageAction
}

export const AgentResponseZodSchema = z.object({
  visible: z.boolean(),
  message: z.union([z.string(), z.record(z.unknown())]),
  messageType: z.enum(['text', 'json', 'multimodal']).optional(),
  channels: z.array(ChannelZodSchema).optional(),
  responseKind: z.string().optional(),
  renderData: z.unknown().optional()
})

export interface AgentResponse<T> {
  visible: boolean
  message: T
  channels?: IChannel[]
  messageType?: string
  context?: string
  replyFormat?: MessagePrompt
  parent?: mongoose.Types.ObjectId
  pause?: number
  /* Adapter-specific rich content (e.g. Slack Block Kit). Kept as unknown[]
     here to avoid pulling platform-specific types into the shared interface.
     The Slack adapter reads this field when sending a message. */
  blocks?: unknown[]
  /* Platform-neutral render instruction. responseKind names the kind of card
     (e.g. 'curatedVibesSummary'); renderData is the neutral payload. The Slack
     adapter looks up responseKind in its block registry and renders renderData
     into blocks at send time. Other adapters ignore these and send `message`. */
  responseKind?: string
  renderData?: unknown
  /* Sibling of renderData: the scalar metrics a curatedVibesSummary card was built from, quote-
     free like a stored snapshot. Persisted alongside the card so a later thread reply can
     answer a follow-up question from the same numbers. Adapters never render this field. */
  metricsContext?: unknown
  /* What the card was built from; persisted on the message, never rendered. */
  provenance?: GenerationProvenance
  proactive?: boolean
  /* Set only when the response represents something that was said/happened at a time
     other than "now" (e.g. a Zoom transcript chunk attributed to the bot) — see
     webhook.service.ts's fromAgent branch. Omitted everywhere else, so createMessage's
     own default (the time the message was actually created) still applies normally. */
  createdAt?: Date
  /* Saves the reply under this ID, for an agent that has to record a link to its own reply
     before the job handler persists it. */
  messageId?: mongoose.Types.ObjectId
  /* Carries data into the LangSmith trace (formatTraceOutput/getTraceMetadata both still see
     every response, this flag included) without ever becoming a real Message — withoutTraceOnly()
     (agent.model/index.ts) filters these out of respond()/onConversationEvent()/introduce()'s
     return value before a job handler can persist them. For an agent whose analysis is worth
     recording even on a tick where it decides not to say anything. */
  traceOnly?: boolean
}

/* The raw counts an analytics source fetcher returns for one event, before we
   stamp the source name and capture time and store them as a ConversationAnalytics
   document. Only additive counts and sums live here; every ratio (average dwell)
   is derived later at read time, never stored. */
export interface AnalyticsSnapshot {
  attendeeCount: number
  totalVisits: number
  totalActions: number
  totalDwellSeconds: number
  deviceBreakdown: Record<string, number>
  // Allowlisted, source-neutral OCCURRENCE counts of specific in-window page actions (e.g.
  // command:visual, tab:chat). Sibling of deviceBreakdown: counts only, may undercount.
  actionBreakdown: Record<string, number>
  // Allowlisted DISTINCT-VISITOR counts for the same keys: how many different visitors took
  // each action, so the read layer can say "X of N visitors did K", which the occurrence
  // counts alone cannot show.
  actionUserBreakdown: Record<string, number>
  // Distinct visitors with at least one in-window action. The denominator for the
  // per-active-visitor action averages, and at most attendeeCount (a visit can overlap
  // the window without acting in it).
  activeVisitorCount: number
}

/*
 * Engagement vocabulary (project-wide, use these terms consistently in code, prompts,
 * and the recap):
 *
 * - Participant: anyone who opens the participant link and joins the session in a
 *   browser, whether or not they post. Counted by tracked sessions (the Matomo
 *   visit-scope dimension), because that measures page visits, not accounts.
 * - Lurker: a participant who watches but never posts. Derived as participants minus
 *   posters; only knowable when tracked-session data is available.
 * - Poster: anyone who sends at least one message, in group chat or a direct message
 *   to the bot. Exact, from our own database.
 * - Frequent poster: a poster who posts noticeably more than the typical poster.
 *   Defined as the top 10% of posters by message count (at least one when there are
 *   any posters), along with their share of all messages.
 *
 * Participation rate: posters divided by participants ("what share of the room
 * spoke"). It is APPROXIMATE, because participants comes from tracked sessions, which
 * can undercount. So it is computed only when tracked-session data exists, always
 * labeled as an estimate that may undercount, and clamped/annotated when it exceeds
 * 100% (more posters than tracked visits). Never the old posters-over-followers rate.
 *
 * "Registered" / followers is a SEPARATE, pre-existing platform concept: an explicit,
 * account-based follow of a conversation or topic. It is not the participant
 * denominator for events. Open-link events create no followers, so a follower-based
 * participation rate does not apply to them. Use "poster" for message senders and
 * "participant" for browser visitors, never "registered".
 */

/* Participation, taken from our own database, so it is exact. posterCount is the
   number of distinct people who sent at least one message; messageCount is the total
   non-bot messages. frequentPosterCount is the top 10% of posters by message volume,
   widened to include everyone tied at the cutoff so a boundary tie is not split by sort
   order. frequentPosterMessageShare is the fraction of all messages those frequent
   posters sent (0 to 1), so the card can say whether a few people dominated. Below a
   handful of posters a dominance share is meaningless, so frequentPosterMessageShare is
   null and frequentPosterCount is 0 there. */
export interface ParticipationMetrics {
  posterCount: number
  frequentPosterCount: number
  frequentPosterMessageShare: number | null
  messageCount: number
}

/* Web-analytics numbers for one event from one provider (e.g. Matomo), computed
   from a stored ConversationAnalytics summary. These providers can undercount (see
   nextspace #230), so we call them "tracked sessions" and never treat them as
   exact. We avoid the word "attention" on purpose: session data cannot tell whether
   a person was actually paying attention. Averages and rates are computed when read,
   not stored. */
export interface TrackedSessionMetrics {
  source: string
  capturedAt: Date
  trackedSessions: number
  attendeeCount: number
  avgDwellSeconds: number
  totalActions: number
  deviceBreakdown: Record<string, number>
  // Raw per-event OCCURRENCE counts of allowlisted page actions (e.g. command:visual, tab:chat).
  actionBreakdown: Record<string, number>
  // The same keys mapped to distinct-visitor counts: how many different people did each action.
  actionUserBreakdown: Record<string, number>
  // Distinct visitors with at least one in-window action; the denominator below.
  activeVisitorCount: number
  // actionBreakdown divided by activeVisitorCount, computed at read time (never stored).
  // Empty when there were no active visitors, so a zero denominator never yields NaN.
  actionBreakdownPerActiveVisitor: Record<string, number>
}

/* The audience-engagement view: how the exact poster count relates to the exact
   participant count (everyone who joined the conversation, from their direct, 1:1
   channel with the agent). Both counts are first-party and exact, so this is always
   present, never an estimate.

   The two counts can still fail to reconcile: a poster who joined through a path that
   never provisioned a direct channel (an older event, a platform not yet wired up) can
   push posterCount past participantCount. In that case we do not invent numbers.
   lurkerCount and participationRate are null and postersExceedTrackedSessions is true,
   so the card can state the two raw counts and explain the gap as a possibility rather
   than show an impossible "0 lurkers, 100% participation". The field name is kept as-is
   to avoid a churny rename now that the source is channels rather than tracked sessions.

   When the counts do reconcile (posterCount <= participantCount), lurkerCount is
   participants minus posters, participationRate is posters / participants, and
   postersExceedTrackedSessions is false. */
export interface AudienceEngagement {
  participantCount: number
  lurkerCount: number | null
  participationRate: number | null
  postersExceedTrackedSessions: boolean
}

/* One bar of the activity chart: a time window of the event and how many of the
   people's (non-bot) messages happened in it. */
export interface ActivityBucket {
  label: string
  messageCount: number
}

/* One detected chat spike: a time window whose message volume stood out from the
   rest of the event. startMinute/endMinute are offsets from the event start, so a
   later step can pull the messages sent during the window. baselineAverage is the
   mean message count across the other windows; ratio is messageCount over that
   average, or null when the rest of the event was silent and there is no baseline
   to compare against. */
/* A short, grounded label for what drove a spike. quote is verbatim text from a
   message sent during the spike window, so the card never attributes words no one
   wrote; topic is a brief phrase summarizing it. Present only when a quote was
   confirmed against the window's messages. */
export interface SpikeAnnotation {
  topic: string
  quote: string
}

/* Which channel category drove a spike. 'chat' and 'moderator' are channels the analyst
   is allowed to read, so those spikes can carry a quote. 'private' is a burst of
   one-to-one messages with the bot, which the analyst never reads, so it is surfaced by
   its count alone. */
export type SpikeSource = 'chat' | 'moderator' | 'private'

export interface ChatSpike {
  label: string
  startMinute: number
  endMinute: number
  messageCount: number
  baselineAverage: number
  ratio: number | null
  // Stamped by the service from the window's messages, before any content is read, so the
  // analyst can label a private or backchannel burst without opening those messages.
  source: SpikeSource
  // Filled after detection, once a window quote is confirmed; absent otherwise.
  annotation?: SpikeAnnotation
}

/* One point on the engagement-history chart: a past event in the same topic (or
   "Today"), with how many people posted and how many lurked (watched without posting).
   lurkerCount is null when that event had no tracked-session data, since lurkers can
   only be derived when the participant count is known. */
export interface ParticipationHistoryPoint {
  label: string
  posterCount: number
  lurkerCount: number | null
}

/* The topic's recent average, used to judge whether today was high or low. It averages
   up to the 10 most recent past events in the same topic.

   Two different spans are exposed because the averages cover different sets of past
   events. eventCount is the poster span: every past event has a known poster count, so
   avgPosterCount is averaged over all of them. trackedEventCount is the tracked span:
   only past events with stored web-analytics data contribute a lurker count and a dwell
   time, so avgLurkerCount and avgDwellSeconds are averaged over just those. Both of those
   averages are gated on the same tracked-session condition, so the one count backs both.
   trackedEventCount is therefore at most eventCount and can be smaller, which is why it is
   reported separately rather than implying the lurker and dwell averages span every past
   event. avgLurkerCount and avgDwellSeconds are null when no past event had tracked data
   (trackedEventCount is 0). */
export interface SameTopicBaseline {
  eventCount: number
  trackedEventCount: number
  avgPosterCount: number
  avgLurkerCount: number | null
  avgDwellSeconds: number | null
}

/* A room-size bucket for peer comparison across different topics, based on posterCount. Fixed
   tiers rather than a window around today's own size, so the prompt can name a band plainly
   ("a typical small event") instead of an unstable relative range. */
export type AttendanceBand = 'tiny' | 'small' | 'medium' | 'large'

/* How today's event compares to recent public peer events of the same size and platform, across
   any topic, unlike SameTopicBaseline, which only looks at this event's own recurring series.
   Peers come only from public topics, the same privacy gate summon and trend use, and are capped
   at the 10 most recent. Null below 3 qualifying peers, where a thin cohort would read as more
   authoritative than it is. */
export interface PeerBaseline {
  band: AttendanceBand
  eventCount: number
  avgPosterCount: number
  // The next two average only over peers that had the figure, so each carries its own count and
  // a reader never assumes the average spans every peer.
  avgParticipationRate: number | null
  participationRateEventCount: number
  avgTopPosterMessageShare: number | null
  concentrationEventCount: number
}

/* A metric that has a comparison average to measure against. Named after the field it reads:
   posterCount and lurkerCount read from participation/audienceEngagement, participationRate and
   topPosterMessageShare from their own metrics, avgDwellSeconds from the primary tracked source. */
export type DeviationMetric =
  | 'posterCount'
  | 'participationRate'
  | 'topPosterMessageShare'
  | 'lurkerCount'
  | 'avgDwellSeconds'

/* Which average a deviation is measured against: this topic's own recent history, or public
   peer events of about the same size and platform, across any topic. */
export type DeviationComparison = 'topicBaseline' | 'peerBaseline'

/* One metric's difference from a comparison average, already computed so the curator does not
   have to eyeball the raw numbers to find what stands out. tier carries the same two-tier trust
   split as the rest of the data: 'exact' for first-party counts (posterCount, participationRate,
   topPosterMessageShare, lurkerCount), 'estimate' for a tracked-session figure (avgDwellSeconds),
   which still needs the usual possible-undercount caveat. percentDifference is signed: positive
   means value ran above comparedTo, negative means below; direction restates that sign in words
   so a reader never has to work out which way a negative number points. */
export interface DeviationSignal {
  metric: DeviationMetric
  comparison: DeviationComparison
  tier: 'exact' | 'estimate'
  value: number
  comparedTo: number
  percentDifference: number
  direction: 'above' | 'below'
}

/* How many times participants called on the event's configured assistant by name.
   botName is the name set at event creation (or the default); count is how many
   participant chat messages addressed it, matched the same fuzzy way the assistant
   itself detects a mention. */
export interface BotInvocations {
  botName: string
  count: number
}

/* How the room received one speaker moment. agreement: the chat backed it up;
   pushback: the chat challenged it; mixed: both showed up. The model reads the
   reaction and labels it, but the label only stands when a real reaction quote and
   the volume support it. */
export type ReceptionSentiment = 'agreement' | 'pushback' | 'mixed'

/* A speaker line that drew a visible chat reaction, with how the room responded.
   sparkQuote is verbatim from the transcript; reactionQuote is a verbatim chat reply
   that typifies the response; reactionVolume is how many public chat messages landed
   in the window just after the line. Both quotes are confirmed against their source
   before a reception is kept, so the sentiment never rides on invented words. */
export interface QuoteReception {
  sparkQuote: string
  reactionVolume: number
  reactionQuote: string
  sentiment: ReceptionSentiment
}

/* Whether web-analytics data exists for this event. notTracked: no analytics source
   is set on the event, so nothing was ever tracked. unavailable: a source is set
   but no data has been stored yet (the fetch failed or has not run). available: at
   least one source has stored data. The card uses this to word its "data may be
   limited" note. */
export type TrackedSessionStatus = 'available' | 'notTracked' | 'unavailable'

/* Which slice of one event's human messages an on-demand computation covers. The computations
   are fixed and server-side, so this filter is the whole vocabulary a question can be asked in.
   An omitted field narrows nothing, so an empty filter reads the whole event. */
export interface MessageMetricFilter {
  // Elapsed minutes from the event start, from inclusive and to exclusive, as activity buckets use.
  fromMinute?: number
  toMinute?: number
  // 'public' is the group chat, 'private' is a one-to-one with the bot.
  channel?: 'public' | 'private' | 'all'
  // Drops shorter messages, so a question about substantial replies can exclude one-word ones.
  minWordCount?: number
}

/* How much was said in one slice of an event, and by how many different people. */
export interface MessageActivityCount {
  messageCount: number
  // Each person counted once, grouped the same way participation is.
  posterCount: number
  // How many of those people sent at least the requested number of messages, null when none asked.
  postersAtOrAboveThreshold: number | null
}

/* How long the messages in one slice were, in words. Word counts only: no message text leaves
   this computation. */
export interface MessageLengthStats {
  messageCount: number
  // Null on an empty slice, so it never reads as zero-word messages.
  medianWordCount: number | null
  longestWordCount: number | null
}

/* One computation the analyst ran over an event's own messages to answer a question its
   precomputed metrics could not. Recorded so the fact-checking pass can trace a cited number back
   to the computation behind it. Tool results are server-computed, so they stay first-party and
   keep the same trust tier as the rest of the participation data. */
export interface OnDemandComputation {
  tool: string
  args: MessageMetricFilter & { minMessages?: number }
  result: MessageActivityCount | MessageLengthStats
}

/* The event and question an on-demand answer responds to. The fact-checker needs both: a plain
   correct answer names the event and restates the question's own terms ("more than three
   times"), and neither appears among the numbers it checks against. */
export interface OnDemandQuestion {
  eventName: string
  question: string
}

/* The bundle of numbers the recap card and the curating LLM both read for one
   event. Participation (from our own database) is always present and exact. Tracked
   sessions are a separate layer (one entry per analytics source that has stored
   data) and are never merged into a single combined score. */
export interface ConversationMetrics {
  participation: ParticipationMetrics
  // One entry per analytics source that has stored data; empty when none.
  trackedSessionSources: TrackedSessionMetrics[]
  trackedSessionStatus: TrackedSessionStatus
  // Posters vs participants (rate + lurkers); always present, since the channel-based
  // participant count is exact.
  audienceEngagement: AudienceEngagement
  // People's messages per time window; empty when the event had no messages.
  activitySeries: ActivityBucket[]
  // Time windows whose message volume stood out from the rest; empty when none.
  spikes: ChatSpike[]
  // This event plus recent past events in the same topic; just this event if new.
  participationHistory: ParticipationHistoryPoint[]
  // The topic's recent average, or null when this is the topic's only event.
  baseline: SameTopicBaseline | null
  // How today compares to recent public peer events of the same size and platform, across any
  // topic; null when too few peers qualify.
  peerBaseline: PeerBaseline | null
  // Metrics furthest from a comparison average, largest difference first; empty when nothing
  // was available to compare against.
  topDeviations: DeviationSignal[]
  // Counts of people's messages: public chat vs private one-to-one with the bot.
  channelSplit: { public: number; private: number }
  // Private (one-to-one with the bot) messaging: counts plus distinct senders, with the
  // per-poster average derived at read time.
  privateMessaging: PrivateMessaging
  // How long after the event started the first human message landed, per surface.
  timeToFirstMessage: TimeToFirstMessage
  // How quickly people replied to each other, over threaded human replies.
  replyLatency: ReplyLatency
  // How concentrated the chat was in a few posters, plus one-time vs repeat posters.
  participationConcentration: ParticipationConcentration
  // The shape of threaded conversation: thread count, sizes, and deepest reply chain.
  interactionStructure: InteractionStructure
  // The configured assistant's name and how many times participants called on it.
  botInvocations: BotInvocations
  // Speaker moments that drew a chat reaction, with how the room responded; empty when none.
  receptions: QuoteReception[]
  // The event's readings and references, counted from participant-visible resources only.
  resourceSummary: ResourceSummary
  // Which platform(s) the event ran on: NextSpace, Zoom, or both.
  eventPlatform: EventPlatform
  // Computations run over this event's messages to answer one specific question, present only
  // on that path and scoped to that one request. The analytics service never sets it and no
  // snapshot ever stores it; it rides along so the fact-checking pass can verify a cited
  // on-demand number the same way it verifies every other number here.
  onDemandComputations?: OnDemandComputation[]
}

/* Private (one-to-one with the bot) messaging, all exact and first-party, grouped per person the
   same way participation is. */
export interface PrivateMessaging {
  // The same count as channelSplit.private.
  privateMessageCount: number
  // Someone who used both channels lands in both, so these overlap: not additive, and their sum
  // can exceed posterCount.
  distinctPrivateSenders: number
  distinctPublicSenders: number
  // Over all distinct posters, derived at read time and 0 when nobody posted.
  avgPrivateMessagesPerPoster: number
}

/* Seconds from the event start to the first human message on each surface, both first-party.
   public is the open group chat (the default for any non-direct channel, including the
   no-channel main feed); private is a one-to-one with the bot. Each is null when that surface
   had no timestamped human message, and both are null when the event start is unknown, since
   "time to first" has no meaning without a start. The bot's own messages (including its intro)
   never count: the metric reads the same human-only message set as every other participation
   count. A message stamped before the recorded start reports 0, not negative time. */
export interface TimeToFirstMessage {
  publicSeconds: number | null
  privateSeconds: number | null
}

/* Reply speed over threaded human replies (a message answering another via parentMessage).
   medianSecondsToFirstReply is the median, across every human message that drew a reply, of the
   seconds to its first reply; null when no human replied to another (including events with no
   threading). repliedMessageCount is how many messages drew at least one reply, so the read layer
   knows how much of the conversation was threaded before trusting the median. Both first-party,
   from message timestamps and parent links. */
export interface ReplyLatency {
  medianSecondsToFirstReply: number | null
  repliedMessageCount: number
}

/* Participation concentration: how much of the chat came from a small core, and how many people
   posted just once. All exact and first-party, grouped per person the same way participation is. */
export interface ParticipationConcentration {
  // The busiest three by message volume, or the poster count when the room is smaller.
  topPosterCount: number
  // Those posters' share of all messages (0 to 1). A fixed-count companion to
  // participation.frequentPosterMessageShare, which scales with room size instead (top 10%).
  // Null below a handful of posters, where a top-few share covers the room and says nothing.
  topPosterMessageShare: number | null
  // Splits drive-by single posts from sustained back-and-forth. Always sums to the poster count.
  oneTimePosterCount: number
  repeatPosterCount: number
}

/* The shape of threaded conversation, from the parentMessage links among human messages. A thread
   is a root message (no parent, or a parent outside the human set such as the bot) plus everything
   descending from it, and it counts only once it drew a reply, so a lone unanswered post is not a
   thread. Together these say whether the room held a few long back-and-forths or many shallow
   ones. All exact and first-party. */
export interface InteractionStructure {
  threadCount: number
  // Message count of the largest thread, root included.
  maxThreadSize: number
  medianThreadSize: number | null
  // Deepest reply chain, in edges from the root, so a direct reply is 1. Zero when nothing threaded.
  maxReplyDepth: number
}

/* The event's readings and references, counted only from what participants could see
   (participant-visible resources). These are exact, first-party counts, like
   participation. required, referenced, and suggested are the resource categories;
   withLinks is how many of those visible resources carry a link. The counts say how many
   readings existed and how many had links, never whether anyone opened them. */
export interface ResourceSummary {
  total: number
  required: number
  referenced: number
  suggested: number
  withLinks: number
}

/* Which platform(s) the event ran on, derived from the conversation's platforms list.
   'both' when it ran on NextSpace and Zoom together. */
export type EventPlatform = 'nextspace' | 'zoom' | 'both'

/* One persisted snapshot of a conversation's metrics, one document per conversation in its
   own collection. It is written when a conversation ends and its recap is built, so every
   metric can be trended over time instead of recomputed from raw messages on each recap. The
   shape mirrors ConversationMetrics but keeps only scalar aggregates: the verbatim quote text
   that spikes and receptions carry (spike.annotation, reception.sparkQuote/reactionQuote) is
   deliberately dropped, because this is a long-lived analytics store and those quotes are
   word-for-word chat and backchannel content. Counts are kept; the words are not.

   metricsVersion stamps the metric definitions in force when the snapshot was taken, so a
   trend that crosses a definition change is never read as a continuous line (see
   METRICS_VERSION in conversationAnalytics.service). The estimate block, everything sourced
   from web analytics, is captured "as of" capturedAt and is never chased when late provider
   data lands after the conversation ends.

   The tracked-session fields are nullable because a conversation may have had no web-analytics
   data at all. receptionCount is nullable for a separate reason: it is filled by an LLM pass
   when the live card is built, so a recompute that skips that step (the backfill) records null
   ("not computed") rather than a misleading 0. */
export interface ConversationMetricsSnapshotData {
  conversationId: mongoose.Types.ObjectId
  topicId: mongoose.Types.ObjectId
  name?: string
  endTime: Date
  platform: EventPlatform
  metricsVersion: number
  capturedAt: Date
  // Participation (exact, from our own database).
  posterCount: number
  messageCount: number
  frequentPosterCount: number
  frequentPosterMessageShare: number | null
  // Audience engagement (exact, as of capturedAt): the direct-channel participant count.
  // lurkerCount/participationRate are null when the poster count could not be reconciled
  // against it (postersExceedTrackedSessions is true in that case).
  trackedSessionStatus: TrackedSessionStatus
  trackedSessions: number | null
  participantCount: number
  lurkerCount: number | null
  participationRate: number | null
  postersExceedTrackedSessions: boolean
  avgDwellSeconds: number | null
  totalActions: number | null
  // Feature usage (estimate, as of capturedAt): allowlisted page actions off the primary
  // tracked source. Occurrence counts, distinct-visitor counts, and the active-visitor
  // denominator. Empty maps when no tracked source carried action data, where activeVisitorCount
  // is null like the other estimate fields.
  actionBreakdown: Record<string, number>
  actionUserBreakdown: Record<string, number>
  activeVisitorCount: number | null
  // Channel split (exact): people's messages, public chat vs private one-to-one with the bot.
  channelSplit: { public: number; private: number }
  // Private messaging (exact): the private message count and distinct senders per channel
  // kind, so the share-of-posters comparison can be trended.
  privateMessageCount: number
  distinctPrivateSenders: number
  distinctPublicSenders: number
  // Bot invocations (exact): how many times participants called on the assistant by name.
  botInvocationCount: number
  // Resource counts (exact), from participant-visible resources only.
  resourceSummary: ResourceSummary
  // How many time windows stood out as spikes; the quote/topic annotation is not stored.
  spikeCount: number
  // How many speaker moments drew a chat reaction; quotes are not stored. Null when the
  // reception pass did not run (e.g. a backfill that recomputes scalars only).
  receptionCount: number | null
  // The four pacing/shape metrics (exact, first-party), stored as computed so peer-cohort
  // comparison (see computePeerBaseline) and future trends can read them, the same shape as
  // their ConversationMetrics counterparts.
  timeToFirstMessage: TimeToFirstMessage
  replyLatency: ReplyLatency
  participationConcentration: ParticipationConcentration
  interactionStructure: InteractionStructure
}

/* The snapshot fields the trend chart and label read by name, off a stored snapshot or a live
   recompute. A projection of ConversationMetricsSnapshotData so the two stay in lockstep:
   trendRow reads every other metric generically, so a snapshot carrying more reaches the writer
   without a change here, and quote text is never stored, so a trend is quote-free by
   construction. */
export type TrendSnapshotView = Pick<
  ConversationMetricsSnapshotData,
  | 'name'
  | 'endTime'
  | 'posterCount'
  | 'messageCount'
  | 'lurkerCount'
  | 'participationRate'
  | 'avgDwellSeconds'
  | 'spikeCount'
  | 'channelSplit'
>

/* One point on a bar/line/area chart: an x-axis category and its y value. */
export interface VibesChartDataPoint {
  label: string
  value: number
}

/* A named data series (one set of bars/a line/an area). Slack allows 1-12 series
   per chart, each with 1-20 points. */
export interface VibesChartSeries {
  name: string
  data: VibesChartDataPoint[]
}

/* The x-axis for a bar/line/area chart. `categories` fixes the order and must
   line up with each series' point labels. */
export interface VibesChartAxisConfig {
  categories: string[]
  xLabel?: string
  yLabel?: string
}

/* One slice of a pie chart (1-6 per chart). */
export interface VibesChartSegment {
  label: string
  value: number
}

/* A chart that illustrates a standout, rendered with Slack's native
   data_visualization block (no image backend). Bar/line/area carry series plus
   an axis config; pie carries segments. Slack renders it from this data and
   offers no alt-text field, so the standout prose stays the accessible fallback. */
export type CuratedVibesChart =
  | { type: 'bar' | 'line' | 'area'; series: VibesChartSeries[]; axisConfig: VibesChartAxisConfig }
  | { type: 'pie'; segments: VibesChartSegment[] }

export interface CuratedVibesVisual {
  title: string
  chart: CuratedVibesChart
  /* Optional one-line caption rendered as a context block under the chart. The
     data_visualization block has no alt-text field, so this caption is also the
     chart's screen-reader description; keep it a plain-language read of the chart. */
  caption?: string
}

/* One standout: a finished mrkdwn string that names one metric, its direction,
   and (for tracked sessions) its can-undercount caveat inline, so the two data
   sources stay distinct without a separate section. An optional visual renders
   right after it; the design aims for at least one chart per insight. */
export interface CuratedVibesStandout {
  text: string
  visual?: CuratedVibesVisual
}

/* The curated card's render payload (responseKind 'curatedVibesSummary'),
   following the design's block grammar. The curating LLM (Phase 6) writes the
   prose and picks the charts; this phase renders from mock-curated data. A
   single-event card ends with a duration footer; a trend card leaves
   durationMinutes unset, since one duration cannot describe many events. */
export interface CuratedVibesData {
  header: string
  framing?: string
  availabilityNote?: string
  standouts: CuratedVibesStandout[]
  durationMinutes?: number
}

export interface BudgetAlert {
  label: string
  used: number
  limit: number
  percentUsed: number
}

export interface BudgetAlertData {
  alerts: BudgetAlert[]
  checkedAt: string
}

export interface QualityReportEvaluatorScore {
  key: string
  mean: number
  min: number
  count: number
  lowScoreCount: number
}

export interface QualityReportLowScoreTrace {
  runId: string
  url: string | null
  lowScores: Array<{ key: string; score: number }>
}

export interface QualityReportData {
  conversationName: string
  conversationId: string
  evaluators: QualityReportEvaluatorScore[]
  overallMean: number
  tracesScored: number
  lowScoreTraces: QualityReportLowScoreTrace[]
  totalLowScoreCount: number
  generatedAt: string
  /** Per-evaluator delta vs. 30-day cross-conversation baseline. Omitted when baseline has < 5 samples. */
  deltas?: Record<string, number>
  /** Number of reports used to compute the baseline. */
  baselineSampleCount?: number
}

/* Per-model aggregation of a conversation's llm-type LangSmith runs. Costs come from
   LangSmith's own pricing table, not the provider invoice, so every figure is an
   estimate — user-facing copy must say so.

   `priced` is false if LangSmith's pricing table had no entry for at least one call
   to this model (verified 2026-07-14: self-hosted vLLM/Ollama models return real
   token counts but a null total_cost, since there is no published per-token price
   to look up). Without this flag, a null cost is indistinguishable from a genuinely
   free call — see conversationCost.ts's fetchConversationCost for where this is
   detected and a note on a possible future custom-pricing adapter for those
   platforms. */
export interface ModelCostBreakdown {
  model: string
  llmCalls: number
  promptTokens: number
  completionTokens: number
  estimatedCostUSD: number
  priced: boolean
}

/* Per-agent aggregation: llm runs grouped by the agentType that names their trace root
   (both traceable wrappers in the agent model name roots after the agentType). */
export interface AgentCostBreakdown {
  agentType: string
  llmCalls: number
  estimatedCostUSD: number
}

/* One phase's cost aggregate. A "phase" separates spend that happens while a
   conversation is still live (agent respond() calls, tagged costPhase 'liveEvent')
   from spend that happens after it stops (the Vibes Analyst recap, the conversation
   summary — tagged 'postEvent'), so the two can be reported and queried separately
   instead of only as one combined total. */
export interface ConversationCostAggregates {
  estimatedCostUSD: number
  totalPromptTokens: number
  totalCompletionTokens: number
  llmCallCount: number
  models: ModelCostBreakdown[]
  agents: AgentCostBreakdown[]
  // True if any llm call in this phase could not be priced (see ModelCostBreakdown.priced) —
  // estimatedCostUSD is a floor, not the true total, when this is true.
  hasUnpricedCalls: boolean
}

/* What the LangSmith fetch returns: the two phases, kept separate rather than
   pre-summed, so callers that only care about one phase never have to undo a sum. */
export interface ConversationCostPhases {
  liveEvent: ConversationCostAggregates
  postEvent: ConversationCostAggregates
}

/* Render payload for the 'conversationCostSummary' card. `total` is the two phases
   combined, computed once by the caller so the renderer never has to know how to
   combine aggregates itself. */
export interface ConversationCostData extends ConversationCostPhases {
  conversationName: string
  checkedAt: string
  total: ConversationCostAggregates
  topicIsPrivate: boolean
  /* Spend accrued since the last capture, for the nightly snapshot sweep. `total` above is
     cumulative over the conversation's whole life, which on an always-on channel only ever
     climbs — the same card every night with a bigger number and no sense of what the night
     actually cost. Absent on the stop-event card (nothing to compare against) and on the
     first snapshot a conversation ever gets. */
  since?: ConversationCostDelta
}

export interface ConversationCostDelta {
  estimatedCostUSD: number
  llmCallCount: number
  /* When the figures being compared against were captured — the delta is "since then",
     which is usually but not necessarily 24h (a missed nightly tick widens the window). */
  capturedAt: string
}

/* One thing the assistant can do, as shown on the Slack App Home page. `key` is the
   agentConfig.tools name it came from, kept so a feature can be traced back to the
   setting that enabled it. Deliberately not called a capability: capabilities.ts in
   the agent folder already means read/write permissions. */
export interface AppHomeFeature {
  key: string
  label: string
  description: string
  starterQuestions: string[]
}

/* Render payload for the Slack App Home page. Unlike the cards above it carries no
   responseKind, because the page is published straight to the Home tab rather than
   sent as a chat message, so it never passes through the renderer registry in
   blocks/index.ts.

   Every string here is finished prose: the bot's name and channel link are already
   substituted in, and the lists are already filtered to what the deployment has turned
   on and can actually reach. That keeps all the page's wording in one file
   (agents/communityAssistant/appHomeContent.ts) so a copy revision is a single edit,
   and leaves the renderer as pure layout. An empty list means the renderer drops that
   group's heading along with it. */
export interface AppHomeData {
  headline: string
  intro: string
  featuresHeading: string
  features: AppHomeFeature[]
  noticesHeading: string
  notices: string[]
  reachHeading: string
  reachLines: string[]
  /* Raw channel ID used in reachLines as a plain token; renderers replace it with
     whatever platform-specific link format they need (e.g. Slack's <#C123>). */
  channelId?: string
  /* Starter questions become buttons only where a click has somewhere private to land,
     which means a direct-message conversation running this assistant. Everywhere else they
     stay as text to copy, so the page never offers a button that would fail. */
  questionsAreClickable: boolean
  footer: string
}

/* The persisted shape: the two phase aggregates plus which conversation they price
   and where the figures came from. `source` exists so a second cost source (e.g.
   provider billing exports) could coexist later without a schema change. */
export interface ConversationCostRecord extends ConversationCostPhases {
  _id?: mongoose.Types.ObjectId
  conversationId: mongoose.Types.ObjectId
  name?: string
  source: 'langsmith'
  capturedAt?: Date
  // 'pending' from the moment the event stops until the settle-poll resolves (see
  // conversationCost.service.ts's createPending/persistCost); never left pending
  // forever — persistCost always flips it to 'complete', even with zero cost data.
  status: 'pending' | 'complete'
  // Carried through so private-event cost can be reported on separately later.
  // postEvent is always empty for a private event: no post-event agent (e.g. the
  // Vibes Analyst recap) ever runs on a private topic, so there is nothing to price.
  topicIsPrivate: boolean
}

export interface ConversationHistorySettings {
  count?: number
  timeWindow?: number // in seconds, going backwards from endTime
  endTime?: Date
  channels?: string[]
  directMessages?: boolean
  excludeOtherAgents?: boolean // When true, only include this agent's own messages (not other agents)
  hideContext?: HideContext // Hidden authors and ids for the conversation, so the in-memory backstop can apply them
}

export interface ConversationHistory {
  start: Date
  end: Date
  messages: IMessage[]
}

export interface Triggers {
  perMessage?: {
    minNewMessages?: number
    directMessages?: boolean
    channels?: string[]
    conversationHistorySettings?: ConversationHistorySettings
    allowMessagesFromAgents?: boolean
  }
  periodic?: { timerPeriod: number; proactive?: boolean; conversationHistorySettings?: ConversationHistorySettings }
  cron?: { expression: string; timezone?: string }
}

export interface GenericAgentAnswer {
  explanation: string
  message: string | Record<string, unknown>
  visible: boolean
  channels: string[]
  action: AgentMessageAction
}

export type LlmPlatforms = 'openai' | 'ollama' | 'perspective' | 'bedrock' | 'vllm' | 'google'

export const LLM_PLATFORMS: LlmPlatforms[] = ['openai', 'ollama', 'perspective', 'bedrock', 'vllm', 'google']

export interface LlmPlatformDetails {
  name: string
  description: string
  options?: ILlmPlatformOptions
}

export interface ILlmPlatformOptions {
  useKeepAlive: boolean
  baseUrl?: string
}

export interface LlmModelDetails {
  name: string
  label: string
  llmPlatform: string
  llmModel: string
  description: string
  defaultModelOptions?: Record<string, unknown>
}

export type EmbeddingsPlatforms = 'openai' | 'infinity'

export const EMBEDDINGS_PLATFORMS: EmbeddingsPlatforms[] = ['openai', 'infinity']

export interface EmbeddingsPlatformDetails {
  name: string
  description: string
  options?: IEmbeddingsPlatformOptions
}

export interface IEmbeddingsPlatformOptions {
  useKeepAlive: boolean
  baseUrl?: string
}

export interface EmbeddingsModelDetails {
  name: string
  label: string
  platform: string
  model: string
  description: string
}

export type ReadScope =
  | { type: 'topic'; id: string; topicIsPrivate?: boolean }
  | { type: 'conversation'; id: string; topicId?: string; topicIsPrivate?: boolean }
/* `events`, when present, limits a grant to only those conversation-event types — e.g. a
   topic-wide grant can cover `conversationStopped` (announce to everyone once an event ends)
   without also matching `participantJoined` (which should stay scoped to the agent's own
   conversation). Omitting `events` keeps the grant unrestricted, as before. */
export type ReadGrant = (ReadScope | { type: 'allPublicTopics' } | { type: 'allTopics' } | { type: 'ownConversation' }) & {
  events?: ConversationEvent['type'][]
}
export type WriteScope = { type: 'conversation'; id: string }
export type WriteGrant = { type: 'ownConversation' }

export interface AgentCapabilities {
  read: ReadGrant[]
  write: WriteGrant[]
  /* Conversation windows (see ConversationPhase) this agent should be started for ahead of
     doStartConversation — e.g. ['preEvent'] to be reachable/ticking during pregame.
     conversation actually starts. */
  activeDuringPhases?: ConversationPhase[]
}
export interface ConversationStoppedEvent {
  type: 'conversationStopped'
  conversationId: string
  topicId?: string
}

export interface ConversationStartedEvent {
  type: 'conversationStarted'
  conversationId: string
  topicId?: string
}

export interface ParticipantJoinedEvent {
  type: 'participantJoined'
  conversationId: string
  userId: string
  name: string
  bio?: string
  interests?: string
}

export type ConversationPhase = 'preEvent' | 'postEvent'

export interface ConversationWindowOpenedEvent {
  type: 'conversationWindowOpened'
  conversationId: string
  phase: ConversationPhase
}

/* Dispatched on a recurring cadence while a conversation window is open (see
   jobs/handlers/conversation.ts's conversationWindowCountdown), so listeners don't each
   recompute the same timestamps from scheduledTime/preEventMinutes themselves. `remainingMs`
   is time until this window's own closing boundary */
export interface ConversationWindowCountdownEvent {
  type: 'conversationWindowCountdown'
  conversationId: string
  phase: ConversationPhase
  elapsedMs: number
  remainingMs: number
}

export interface ConversationCreatedEvent {
  type: 'conversationCreated'
  conversationId: string
  topicId?: string
}

/* Dispatched once, ~1 hour before a scheduled conversation's start (see
   conversation.service/index.ts's scheduleConversationStartingSoon and
   jobs/handlers/conversation.ts's conversationStartingSoon handler) — independent of the
   pregame-feature-gated conversationWindowOpened/Countdown events, which only exist when that
   feature is enabled and default to a 15-minute lead time. */
export interface ConversationStartingSoonEvent {
  type: 'conversationStartingSoon'
  conversationId: string
  topicId?: string
}

export type ConversationEvent =
  | ConversationStoppedEvent
  | ConversationStartedEvent
  | ParticipantJoinedEvent
  | ConversationWindowOpenedEvent
  | ConversationWindowCountdownEvent
  | ConversationCreatedEvent
  | ConversationStartingSoonEvent

export interface IAgent {
  _id?: mongoose.Types.ObjectId
  name: string
  description: string
  pseudonyms: Array<IPseudonym>
  conversation: IConversation
  instanceName?: string
  agentType: string
  llmPlatform: LlmPlatforms
  llmPlatformOptions?: ILlmPlatformOptions
  llmModel: string
  lastActiveMessageCount?: number
  /* Idempotency key for the last agentResponse/conversationEvent job this agent completed a
     response for — see agent.model/index.ts for the guard that uses it. */
  lastResponseTriggerId?: string
  agentEvaluation?: AgentEvaluation
  llmModelOptions?: { [key: string]: unknown }
  llmTemplateVars?: { [key: string]: { name: string; description: string }[] }
  llmTemplates?: { [key: string]: string }
  agentConfig?: { [key: string]: unknown }
  /* Output an agent type generated itself and wants to reuse rather than recompute on every
     call. Distinct from agentConfig, which is
     organizer-configurable settings, not generated content. */
  generatedContent?: { [key: string]: unknown }
  capabilities?: AgentCapabilities
  ragCollectionName?: string
  triggers?: Triggers
  active?: boolean
  conversationHistorySettings?: ConversationHistorySettings
}
