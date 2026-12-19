import { z } from 'zod'
import verify from '../helpers/verify.js'
import { defaultLLMModel, defaultLLMPlatform } from '../helpers/getModelChat.js'
import { getChatPromptResponse } from '../helpers/llmChain.js'
import { getSpreadsheetContext } from '../tools/liveSpreadsheet.js'
import Conversation from '../../models/conversation.model.js'
import recentMessageExists from '../../utils/recentMessageExists.js'
import { getConversationType } from '../../conversations/index.js'
import missingRequirements from '../../services/eventSetup/missingRequirements.js'
import emailService from '../../services/email.service.js'
import { weekWindow, easternWeekday, easternHour, MS_PER_DAY, type WeekWindow } from './orgSchedule.js'
import { AgentMessageActions } from '../../types/index.types.js'
import type { ConversationEvent, IAgent, IChannel } from '../../types/index.types.js'

// Shared by the cron expression (built below) and respond()'s own day/hour check, so the two
// can never drift apart the way a hardcoded expression string and separate magic numbers could.
const MONDAY = 1
const FRIDAY = 5
const SNAPSHOT_HOUR = 9
const REVIEW_HOUR = 15

type AgentWithLLM = IAgent & { getLLM: () => Promise<unknown> }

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

/* A retry after a mid-job kill happens within the cronAgent job's lockLifetime, far shorter
   than a day, so a digest of this responseKind already posted this recently is certainly this
   same tick re-running, not a legitimate new one — the next legitimate occurrence of either
   tick is a week away either way. Same reasoning as numberCruncher's nightly-snapshot debounce,
   and the same shared recentMessageExists helper periodicAgent's own proactive-agent debounce
   uses (see jobs/handlers/agent.ts) — see jobs/CLAUDE.md's "no natural per-tick id" guidance. */
const DIGEST_DEBOUNCE_MS = 24 * 60 * 60 * 1000

const EVENT_SUMMARY_SELECT = 'name conversationType draft owner eventLinks resources topic properties scheduledTime'

/* Shared by both weekly digests: platform conversations scheduled within `window`, padded a day
   on each side — these boundaries are plain UTC-midnight approximations of Eastern-midnight, off
   by at most the ~4-5h Eastern/UTC offset, and the LLM does the precise date matching from each
   conversation's own scheduledTime anyway, so a full day of slack at each edge costs nothing.
   Fetched with every field buildEventSummaryLines needs, so a matched event can carry the same
   links/resource reminder the lifecycle posts already give an organizer. */
async function findCandidateConversations(window: WeekWindow) {
  return Conversation.find({
    scheduledTime: {
      $gte: new Date(new Date(`${window.startIso}T00:00:00Z`).getTime() - MS_PER_DAY),
      $lte: new Date(new Date(`${window.endIso}T00:00:00Z`).getTime() + MS_PER_DAY)
    }
  })
    .select(EVENT_SUMMARY_SELECT)
    .populate('owner', 'username email')
    .lean()
}

function formatHostedConversations(conversations: { name: string; scheduledTime?: Date; draft?: boolean }[]): string {
  if (conversations.length === 0) return '(none)'
  return conversations
    .map((c) => `- ${c.name} (${c.scheduledTime?.toISOString().slice(0, 10)})${c.draft ? ' [draft]' : ''}`)
    .join('\n')
}

/* Case/whitespace-insensitive: the LLM is asked to copy a candidate's name verbatim, but a
   harmless casing or trailing-space difference shouldn't be enough to silently drop the
   matched event's reminder — only an actual paraphrase/retitling still misses. */
function findConversationByName(conversations: { name: string }[], name?: string) {
  if (!name) return undefined
  const normalized = name.trim().toLowerCase()
  return conversations.find((c) => c.name.trim().toLowerCase() === normalized)
}

/* Appends the same links/missing-requirements/resources reminder the lifecycle posts give an
   organizer (see buildEventSummaryLines) under a matched event's bullet, indented so it reads as
   a sub-block rather than its own list item. No-ops when nothing matched. */
function appendEventSummary(line: string, conversation): string {
  if (!conversation) return line
  const summaryLines = buildEventSummaryLines(conversation, '')
  return summaryLines.length > 0 ? `${line}\n${summaryLines.map((l) => `    ${l}`).join('\n')}` : line
}

const SCHEDULE_REVIEW_SYSTEM_PROMPT = `You are reviewing an organization's schedule of upcoming events to find the ones worth hosting as a live, facilitated conversation on this platform, and to check whether any of them already have one.

**Worth hosting** means anything that is actually a live, interactive group gathering — a public talk, panel, Q&A session, or a meeting/discussion. It does NOT include something that isn't a live gathering at all — a personal calendar block, a deadline or reminder, a holiday, or a pure logistics line item.

For each event in the schedule that falls within the given date range, decide whether it is worth hosting and give one short reason. Also check whether a conversation has already been created on this platform for it — match by event name and date similarity, a platform conversation does not need an exact title match, just a clear correspondence (same topic, same approximate date). When you do find a match, copy \`matchedConversationName\` **exactly** as it appears under "Conversations already hosted on this platform" — do not paraphrase, retitle, or abbreviate it. If the schedule gives a start time — whether in its own column or combined with the date — include it; omit it if no time is given. List only events you can actually identify from the schedule — do not invent events.`

const scheduleReviewSchema = z.object({
  events: z.array(
    z.object({
      eventName: z.string(),
      date: z.string().describe('The event date as given in the schedule, or empty if not given.'),
      startTime: z
        .string()
        .optional()
        .describe('The event start time as given in the schedule (e.g. a separate time column), if available.'),
      suitableForPlatform: z.boolean(),
      reason: z.string().describe('One short sentence explaining the judgment.'),
      hostedHere: z.boolean(),
      matchedConversationName: z.string().optional().describe('The matching platform conversation name, if hostedHere.'),
      isDraft: z.boolean().optional().describe('Whether the matched conversation is still a draft.')
    })
  )
})

/* MM/DD, for the Slack-facing header only — the ISO form is kept everywhere else (the LLM
   prompt, the Mongo date-range query) since it's unambiguous there; this is purely a US
   display convention for the one line a human actually reads first. */
function toUsDate(isoDate: string): string {
  const [, month, day] = isoDate.split('-')
  return `${month}/${day}`
}

/** `(date, startTime)` suffix for one event line — the model returns these as whatever strings
 *  the schedule itself used, which don't need reformatting the way the header's ISO window does. */
function formatEventDateTime(date: string, startTime?: string): string {
  const parts = [date, startTime].filter(Boolean)
  return parts.length > 0 ? ` (${parts.join(', ')})` : ''
}

interface WeeklyDigestEvent {
  eventName: string
  date: string
  startTime?: string
  suitableForPlatform?: boolean
  reason?: string
  hostedHere?: boolean
  matchedConversationName?: string
  isDraft?: boolean
}

interface WeeklyDigestConfig {
  responseKind: string
  weekOffset: 0 | 1
  headerLabel: string
  systemPrompt: string
  userTemplate: string
  schema: z.ZodTypeAny
  buildLine: (event: WeeklyDigestEvent) => string
}

/* Shared by both weekly digests (buildScheduleReviewResponse/buildScheduleSnapshotResponse
   below) — they differ only in the prompt, schema, and per-event line, which each supplies via
   `config`; everything else (debounce, fetching the sheet and candidate conversations in
   parallel, the one structured LLM call, formatting the result into a Slack message) is
   identical. `agent` is taken as a plain argument rather than bound via `this` so TypeScript can
   infer `config`'s type normally — generic inference through `Function.prototype.call` is weak. */
async function runWeeklyDigest(agent: AgentWithLLM, config: WeeklyDigestConfig) {
  const alreadyPosted = await recentMessageExists(
    { conversation: agent.conversation._id, responseKind: config.responseKind },
    DIGEST_DEBOUNCE_MS
  )
  if (alreadyPosted) return []

  const scheduleSheetUrl = agent.agentConfig?.scheduleSheetUrl as string | undefined
  if (!scheduleSheetUrl) return []

  const window = weekWindow(config.weekOffset)
  // Independent of each other — fetched concurrently rather than one after the other.
  const [schedule, candidates] = await Promise.all([
    getSpreadsheetContext(scheduleSheetUrl),
    findCandidateConversations(window)
  ])
  if (!schedule) return []

  const llm = await agent.getLLM()
  const result = (await getChatPromptResponse(
    llm,
    config.systemPrompt,
    config.userTemplate,
    { label: window.label, schedule, hosted: formatHostedConversations(candidates) },
    undefined,
    config.schema
  )) as { events: WeeklyDigestEvent[] }

  if (result.events.length === 0) return []

  const lines = result.events.map((e) => {
    const matched = e.hostedHere ? findConversationByName(candidates, e.matchedConversationName) : undefined
    return appendEventSummary(config.buildLine(e), matched)
  })

  return [
    {
      visible: true,
      message: `:calendar: *${config.headerLabel} — ${toUsDate(window.startIso)} – ${toUsDate(
        window.endIso
      )}*\n\n${lines.join('\n')}`,
      messageType: 'text' as const,
      responseKind: config.responseKind,
      channels: broadcastChannels(agent.conversation.channels)
    }
  ]
}

/* Friday-afternoon behavior: previews next week's events from the configured org schedule
   sheet and flags which look worth hosting here. Read-only reporting — event creation from
   this is a later feature. */
export async function buildScheduleReviewResponse(this: AgentWithLLM) {
  return runWeeklyDigest(this, {
    responseKind: 'weeklyScheduleReview',
    weekOffset: 1,
    headerLabel: 'Schedule review',
    systemPrompt: SCHEDULE_REVIEW_SYSTEM_PROMPT,
    userTemplate: 'Date range to review: {label}\n\n{schedule}\n\nConversations already hosted on this platform:\n{hosted}',
    schema: scheduleReviewSchema,
    buildLine: (e) => {
      const match =
        e.hostedHere && e.matchedConversationName ? ` — hosted as "${escapeLinkText(e.matchedConversationName)}"` : ''
      return `${e.suitableForPlatform ? ':white_check_mark:' : ':heavy_minus_sign:'} *${escapeLinkText(
        e.eventName
      )}*${formatEventDateTime(e.date, e.startTime)}${match}`
    }
  })
}

const SCHEDULE_SNAPSHOT_SYSTEM_PROMPT = `You are comparing an organization's schedule of this week's events against the list of conversations already hosted on this platform, to flag which scheduled events already have a matching conversation here.

Match by event name and date similarity — a platform conversation does not need an exact title match, just a clear correspondence (same topic, same approximate date). When you do find a match, copy \`matchedConversationName\` **exactly** as it appears under "Conversations already hosted on this platform" — do not paraphrase, retitle, or abbreviate it. If the schedule gives a start time — whether in its own column or combined with the date — include it; omit it if no time is given. List only events you can actually identify from the schedule — do not invent events.`

const scheduleSnapshotSchema = z.object({
  events: z.array(
    z.object({
      eventName: z.string(),
      date: z.string().describe('The event date as given in the schedule, or empty if not given.'),
      startTime: z
        .string()
        .optional()
        .describe('The event start time as given in the schedule (e.g. a separate time column), if available.'),
      hostedHere: z.boolean(),
      matchedConversationName: z.string().optional().describe('The matching platform conversation name, if hostedHere.'),
      isDraft: z.boolean().optional().describe('Whether the matched conversation is still a draft.')
    })
  )
})

/* Monday-morning behavior: snapshots this week's events from the configured org schedule
   sheet, cross-referenced against conversations already hosted on this platform. */
export async function buildScheduleSnapshotResponse(this: AgentWithLLM) {
  return runWeeklyDigest(this, {
    responseKind: 'weeklyScheduleSnapshot',
    weekOffset: 0,
    headerLabel: "This week's schedule",
    systemPrompt: SCHEDULE_SNAPSHOT_SYSTEM_PROMPT,
    userTemplate:
      'Date range: {label}\n\nOrg schedule:\n{schedule}\n\nConversations already hosted on this platform:\n{hosted}',
    schema: scheduleSnapshotSchema,
    buildLine: (e) => {
      let marker = ':heavy_minus_sign:'
      if (e.hostedHere) marker = e.isDraft ? ':memo:' : ':white_check_mark:'
      const match =
        e.hostedHere && e.matchedConversationName ? ` — hosted as "${escapeLinkText(e.matchedConversationName)}"` : ''
      return `${marker} *${escapeLinkText(e.eventName)}*${formatEventDateTime(e.date, e.startTime)}${match}`
    }
  })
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
    'created, including drafts, a scheduled event starting within the hour, and a public event ending) to a ' +
    'dedicated admin Slack channel. When a schedule spreadsheet is configured, also posts a Friday preview ' +
    "of next week's events and a Monday snapshot of this week's, each flagged for platform suitability.",
  priority: 100,
  maxTokens: undefined,
  defaultTriggers: {
    /* Standard cron fields match independently, so this fires at all four combinations of
       {9:00, 15:00} x {Mon, Fri} a week — the framework supports only one cron trigger per
       agent (see numberCruncher/agent.ts), so respond() below checks which specific tick it
       got and runs the matching weekly digest, no-opping on the other two incidental ticks.
       Built from the same MONDAY/FRIDAY/SNAPSHOT_HOUR/REVIEW_HOUR constants respond() checks
       against, so the two can never silently drift apart. */
    cron: { expression: `0 ${SNAPSHOT_HOUR},${REVIEW_HOUR} * * ${MONDAY},${FRIDAY}`, timezone: 'America/New_York' }
  },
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
  },

  async evaluate(userMessage = null) {
    return {
      userMessage,
      action: AgentMessageActions.CONTRIBUTE,
      userContributionVisible: true,
      suggestion: undefined
    }
  },

  async respond() {
    const now = new Date()
    const weekday = easternWeekday(now)
    const hour = easternHour(now)

    /* >= rather than ===: a job delayed past its scheduled hour (a backlog, a mid-job kill and
       retry landing in the next hour) should still run that day's digest instead of silently
       missing a whole week — the debounce inside runWeeklyDigest is what stops this from ever
       double-posting, including Monday's own later 15:00 tick acting as a harmless retry
       opportunity if the 9:00 run itself failed. */
    if (weekday === FRIDAY && hour >= REVIEW_HOUR) return buildScheduleReviewResponse.call(this)
    if (weekday === MONDAY && hour >= SNAPSHOT_HOUR) return buildScheduleSnapshotResponse.call(this)
    return []
  }
})
