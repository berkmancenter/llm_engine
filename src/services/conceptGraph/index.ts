import httpStatus from 'http-status'
import mongoose from 'mongoose'
import { traceable } from 'langsmith/traceable'
import logger from '../../config/logger.js'
import ApiError from '../../utils/ApiError.js'
import Conversation from '../../models/conversation.model.js'
import Message from '../../models/message.model.js'
import Poll from '../../models/poll.model/poll.js'
import PollChoice from '../../models/poll.model/choice.js'
import PollResponse from '../../models/poll.model/response.js'
import RealNameRegistry from '../../models/realNameRegistry.model.js'
import Topic from '../../models/topic.model.js'
import User from '../../models/user.model/user.model.js'
import Artifact from '../../models/artifact.model/artifact.js'
import { CONCEPT_GRAPH_ARTIFACT } from '../../models/artifact.model/conceptGraphArtifact.js'
import { getModelChat, coreLLMModel, coreLLMPlatform } from '../../agents/helpers/getModelChat.js'
import { getChatPromptResponse } from '../../agents/helpers/llmChain.js'
import {
  computeParticipation,
  countChannelParticipants,
  computeAudienceEngagement
} from '../conversationAnalytics.service.js'
import artifactService from '../artifact.service.js'
import buildProvenance from '../../utils/provenance.js'
import { LLM_JOB_LOCK_LIFETIME } from '../../jobs/lockLifetime.js'
import { EXTRACTION_PROMPT, EXTRACTION_SCHEMA } from './prompt.js'
import { aliasedKey, assembleGraph, AssemblyReport, ExtractionResult, PollRefMap, SourceRefMap } from './assemble.js'
import { screenForIdentities } from './nameScreen.js'
import { identityIn } from './quoteSafety.js'
import { findMessages, hiddenSetHash } from '../../utils/messageVisibility.js'
import {
  knownConceptLabels,
  payloadToExtraction,
  payloadConversationIds,
  buildSessions,
  SessionConversation,
  resolveConceptAliases,
  KNOWN_CONCEPT_LIMIT,
  CONCEPT_CAP,
  foldedLabels
} from './topicGraph.js'
import { applyRelinks, proposeRelinks } from './relink.js'
import { foldToCap } from './consolidate.js'
import { ConceptGraphPayload, GenerationProvenance, GraphNodeProvenance, IBaseUser } from '../../types/index.types.js'
import schedule from '../../jobs/schedule.js'

/*
 * Builds a ConceptGraphArtifact from an event that has finished.
 *
 * Runs from two places, both of which come through generateConceptGraph: automatically when
 * a conversation stops, via the conceptCartographer agent's conversationStopped handler, and
 * on demand from POST /v1/artifacts/generate. The logic lives here rather than in the agent
 * so the manual path is the same code, not a second implementation that drifts.
 *
 * Re-running is safe and is the intended way to redo a bad extraction: the write goes
 * through artifactService, so a second run appends version 2 to the existing artifact rather
 * than replacing version 1 or creating a duplicate. Both extractions stay readable and
 * comparable.
 */

/* The shared event record an attendee already saw. An allowlist, so a channel added later —
   a moderator backchannel, a DM — is excluded until someone decides otherwise. The graph is
   published to everyone holding the artifact passcode, so it must not be built from
   anything narrower than what the room itself saw. */
export const GRAPH_SOURCE_CHANNELS = ['transcript', 'chat'] as const

/* Rough character budget per model call. Deliberately conservative: the extraction returns
   structured output, and a chunk that overruns the window fails the whole call rather than
   degrading. */
const CHUNK_CHARS = 24_000

/* Below this there is nothing to map, and a graph of two nodes is worse than none. */
const MIN_SOURCE_CHARS = 400

interface GraphSources {
  /* Verbatim message bodies, for the quote checker to compare against. A poll line is never
     added here: it is organizer-authored/aggregate text, not a participant's own words, so it
     is not part of what the quote checker guards against being lifted unquoted. */
  texts: string[]
  /* Messages and polls, chronologically interleaved and tagged [m1], [m2].../[p1], [p2]...,
     which is what the model actually reads. */
  taggedLines: string[]
  /* Tag to message id, so a cited tag becomes real provenance. */
  sourceRefs: SourceRefMap
  /* Tag to poll id, the [p#] counterpart of sourceRefs. */
  pollRefs: PollRefMap
  /* Each poll's tag and bare question text, so a caller can pre-seed an origin prompt that
     guarantees the node exists even on a chunk where the model doesn't bother restating it. */
  polls: { tag: string; pollId: string; question: string }[]
  /* The messages that were read (id and owner), for the provenance record. */
  messages: SourceMessage[]
  knownIdentities: string[]
}

/* A message the graph was read from, as much of it as provenance needs. */
interface SourceMessage {
  _id: unknown
  owner?: unknown
}

/*
 * A reset run's input to the fold, saved at the point extraction and alias resolution finish.
 * Extraction is nondeterministic (the same series yields a different number of concepts run to
 * run), so fold strategies can only be compared fairly on one fixed input. Dev tooling only
 * (scripts/conceptGraphFrozen.ts): nothing in production sets `frozen` or `onExtraction`, and
 * both only take effect on a reset.
 */
export interface FrozenExtraction {
  version: 1
  results: ExtractionResult[]
  texts: string[]
  sourceMessages: SourceMessage[]
  aliases: string[][]
  /* What each event's own graph is assembled against (its texts, tag maps, messages). Optional: a file captured before
     event graphs existed has none, and the event graphs then re-read these from the database, without any model call. */
  eventSources?: EventSources[]
}

/* One event's reading material, in the form a file can hold (tag maps as entry lists). */
export interface EventSources {
  conversationId: string
  texts: string[]
  messages: SourceMessage[]
  sourceRefs: [string, string][]
  pollRefs: [string, string][]
}

/**
 * Formats one poll as the single line the extractor reads: the question, how much of the
 * room responded, and how the responses split. Pure and DB-free so the wording — especially
 * the participation framing — can be tested directly against known counts.
 *
 * @param attendeeCount The tracked headcount to phrase turnout against, or undefined when
 *   that count isn't trustworthy for this conversation (see loadPolls) — in which case the
 *   raw response count is reported on its own rather than paired with a denominator that
 *   might contradict it.
 */
export const formatPollLine = (
  question: string,
  choices: { text: string; count: number }[],
  attendeeCount: number | undefined
): string => {
  const totalResponses = choices.reduce((sum, c) => sum + c.count, 0)
  const tally =
    totalResponses > 0
      ? choices.map((c) => `${c.text} ${c.count} (${Math.round((c.count / totalResponses) * 100)}%)`).join(', ')
      : 'no responses recorded'
  const participationClause =
    attendeeCount !== undefined
      ? `${totalResponses} of ${attendeeCount} attendees responded`
      : `${totalResponses} response${totalResponses === 1 ? '' : 's'}`

  return `Poll (${participationClause}): "${question.trim()}" — ${tally}`
}

/* A poll folded into one line of the event record. Never gated on whether the poll has
   "closed" — generateConceptGraph only ever runs after the conversation itself is inactive
   (see respondPoll's own active-conversation guard in poll.service), so every poll belonging
   to it already has permanently final results. */
const loadPolls = async (conversation): Promise<{ pollId: string; createdAt: Date; text: string; question: string }[]> => {
  const conversationId = new mongoose.Types.ObjectId(conversation._id.toString())
  const polls = (await Poll.find({ conversation: conversationId }).select('title createdAt').lean().exec()) as unknown as {
    _id: mongoose.Types.ObjectId
    title: string
    createdAt: Date
  }[]
  if (polls.length === 0) return []

  const pollIds = polls.map((p) => p._id)
  const [choices, responses] = await Promise.all([
    PollChoice.find({ poll: { $in: pollIds } })
      .select('poll text')
      .lean()
      .exec(),
    PollResponse.find({ poll: { $in: pollIds } })
      .select('poll choice')
      .lean()
      .exec()
  ])

  const choicesByPoll = new Map<string, { id: string; text: string }[]>()
  for (const choice of choices) {
    const key = choice.poll.toString()
    const list = choicesByPoll.get(key) ?? []
    list.push({ id: choice._id.toString(), text: choice.text })
    choicesByPoll.set(key, list)
  }
  const countByChoiceId = new Map<string, number>()
  for (const response of responses) {
    const key = response.choice.toString()
    countByChoiceId.set(key, (countByChoiceId.get(key) ?? 0) + 1)
  }

  /* The attendee denominator, computed once for the conversation and reused for every poll
     in it — see conversationAnalytics.service.ts. Trusted only when tracked participation
     actually reconciles with who posted (postersExceedTrackedSessions false) and there is a
     real tracked headcount to divide by (participantCount > 0); otherwise an "of N attendees"
     framing would either contradict the room's own poster count or imply a headcount that
     was never actually tracked, so the response count is reported on its own instead. */
  const participation = await computeParticipation(conversationId)
  const channelParticipantCount = await countChannelParticipants(conversation)
  const engagement = computeAudienceEngagement(participation.posterCount, channelParticipantCount)
  const attendeeCount =
    !engagement.postersExceedTrackedSessions && engagement.participantCount > 0 ? engagement.participantCount : undefined

  return polls.map((poll) => {
    const question = poll.title.trim()
    const pollChoices = (choicesByPoll.get(poll._id.toString()) ?? []).map((c) => ({
      text: c.text,
      count: countByChoiceId.get(c.id) ?? 0
    }))
    /* Poll voting isn't gated the same way message-posting participation is, so a
       specific poll's own response count can exceed the conversation-level attendeeCount
       above. Reconciled per poll rather than trusting the shared denominator everywhere:
       when a poll's own responses outnumber it, the count would contradict itself ("12 of
       10 attendees responded"), so that poll falls back to reporting its raw response
       count instead. */
    const totalResponses = pollChoices.reduce((sum, c) => sum + c.count, 0)
    const trustedAttendeeCount = attendeeCount !== undefined && totalResponses > attendeeCount ? undefined : attendeeCount
    return {
      pollId: poll._id.toString(),
      createdAt: poll.createdAt,
      text: formatPollLine(question, pollChoices, trustedAttendeeCount),
      question
    }
  })
}

/*
 * Every name a topic knows, for the attribution check.
 *
 * Scoped to the whole topic, never to one conversation, and that is a correctness
 * requirement rather than convenience. Session two can name someone who only ever spoke in
 * session one — an organizer, a returning participant — and a check that only knew session
 * two's roster would pass that name straight through. The union is the only list that makes
 * the Chatham House guarantee hold for a series, and it costs one extra query.
 *
 * Three registers, because a participant can appear under any of them: the pseudonym they
 * posted under, a real name reserved in RealNameRegistry when a conversation runs with real
 * names on, and the presenters and moderators named on each conversation record.
 */
const collectKnownIdentities = async (conversations): Promise<string[]> => {
  const identities = new Set<string>()
  const conversationIds = conversations.map((c) => c._id)

  for (const conversation of conversations) {
    for (const profile of [...(conversation.presenters ?? []), ...(conversation.moderators ?? [])]) {
      if (profile?.name) identities.add(profile.name)
      if (profile?.alternateName) identities.add(profile.alternateName)
    }
  }

  const reservations = await RealNameRegistry.find({ conversationId: { $in: conversationIds } })
    .select('normalizedPseudonym')
    .lean()
    .exec()
  for (const reservation of reservations)
    if (reservation.normalizedPseudonym) identities.add(reservation.normalizedPseudonym)

  /* Pseudonyms of everyone who posted anywhere in the topic. Read off the users rather than
     the messages so an inactive pseudonym still counts — a name is identifying whether or
     not it is the one currently displayed. */
  const posters = await Message.distinct('owner', { conversation: { $in: conversationIds } }).exec()
  if (posters.length > 0) {
    const users = await User.find({ _id: { $in: posters } })
      .select('pseudonyms.pseudonym')
      .lean()
      .exec()
    for (const user of users) for (const p of user.pseudonyms ?? []) if (p?.pseudonym) identities.add(p.pseudonym)
  }

  return [...identities]
}

/* Every conversation under a topic, with just the fields the identity union and loadSources'
   poll lookup need. */
const topicConversations = async (topicId) =>
  Conversation.find({ topic: topicId })
    .select('name presenters moderators topic agents channels startTime scheduledTime')
    .lean()
    .exec()

/* One message or poll, ordered and tagged together. Pure and DB-free — see
   interleaveSources — so the ordering and tagging can be tested directly against synthetic
   timestamps rather than through a database. */
type SourceItem =
  | { kind: 'message'; createdAt: Date; body: string; messageId: string }
  | { kind: 'poll'; createdAt: Date; text: string; pollId: string; question: string }

/**
 * Interleaves messages and polls into one createdAt-ordered sequence and tags each line for
 * citation — a poll in the position it was actually posted, alongside the chat that led up
 * to and followed it, which is what lets a contribution attach to it. Messages and polls tag
 * independently ([m1], [m2]... / [p1], [p2]...) so a cited tag's prefix alone says which map
 * to resolve it against.
 */
export const interleaveSources = (items: SourceItem[]): Omit<GraphSources, 'knownIdentities' | 'messages'> => {
  const ordered = [...items].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())

  const texts: string[] = []
  const taggedLines: string[] = []
  const sourceRefs: SourceRefMap = new Map()
  const pollRefs: PollRefMap = new Map()
  const polls: { tag: string; pollId: string; question: string }[] = []
  let messageIndex = 0
  let pollIndex = 0
  for (const item of ordered) {
    if (item.kind === 'message') {
      messageIndex += 1
      const tag = `m${messageIndex}`
      texts.push(item.body)
      /* No speaker labels on these lines, deliberately. The model cannot reveal an identity
         it was never shown, which makes the Chatham House guarantee structural here rather
         than something the prompt has to talk it out of. */
      taggedLines.push(`[${tag}] ${item.body}`)
      sourceRefs.set(tag, item.messageId)
    } else {
      pollIndex += 1
      const tag = `p${pollIndex}`
      taggedLines.push(`[${tag}] ${item.text}`)
      pollRefs.set(tag, item.pollId)
      polls.push({ tag, pollId: item.pollId, question: item.question })
    }
  }

  return { texts, taggedLines, sourceRefs, pollRefs, polls }
}

/** The messages and polls one conversation contributes, interleaved chronologically and
    tagged for citation. */
const loadSources = async (conversation, knownIdentities: string[]): Promise<GraphSources> => {
  // 'model' audience: hidden messages never feed the extraction
  const messages = await findMessages(
    conversation._id,
    'model',
    { channels: { $in: [...GRAPH_SOURCE_CHANNELS] }, visible: { $ne: false } },
    { select: 'body fromAgent createdAt owner', sort: { createdAt: 1 }, lean: true }
  )

  /* Agent messages are excluded: an assistant's own summaries and prompts are not the
     room's thinking, and mapping them would feed the model's earlier output back in as if
     participants had said it. */
  const usable = messages.filter((m) => !m.fromAgent && typeof m.body === 'string' && m.body.trim().length > 0)
  const polls = await loadPolls(conversation)

  const items: SourceItem[] = [
    ...usable.map(
      (m): SourceItem => ({
        kind: 'message',
        createdAt: m.createdAt as unknown as Date,
        body: (m.body as string).trim(),
        messageId: m._id!.toString()
      })
    ),
    ...polls.map(
      (p): SourceItem => ({ kind: 'poll', createdAt: p.createdAt, text: p.text, pollId: p.pollId, question: p.question })
    )
  ]

  return { ...interleaveSources(items), messages: usable, knownIdentities }
}

/* Packs whole messages into chunks, never splitting one, so a statement is always judged
   against the message it came from rather than half of it. */
export const chunkSources = (texts: string[], limit = CHUNK_CHARS): string[] => {
  const chunks: string[] = []
  let current = ''
  for (const text of texts) {
    if (current && current.length + text.length + 1 > limit) {
      chunks.push(current)
      current = ''
    }
    current = current ? `${current}\n${text}` : text
  }
  if (current) chunks.push(current)
  return chunks
}

const extractFromChunk = async (
  llm,
  chunk: string,
  conversationId: string,
  index: number,
  knownConcepts: string[] = []
): Promise<ExtractionResult> => {
  /* Tagged the way the stop-time summary is, so numberCruncher attributes this spend to the
     conversation it maps and groups it with the rest of the post-event work. */
  const result = await traceable(
    async () =>
      getChatPromptResponse(
        llm,
        EXTRACTION_PROMPT,
        'Concepts this series has already established:\n{knownConcepts}\n\nEvent record:\n\n{chunk}',
        {
          chunk,
          knownConcepts: knownConcepts.length > 0 ? knownConcepts.join('\n') : '(none — this is the first event mapped)'
        },
        undefined,
        EXTRACTION_SCHEMA
      ),
    { name: 'conceptGraphExtraction', metadata: { conversationId, costPhase: 'postEvent' as const, chunk: index } }
  )()
  return result as ExtractionResult
}

export interface ExtractionStats {
  retries: number
  skipped: number
}

const isEmptyExtraction = (result?: ExtractionResult | null) =>
  !result || ((result.concepts ?? []).length === 0 && (result.contributions ?? []).length === 0)

/*
 * One chunk's extraction, retried once if the first attempt throws (the model's answer was not
 * parseable, say) or comes back with nothing at all. A flaky chunk otherwise silently costs a
 * whole slice of an event. Still fail-open: after the retry the error is rethrown for the caller
 * to log and skip, except that an answer which is empty twice is returned as is, since a chunk
 * can genuinely hold no concepts.
 */
export const extractWithRetry = async (
  extract: () => Promise<ExtractionResult>,
  label: string,
  onRetry: () => void
): Promise<ExtractionResult> => {
  let firstFailure: unknown
  try {
    const first = await extract()
    if (!isEmptyExtraction(first)) return first
    firstFailure = 'empty extraction'
  } catch (error) {
    firstFailure = error
  }
  onRetry()
  logger.warn(`conceptGraph: ${label} failed (${firstFailure}), retrying once`)
  return extract()
}

/* The series graph as it stands, for vocabulary and for relinking. */
const currentTopicGraph = async (topicId?: string) => {
  if (!topicId) return { artifact: null, payload: undefined as ConceptGraphPayload | undefined }
  const artifact = await Artifact.findOne({
    topic: topicId,
    scope: 'topic',
    __t: CONCEPT_GRAPH_ARTIFACT,
    isDeleted: { $ne: true }
  })
    .sort('createdAt')
    .populate('currentVersion')
    .exec()
  return { artifact, payload: (artifact?.currentVersion as { payload?: ConceptGraphPayload } | undefined)?.payload }
}

/*
 * Runs the model-based Chatham House screen over every piece of free text in an assembled
 * graph, and returns the graph with whatever it flagged removed.
 *
 * What gets removed is the smallest thing carrying the risk. A flagged statement costs its
 * sentence but keeps its edge — the relationship is structural information, while the prose
 * is the only part that can name someone. A flagged concept label or prompt text has no
 * safe remainder, so the node goes, and anything left dangling goes with it.
 *
 * Returns a new payload and a new report rather than editing the ones passed in, so the
 * pre-screen graph stays intact for logging and for anyone debugging what the screen took.
 */
const applyIdentityScreen = async (
  llm,
  payload: ConceptGraphPayload,
  conversationId: string,
  report: AssemblyReport
): Promise<{ payload: ConceptGraphPayload; report: AssemblyReport }> => {
  /* Screened together in one call, tracked by what each line came from so a flag can be
     turned back into the right removal. */
  const candidates: {
    text: string
    kind: 'statement' | 'concept' | 'gloss' | 'prompt' | 'foldedLabel' | 'foldedGloss'
    id: string
  }[] = [
    ...payload.contributions
      .filter((c) => c.statement)
      .map((c) => ({ text: c.statement!, kind: 'statement' as const, id: c.id })),
    ...payload.concepts.map((c) => ({ text: c.label, kind: 'concept' as const, id: c.id })),
    /* Free-form model prose, same risk category as a statement — screened the same way,
       and the same "smallest thing that carries the risk" rule applies: a flagged gloss
       costs its own sentence, not the concept it describes. */
    ...payload.concepts.filter((c) => c.gloss).map((c) => ({ text: c.gloss!, kind: 'gloss' as const, id: c.id })),
    ...payload.originPrompts.map((p) => ({ text: p.text, kind: 'prompt' as const, id: p.id })),
    /* A folded concept's label and gloss were screened while it was still on the surface, but
       a later event can extract it again, and that wording has only been through assembly's
       exact checks. Same rules as a concept's own. */
    ...(payload.foldedConcepts ?? []).map((f) => ({ text: f.label, kind: 'foldedLabel' as const, id: f.id })),
    ...(payload.foldedConcepts ?? [])
      .filter((f) => f.gloss)
      .map((f) => ({ text: f.gloss!, kind: 'foldedGloss' as const, id: f.id }))
  ]

  const flagged = await screenForIdentities(
    llm,
    candidates.map((c) => c.text),
    conversationId
  )
  if (flagged.size === 0) return { payload, report }

  const flaggedOf = (kind: string) =>
    new Set(
      [...flagged]
        .map((i) => candidates[i])
        .filter((c) => c?.kind === kind)
        .map((c) => c.id)
    )
  const unsafeStatements = flaggedOf('statement')
  const unsafeConcepts = flaggedOf('concept')
  const unsafeGlosses = flaggedOf('gloss')
  const unsafePrompts = flaggedOf('prompt')
  const unsafeFoldedLabels = flaggedOf('foldedLabel')
  const unsafeFoldedGlosses = flaggedOf('foldedGloss')
  const unsafeFoldedLabelText = new Set(
    (payload.foldedConcepts ?? []).filter((f) => unsafeFoldedLabels.has(f.id)).map((f) => f.label)
  )

  const concepts = payload.concepts
    .filter((c) => !unsafeConcepts.has(c.id))
    .map((c) => {
      const { origin, gloss, foldedFrom, ...rest } = c
      const safeFoldedFrom = foldedFrom?.filter((label) => !unsafeFoldedLabelText.has(label))
      return {
        ...rest,
        ...(gloss && !unsafeGlosses.has(c.id) && { gloss }),
        ...(safeFoldedFrom?.length && { foldedFrom: safeFoldedFrom }),
        ...(origin && !unsafePrompts.has(origin) && { origin })
      }
    })
  const originPrompts = payload.originPrompts.filter((p) => !unsafePrompts.has(p.id))
  const contributions = payload.contributions
    .filter((k) => !k.concepts.some((id) => unsafeConcepts.has(id)))
    .map((k) => {
      const { statement, origin, ...rest } = k
      return {
        ...rest,
        ...(statement && !unsafeStatements.has(k.id) && { statement }),
        ...(origin && !unsafePrompts.has(origin) && { origin })
      }
    })

  /* A record goes with its label, or with the concept it was folded into; it keeps only the
     contributions still standing. */
  const keptConceptIds = new Set(concepts.map((c) => c.id))
  const keptContributionIds = new Set(contributions.map((k) => k.id))
  const foldedConcepts = (payload.foldedConcepts ?? [])
    .filter((f) => !unsafeFoldedLabels.has(f.id) && keptConceptIds.has(f.foldedInto))
    .map((f) => {
      const { gloss, contributions: folded, ...rest } = f
      const kept = folded?.filter((id) => keptContributionIds.has(id))
      return {
        ...rest,
        ...(gloss && !unsafeFoldedGlosses.has(f.id) && { gloss }),
        ...(kept?.length && { contributions: kept })
      }
    })

  return {
    payload: { concepts, contributions, originPrompts, ...(foldedConcepts.length > 0 && { foldedConcepts }) },
    report: {
      ...report,
      droppedFoldedConcepts: report.droppedFoldedConcepts + ((payload.foldedConcepts?.length ?? 0) - foldedConcepts.length),
      droppedConcepts: report.droppedConcepts + unsafeConcepts.size,
      droppedContributions: report.droppedContributions + (payload.contributions.length - contributions.length),
      droppedStatements: report.droppedStatements + unsafeStatements.size,
      droppedGlosses: report.droppedGlosses + unsafeGlosses.size + unsafeFoldedGlosses.size,
      droppedOriginPrompts: report.droppedOriginPrompts + unsafePrompts.size
    }
  }
}

/* The conversation's own concept graph artifact (the oldest live one, as saveEventGraph picks it), with its current version. */
const currentEventGraph = async (conversationId: string) => {
  const artifact = await Artifact.findOne({
    conversation: conversationId,
    __t: CONCEPT_GRAPH_ARTIFACT,
    isDeleted: { $ne: true }
  })
    .sort('createdAt')
    .populate('currentVersion')
    .exec()
  const version = artifact?.currentVersion as
    | { payload?: ConceptGraphPayload; provenance?: { hiddenSetHash?: string } }
    | undefined
  return { artifact, payload: version?.payload, hiddenHash: version?.provenance?.hiddenSetHash }
}

/*
 * The folds an event's previous version made, as an extraction result that carries nothing else, or undefined when
 * there are none to carry (no previous version, or one written before folds existed and under the cap).
 *
 * Event graph folds are sticky on an ordinary re-run, the way the series' are: every fold record of the previous version seeds assembly, so a member that is extracted again lands under the same
 * survivor instead of being regrouped. What is NOT carried is the previous version's concepts and contributions: a re-run
 * re-reads the event, so the new extraction is the content and the old folds only decide how it is grouped. The
 * contribution ids on the records are dropped for the same reason (the members' own contributions are re-pointed by
 * assembly). A reset never calls this: it re-extracts and refolds from scratch.
 */
const stickyFolds = (prior?: ConceptGraphPayload): ExtractionResult | undefined => {
  if (!prior?.foldedConcepts?.length) return undefined
  const foldedConcepts = (payloadToExtraction(prior).foldedConcepts ?? []).map((record) => ({
    ...record,
    contributions: undefined
  }))
  return foldedConcepts.length > 0 ? { concepts: [], contributions: [], originPrompts: [], foldedConcepts } : undefined
}

/* The previous version's payload of an event's graph, to take its folds from; undefined when there is none, or when the
   hidden set has changed since it was written (its labels and glosses could carry what has been hidden since, so, as for
   the series, it is not merged and the event is regrouped from its readable messages alone). */
const priorEventFolds = async (conversationId: string): Promise<ConceptGraphPayload | undefined> => {
  const { payload, hiddenHash } = await currentEventGraph(conversationId)
  if (!payload?.foldedConcepts?.length) return undefined
  const now = await hiddenSetHash([conversationId])
  return (hiddenHash ?? (await hiddenSetHash([]))) === now ? payload : undefined
}

/*
 * Assembles one event's graph from its extraction, screens it for identities, and folds it down to CONCEPT_CAP.
 * Shared by the event's own run (generateConceptGraph) and by a series backfill or reset, so an event graph is built the
 * same way wherever it comes from.
 *
 * An event graph is held to the same hard cap as the series, with the same machinery (foldToCap: exact-number asks,
 * overshoot reject/trim, the soft member cap, the opposed-positions veto, the deterministic fallback with forced
 * marking), and the order is the series' own: assemble, identity screen, then fold. Folding writes no text, so nothing
 * needs screening again. An event is one session, so foldToCap (scope 'event') skips its per-session and bridging
 * stages and goes straight to grouping rounds; at or under the cap it is not called at all. What was grouped stays
 * readable in the graph's own foldedConcepts records.
 *
 * `prior` is the event's previous version (an ordinary re-run, not a reset): its folds are re-applied, see stickyFolds.
 * The series never reads the folded result: it folds from the unfolded extraction it was handed.
 */
const buildEventGraph = async (
  llm,
  results: ExtractionResult[],
  source: {
    texts: string[]
    knownIdentities: string[]
    conversationId: string
    sourceRefs: SourceRefMap
    pollRefs: PollRefMap
  },
  prior?: ConceptGraphPayload
) => {
  const { texts, knownIdentities, conversationId, sourceRefs, pollRefs } = source
  const sticky = stickyFolds(prior)
  const assembled = assembleGraph(
    sticky ? [sticky, ...results] : results,
    { sourceTexts: texts, knownIdentities },
    { conversationId, sourceRefs, pollRefs }
  )
  /* The exact checks inside assembleGraph have run by here; this is the pass that catches
     what no list could — an unrecorded name, an identifying affiliation. Only the free text
     is screened, since ids carry no prose. */
  const screened = await applyIdentityScreen(llm, assembled.payload, conversationId, assembled.report)
  if (screened.payload.concepts.length <= CONCEPT_CAP) return screened
  return foldToCap(
    llm,
    screened.payload,
    screened.report,
    { sourceTexts: texts, knownIdentities },
    conversationId,
    undefined,
    undefined,
    'event'
  )
}

/* The reader-facing sentence for what a fold did, never using the word "folded": the series and event notes share it. */
const groupedNote = (report: AssemblyReport) => {
  if (report.foldedConcepts <= 0) return ''
  const forced = report.forcedFolds > 0 ? ` (${report.forcedFolds} grouped automatically)` : ''
  return (
    ` — grouped ${report.foldedConcepts} concept${report.foldedConcepts === 1 ? '' : 's'}${forced} into ` +
    `related themes to stay within ${CONCEPT_CAP}; each is still listed under the theme it was grouped into${
      report.repairMoved > 0 ? `; regrouped ${report.repairMoved} for fit` : ''
    }`
  )
}

/* Counters for the logs (internal wording is fine there). */
const foldSummary = (report: AssemblyReport) =>
  `folded ${report.foldedConcepts} (forced ${report.forcedFolds}; stages: session ${report.sessionStageFolds}, ` +
  `bridge ${report.bridgeStageFolds}, tighten ${report.tightenFolds}; overshoot rejected ${report.overshootRejections}, ` +
  `trimmed ${report.overshootTrims}; over-5 survivors ${report.oversizedSurvivors}; collapsed contributions ` +
  `${report.collapsedContributions}, duplicates ${report.duplicateContributions}, statements lost ${report.collapsedStatements}; repair checked ${report.repairChecked}, misfits ${report.repairMisfits}, ` +
  `moved ${report.repairMoved}, rounds ${report.repairRounds})`

/* Writes an event graph as a version of the conversation's graph artifact, creating the artifact when it has none. */
const saveEventGraph = async (
  conversation: { _id: unknown; name?: string },
  graph: { payload: ConceptGraphPayload; note: string; provenance: GenerationProvenance },
  caller: IBaseUser
) => {
  const conversationId = String(conversation._id)
  /* Append to this conversation's existing graph if it has one, so a re-run is version 2
     rather than a second artifact sitting beside the first. */
  const existing = await Artifact.findOne({
    conversation: conversationId,
    __t: CONCEPT_GRAPH_ARTIFACT,
    isDeleted: { $ne: true }
  })
    .sort('createdAt')
    .exec()
  if (existing) {
    const version = await artifactService.appendVersion(existing._id!.toString(), graph, caller)
    return { artifact: existing, version }
  }
  return artifactService.createArtifact(
    {
      type: CONCEPT_GRAPH_ARTIFACT,
      conversationId,
      title: `Concept map — ${conversation.name}`,
      description: 'Concepts the event turned on, and how the discussion related them. Generated after the event.',
      ...graph
    },
    caller
  )
}

const eventNote = (messageCount: number, withSeries = false, report?: AssemblyReport) =>
  `Generated from ${messageCount} message${messageCount === 1 ? '' : 's'} in the event record${
    withSeries ? ', together with the series graph' : ''
  }${report ? groupedNote(report) : ''}`

/* The conversation a backfill extraction result was read from: its nodes carry that stamp (see the backfill loop). */
const resultConversation = (result: ExtractionResult): string | undefined =>
  [...result.concepts, ...result.contributions, ...result.originPrompts]
    .map((node) => node.provenance?.conversationId)
    .find(Boolean)

/* A backfill result with the conversation stamp removed, so assembly can resolve each node's own message from the
   conversation's tag map, as it does for an event's own run. A poll seed keeps its provenance: it names its poll. */
const unstamped = <T extends { provenance?: GraphNodeProvenance }>(node: T): T => {
  if (!node.provenance || node.provenance.pollId) return node
  const rest = { ...node }
  delete rest.provenance
  return rest
}

const toEventSources = (conversationId: string, sources: GraphSources): EventSources => ({
  conversationId,
  texts: sources.texts,
  messages: sources.messages,
  sourceRefs: [...sources.sourceRefs],
  pollRefs: [...sources.pollRefs]
})

/*
 * Gives every event of a series its own graph, from the extraction a series backfill or reset already holds: no
 * further extraction call, only the identity screen per event. An event with too little content, or nothing that
 * survives assembly, gets no artifact (as with its own run), and one that fails is logged and left out rather than
 * failing the series. Returns the conversation id to artifact id map the series' sessions link to.
 * Events are not expected to exceed ~15 in a series, so they are written one after another with no batching.
 */
const writeEventGraphs = async (
  llm,
  backfillResults: ExtractionResult[],
  conversations: { _id: unknown; name?: string }[],
  knownIdentities: string[],
  eventSources: EventSources[] | undefined,
  caller: IBaseUser,
  /* An ordinary backfill re-applies each event's previous folds (see stickyFolds); a reset, or a rebuild after the hidden set
     changed, re-extracts and refolds every event from scratch. */
  carryFolds = false
) => {
  const written = new Map<string, string>()
  const stored = new Map((eventSources ?? []).map((e) => [e.conversationId, e]))
  for (const conversation of conversations) {
    const conversationId = String(conversation._id)
    try {
      const eventResults = backfillResults
        .filter((r) => resultConversation(r) === conversationId)
        .map((r) => ({
          concepts: r.concepts.map(unstamped),
          contributions: r.contributions.map(unstamped),
          originPrompts: r.originPrompts.map(unstamped)
        }))
      if (eventResults.length === 0) continue
      /* A file captured before event graphs existed has no per-event sources: read them again (database only). */
      const sources =
        stored.get(conversationId) ?? toEventSources(conversationId, await loadSources(conversation, knownIdentities))
      const totalChars = sources.texts.reduce((sum, t) => sum + t.length, 0)
      if (totalChars < MIN_SOURCE_CHARS) {
        logger.info(
          `conceptGraph: conversation ${conversationId} has too little content for its own graph (${totalChars} chars)`
        )
        continue
      }
      const { payload, report } = await buildEventGraph(
        llm,
        eventResults,
        {
          texts: sources.texts,
          knownIdentities,
          conversationId,
          sourceRefs: new Map(sources.sourceRefs),
          pollRefs: new Map(sources.pollRefs)
        },
        carryFolds ? await priorEventFolds(conversationId) : undefined
      )
      logger.info(
        `conceptGraph: ${conversationId} (with its series) -> ${payload.concepts.length} concepts (cap ${CONCEPT_CAP}), ` +
          `${payload.contributions.length} contributions (dropped ${report.droppedConcepts} concepts, ` +
          `${report.droppedContributions} contributions, ${report.droppedStatements} statements; ${foldSummary(report)})`
      )
      if (payload.contributions.length === 0) {
        logger.info(`conceptGraph: nothing survived assembly for ${conversationId}, not writing an artifact`)
        continue
      }
      const provenance = await buildProvenance('conceptGraph', [conversationId], sources.messages)
      const { artifact } = await saveEventGraph(
        conversation,
        { payload, note: eventNote(sources.texts.length, true, report), provenance },
        caller
      )
      written.set(conversationId, String(artifact!._id))
    } catch (error) {
      logger.warn(`conceptGraph: could not write the graph of conversation ${conversationId} with its series: ${error}`)
    }
  }
  return written
}

/* The event graph artifact each of these conversations (of this topic) has, by conversation id. The oldest wins, as
   in saveEventGraph. Looked up rather than carried, so a refinement keeps links the previous version had and finds
   those an earlier version predates; an artifact with no version yet (a claim in flight) is not linked. */
const eventGraphIds = async (topicId: string, conversationIds: string[]): Promise<Map<string, string>> => {
  const artifacts = await Artifact.find({
    topic: topicId,
    scope: 'conversation',
    conversation: { $in: conversationIds },
    __t: CONCEPT_GRAPH_ARTIFACT,
    isDeleted: { $ne: true },
    currentVersion: { $exists: true }
  })
    .sort('createdAt')
    .select('conversation')
    .lean()
    .exec()
  const ids = new Map<string, string>()
  for (const a of artifacts) {
    const key = String(a.conversation)
    if (!ids.has(key)) ids.set(key, String(a._id))
  }
  return ids
}

/**
 * Builds the graph for a finished conversation and writes it as an artifact version.
 *
 * @param conversationId The conversation to map.
 * @param caller The agent or user the write is attributed to; must be able to write
 *   artifacts for this conversation (see artifact.service's authorizeArtifactWrite).
 * @returns The artifact and the version written, or null when there was nothing to map.
 */
export const generateConceptGraph = async (conversationId: string, caller: IBaseUser) => {
  const conversation = await Conversation.findById(conversationId)
    .select('name presenters moderators topic agents channels')
    .lean()
    .exec()
  if (!conversation) {
    throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${conversationId} not found`)
  }

  /* Screened against every name the whole topic knows, not just this conversation's — see
     collectKnownIdentities. A conversation with no topic falls back to itself. */
  const siblings = conversation.topic ? await topicConversations(conversation.topic) : []
  const knownIdentities = await collectKnownIdentities(
    siblings.length > 0 ? siblings : [{ ...conversation, _id: conversationId }]
  )
  const { texts, taggedLines, sourceRefs, pollRefs, polls, messages } = await loadSources(
    { ...conversation, _id: conversationId },
    knownIdentities
  )
  const totalChars = texts.reduce((sum, t) => sum + t.length, 0)
  if (totalChars < MIN_SOURCE_CHARS) {
    logger.info(`conceptGraph: conversation ${conversationId} has too little content to map (${totalChars} chars)`)
    return null
  }

  const llm = await getModelChat(coreLLMPlatform, coreLLMModel, { maxTokens: 4000 })
  /* Offer this event the vocabulary the series has already built, so its contributions can
     reach concepts established before it rather than staying sealed inside this transcript.
     The topic refinement reuses this same extraction, so the crossings come through for free. */
  const topicIdForVocabulary = conversation.topic?.toString()
  const { payload: seriesPayload } = await currentTopicGraph(topicIdForVocabulary)
  const knownConcepts = knownConceptLabels(seriesPayload)
  const chunks = chunkSources(taggedLines)
  const results: ExtractionResult[] = []
  const stats: ExtractionStats = { retries: 0, skipped: 0 }
  for (const [index, chunk] of chunks.entries()) {
    try {
      results.push(
        await extractWithRetry(
          () => extractFromChunk(llm, chunk, conversationId, index, knownConcepts),
          `chunk ${index} of ${chunks.length} for ${conversationId}`,
          () => {
            stats.retries += 1
          }
        )
      )
    } catch (error) {
      stats.skipped += 1
      /* One chunk failing costs that slice of the event, not the whole map. The graph is a
         summary, so a partial one is still worth writing — and the alternative is throwing
         away every chunk that did succeed. */
      logger.warn(`conceptGraph: chunk ${index} of ${chunks.length} failed for ${conversationId}: ${error}`)
    }
  }
  if (results.length === 0) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Concept graph extraction produced nothing')
  }

  /* Guarantees a poll's question becomes an origin prompt even on a chunk where the model
     didn't bother restating it — safe to double up with whatever the model itself produced,
     since promptIdByText's canonical-text dedup in assembleGraph collapses the two. */
  if (polls.length > 0) {
    results.unshift({
      concepts: [],
      contributions: [],
      originPrompts: polls.map((p) => ({ text: p.question, sourceRefs: [p.tag] }))
    })
  }

  const { payload, report } = await buildEventGraph(
    llm,
    results,
    {
      texts,
      knownIdentities,
      conversationId,
      sourceRefs,
      pollRefs
    },
    await priorEventFolds(conversationId)
  )
  logger.info(
    `conceptGraph: ${conversationId} -> ${payload.concepts.length} concepts (cap ${CONCEPT_CAP}), ` +
      `${payload.contributions.length} contributions, ${payload.originPrompts.length} prompts ` +
      `(dropped ${report.droppedConcepts} concepts, ${report.droppedContributions} contributions, ` +
      `${report.droppedStatements} statements, ${report.droppedOriginPrompts} prompts; merged ${report.mergedConcepts}; ` +
      `${foldSummary(report)})`
  )

  if (payload.contributions.length === 0) {
    logger.info(`conceptGraph: nothing survived assembly for ${conversationId}, not writing an artifact`)
    return null
  }

  const note = eventNote(texts.length, false, report)
  // every message the extraction read (hidden ones were already left out by loadSources)
  const provenance = await buildProvenance('conceptGraph', [conversationId], messages)

  /* The raw extraction rides along so a topic refinement triggered by the same event can
     merge it without paying for the transcript to be read a second time. */
  const { artifact, version } = await saveEventGraph(
    { _id: conversationId, name: conversation.name },
    { payload, note, provenance },
    caller
  )
  return { artifact, version, report, results, knownIdentities, texts, pollRefs, sourceMessages: messages }
}

/**
 * Folds one event's understanding into its topic's graph, and saves the result as a version.
 *
 * A series unfolds over time, so the topic graph is refined rather than rebuilt: the
 * existing graph is read back into extraction form, merged with what is new, and written as
 * the next version. Each event therefore leaves one version behind, and the sequence of
 * versions is a record of how the series' understanding developed — which is the thing a
 * rebuild-from-scratch approach cannot give you at any price.
 *
 * @param topicId The topic whose graph to refine.
 * @param caller Agent or user the write is attributed to.
 * @param incoming Extraction already paid for by a conversation-level run, plus the source
 *   texts it was checked against. Omit to read every conversation in the topic from
 *   scratch, which is how a series that predates this feature gets backfilled.
 * @param options.reset Recompute from the raw transcripts alone, ignoring the graph's current
 *   version as a merge source. An ordinary re-run still folds the current version in — see
 *   `prior` below — which is right for redoing a bad extraction but means a past fold or a
 *   too-low CONCEPT_CAP can never be undone by just raising the cap and re-running: every
 *   fold the current version holds is re-applied (a folded concept stays folded even when a
 *   later event extracts it again), and the folded concept survives only as its
 *   `foldedConcepts` record (or, on a version from before those, a label in its survivor's
 *   `foldedFrom`). Reset exists for that one case, is never sent by the client, and is not
 *   meant to be routine — every conversation gets re-read and re-merged from nothing, so it
 *   costs what a full backfill costs. The pre-reset graph is never lost either way: this
 *   still writes through `appendVersion`, so it stays in the artifact's version history.
 */
export const refineTopicGraph = async (
  topicId: string,
  caller: IBaseUser,
  incoming?: {
    results: ExtractionResult[]
    texts: string[]
    knownIdentities: string[]
    conversationId?: string
    pollRefs?: PollRefMap
    sourceMessages?: SourceMessage[]
  },
  /* `onConversation` is called once per conversation the backfill reads, so a caller running
     this inside a locked job can renew its lock as it goes: a long series can outlast the
     lock otherwise. A failure in it is logged, never allowed to fail the run. */
  options?: {
    reset?: boolean
    onConversation?: () => void | Promise<void>
    /* Dev tooling seam, off by default: on a reset, fold from this saved extraction instead of reading
       the transcripts and calling the extractor and alias resolution again. */
    frozen?: FrozenExtraction
    /* Dev tooling seam, off by default: on a reset that extracted, receives what was extracted. */
    onExtraction?: (extraction: FrozenExtraction) => void
    /* Set false to skip writing the events' own graphs (default true). Only a dev control: it lets a test or a comparison
       show that the series graph does not depend on the event graphs. */
    eventGraphs?: boolean
  }
) => {
  const requestedReset = options?.reset ?? false
  if (requestedReset) logger.info(`conceptGraph: topic ${topicId} resetting — recomputing from the raw transcripts alone`)
  const topic = await Topic.findOne({ _id: topicId, isDeleted: { $ne: true } })
    .select('name')
    .lean()
    .exec()
  if (!topic) throw new ApiError(httpStatus.NOT_FOUND, `Topic with id ${topicId} not found`)

  const conversations = await topicConversations(topicId)
  const knownIdentities = incoming?.knownIdentities ?? (await collectKnownIdentities(conversations))
  const llm = await getModelChat(coreLLMPlatform, coreLLMModel, { maxTokens: 4000 })

  const { artifact: existing, payload: priorPayload } = await currentTopicGraph(topicId)
  /* The hidden set the series is under now. Fingerprinted over every conversation of the topic, the same way each
     version records it, so the two can be compared. */
  const hiddenHash = await hiddenSetHash(conversations.map((c) => c._id))
  /* The graph so far is merged into the next one as it stands, so content hidden since it was written would survive
     in it. When the hidden set has changed since that version, it is not merged: the graph is rebuilt from the
     series' readable messages alone, as a reset does, and the earlier version stays in the version history. A version
     with no recorded hash predates provenance and is taken to have been written under no hidden messages. */
  const priorHash = (existing?.currentVersion as { provenance?: { hiddenSetHash?: string } } | undefined)?.provenance
    ?.hiddenSetHash
  const staleCarryForward = !requestedReset && !!priorPayload && (priorHash ?? (await hiddenSetHash([]))) !== hiddenHash
  if (staleCarryForward) {
    logger.info(`conceptGraph: topic ${topicId} hidden messages changed since its graph was written — rebuilding it`)
  }
  const reset = requestedReset || staleCarryForward

  const extractionStats: ExtractionStats = { retries: 0, skipped: 0 }
  let results: ExtractionResult[] = staleCarryForward ? [] : incoming?.results ?? []
  let texts: string[] = staleCarryForward ? [] : incoming?.texts ?? []
  // every message read for this refinement, for the provenance record
  let sourceMessages: SourceMessage[] = staleCarryForward ? [] : incoming?.sourceMessages ?? []
  /* Set only when this run read the whole series (below): the extraction per event, from which each event's own graph
     is written alongside the series graph, and what those graphs are assembled against. */
  let backfillResults: ExtractionResult[] | undefined
  let eventSources: EventSources[] | undefined

  /* Backfill path: no event handed us an extraction, so read the whole series. Deliberately
     the slow path — it exists for a topic whose events all predate this feature, not for the
     steady state, where each event contributes its own extraction as it ends. A reset always
     takes this path too, even on the (currently theoretical) chance it was called alongside
     an `incoming` extraction — resetting from anything less than the whole series would defeat
     the point of it. */
  const frozen = reset ? options?.frozen : undefined
  if (frozen) {
    logger.info(`conceptGraph: topic ${topicId} folding from a frozen extraction, not extracting`)
    results = [...frozen.results]
    texts = [...frozen.texts]
    sourceMessages = [...frozen.sourceMessages]
    backfillResults = [...frozen.results]
    eventSources = frozen.eventSources
  } else if (reset || results.length === 0) {
    /* Walked in order, carrying the vocabulary forward: each conversation is offered what the
       earlier ones established, so a backfill builds the same crossings the incremental path
       would have built had the feature existed at the time. */
    const accumulated: string[] = []
    eventSources = []
    for (const conversation of conversations) {
      try {
        await options?.onConversation?.()
      } catch (error) {
        logger.warn(`conceptGraph: topic ${topicId} onConversation callback failed: ${error}`)
      }
      const sources = await loadSources(conversation, knownIdentities)
      if (sources.texts.length === 0) continue
      eventSources.push(toEventSources(conversation._id.toString(), sources))
      texts = [...texts, ...sources.texts]
      sourceMessages = [...sourceMessages, ...sources.messages]
      /* Guarantees each conversation's poll questions become origin prompts even where the
         model doesn't restate them — see the identical seed in generateConceptGraph. Carries
         provenance directly rather than a sourceRefs tag: each conversation's loadSources call
         has its own locally-scoped tag namespace (poll tags restart at "p1" every time), so
         merging every conversation's pollRefs into one map for this backfill's single
         assembleGraph call would collide across conversations. The pollId is already known
         here, so provenanceFor's carried-provenance fast path sidesteps that entirely. */
      const conversationId = conversation._id.toString()
      if (sources.polls.length > 0) {
        results.push({
          concepts: [],
          contributions: [],
          originPrompts: sources.polls.map((p) => ({
            text: p.question,
            provenance: { conversationId, pollId: p.pollId }
          }))
        })
      }
      for (const [index, chunk] of chunkSources(sources.taggedLines).entries()) {
        try {
          const extracted = await extractWithRetry(
            () => extractFromChunk(llm, chunk, conversationId, index, accumulated.slice(0, KNOWN_CONCEPT_LIMIT)),
            `chunk ${index} for ${conversation._id}`,
            () => {
              extractionStats.retries += 1
            }
          )
          /* Stamped here, as with the poll seed above: this single assembleGraph call spans
             every conversation, so no one `conversationId` option could say which a node
             belongs to. messageId is deliberately not resolved on this path (tag namespaces
             restart per conversation), so nothing below conversation level is exposed. */
          const stamp = { conversationId }
          results.push({
            concepts: (extracted.concepts ?? []).map((c) => ({ ...c, provenance: stamp })),
            contributions: (extracted.contributions ?? []).map((k) => ({ ...k, provenance: stamp })),
            originPrompts: (extracted.originPrompts ?? []).map((p) => ({ ...p, provenance: stamp }))
          })
          for (const concept of extracted.concepts ?? []) {
            if (concept.label && !accumulated.includes(concept.label)) accumulated.push(concept.label)
          }
        } catch (error) {
          extractionStats.skipped += 1
          logger.warn(
            `conceptGraph: topic ${topicId} chunk ${index} failed for ${conversation._id} after a retry, skipping it: ${error}`
          )
        }
      }
    }
    backfillResults = [...results]
  }

  /* The graph so far becomes just another extraction to merge, so one code path merges two
     chunks of a transcript and six sessions of a series. A reset deliberately leaves it out:
     `existing` is still carried through to `appendVersion` below, so the pre-reset graph
     survives as the previous version, but nothing about it feeds the recompute. */
  const prior = !reset && priorPayload ? payloadToExtraction(priorPayload) : undefined
  if (prior) results = [prior, ...results]

  if (results.length === 0) {
    logger.info(`conceptGraph: nothing to fold into the graph for topic ${topicId}`)
    return null
  }

  /* Canonical folding only catches spellings of one word. Across sessions months apart the
     same idea comes back in different words, and only a reader who understands both can say
     they are the same — so the merge is proposed here and applied deterministically below. */
  const labels = [...new Set(results.flatMap((r) => (r.concepts ?? []).map((c) => c.label)))]
  /* A label the stored graph folded away is re-folded by assembly, so it is kept out of alias
     resolution: aliased onto some other concept, it would pull that concept into the fold too. */
  const folded = new Set(prior ? foldedLabels(priorPayload).map((label) => aliasedKey(label)) : [])
  const aliases =
    frozen?.aliases ??
    (await resolveConceptAliases(
      llm,
      labels.filter((label) => !folded.has(aliasedKey(label))),
      topicId
    ))
  if (reset && !frozen) options?.onExtraction?.({ version: 1, results, texts, sourceMessages, aliases, eventSources })

  /*
   * Reconsider what the series already believed, now that this event has introduced concepts
   * it did not have. Run after alias resolution on purpose: a concept is only genuinely new if
   * it is not just a rewording of something the map already held, and asking before the
   * aliases are known would relink half the graph onto duplicates of itself.
   */
  if (prior) {
    const priorKeys = new Set((prior.concepts ?? []).map((c) => aliasedKey(c.label, aliases)))
    const newConceptLabels = [
      ...new Set(
        results
          .filter((r) => r !== prior)
          .flatMap((r) => (r.concepts ?? []).map((c) => c.label))
          .filter((label) => !priorKeys.has(aliasedKey(label, aliases)))
      )
    ]
    const relinked = applyRelinks(prior, await proposeRelinks(llm, prior, newConceptLabels, topicId))
    results = [...relinked, ...results.filter((r) => r !== prior)]
  }

  const assembled = assembleGraph(
    results,
    { sourceTexts: texts, knownIdentities },
    { aliases, conversationId: incoming?.conversationId, pollRefs: incoming?.pollRefs }
  )
  let { payload, report } = await applyIdentityScreen(llm, assembled.payload, topicId, assembled.report)
  report = { ...report, extractionRetries: extractionStats.retries, skippedChunks: extractionStats.skipped }
  if (extractionStats.retries > 0 || extractionStats.skipped > 0) {
    logger.info(
      `conceptGraph: topic ${topicId} extraction retried ${extractionStats.retries} chunk(s), ` +
        `skipped ${extractionStats.skipped}`
    )
  }

  logger.info(
    `conceptGraph: topic ${topicId} -> ${payload.concepts.length} concepts, ${payload.contributions.length} ` +
      `contributions across ${conversations.length} conversation(s) (merged ${report.mergedConcepts}, ` +
      `${aliases.length} alias group(s))`
  )

  if (payload.contributions.length === 0) {
    logger.info(`conceptGraph: nothing survived assembly for topic ${topicId}, not writing an artifact`)
    return null
  }

  /*
   * The graph is a picture someone looks at, not just a store of everything ever said, and a
   * series that runs long enough outgrows what a reader can take in on one canvas. Folding
   * runs here, on the finished payload, rather than earlier alongside alias resolution: it
   * needs the real, final degree of every concept — how many contributions actually touch it
   * — which only exists once assembly and the identity screen are both done.
   *
   * The cap is hard: every version written here holds at most CONCEPT_CAP concepts. Folds an
   * earlier version made were already re-applied by assembly above, so this only runs when
   * the graph is genuinely over.
   */
  if (payload.concepts.length > CONCEPT_CAP) {
    const foldSessions = buildSessions(payloadConversationIds(payload), conversations as unknown as SessionConversation[])
    /* Date only, never the title: a title is free text that has not been screened yet. */
    const sessionLabels = new Map(
      foldSessions.map((s) => [s.conversationId, `Session ${s.order}${s.date ? ` (${s.date.slice(0, 10)})` : ''}`])
    )
    ;({ payload, report } = await foldToCap(
      llm,
      payload,
      report,
      { sourceTexts: texts, knownIdentities },
      topicId,
      sessionLabels,
      /* An ordinary refinement keeps what the previous version showed stable; a reset has no such memory. */
      prior ? new Set(priorPayload?.concepts.map((c) => c.id)) : undefined
    ))
  }

  /* Every conversation the graph now draws on, resolved to title and date. Computed on the
     finished payload — after the identity screen and any fold — so it matches exactly the
     nodes being written. */
  const sessionIds = payloadConversationIds(payload)
  if (sessionIds.length > 0) {
    /* Only conversations still in this topic are resolved to a title and date. One that has
       been moved elsewhere (possibly to a private topic) or removed is deliberately not looked
       up: it keeps its id and place in the order, minus title and date. */
    /* Each event's own graph is written first (when this run read the series) so the sessions can link to it. A failure
       to write one costs only that link. */
    if (backfillResults && options?.eventGraphs !== false) {
      await writeEventGraphs(llm, backfillResults, conversations, knownIdentities, eventSources, caller, !reset)
    }
    const eventGraphs = await eventGraphIds(topicId, sessionIds)
    const sessions = buildSessions(sessionIds, conversations as unknown as SessionConversation[]).map((session) =>
      eventGraphs.has(session.conversationId) ? { ...session, artifactId: eventGraphs.get(session.conversationId) } : session
    )

    /* A title is free text someone typed, so it gets the same identity screen as the rest of
       the prose: the exact-match check against every known name, then the model screen. A
       title that trips either is dropped; the session keeps its id, order and date. */
    const candidates = sessions.filter((s) => s.title && !identityIn(s.title, knownIdentities))
    const flagged = await screenForIdentities(
      llm,
      candidates.map((s) => s.title as string),
      topicId
    )
    const safe = new Set(candidates.filter((_, i) => !flagged.has(i)).map((s) => s.conversationId))
    payload = {
      ...payload,
      sessions: sessions.map(({ title, ...rest }) => (title && safe.has(rest.conversationId) ? { ...rest, title } : rest))
    }
  }

  /* Reader-facing wording: readers of the series are never shown the word "folded". */
  const foldNote = groupedNote(report)
  const conversationCount = `${conversations.length} conversation${conversations.length === 1 ? '' : 's'}`
  let noteBody: string
  if (reset) {
    noteBody =
      `Recomputed from scratch across ${conversationCount}, ignoring the previous version's ` +
      `accumulated state — see it for the pre-reset graph`
  } else if (priorPayload) {
    noteBody = `Refined with one further conversation; ${conversations.length} in the series`
  } else {
    noteBody = `Built from ${conversationCount}`
  }
  const skippedNote =
    report.skippedChunks > 0
      ? ` — ${report.skippedChunks} extraction chunk${report.skippedChunks === 1 ? '' : 's'} could not be read ` +
        `and ${report.skippedChunks === 1 ? 'was' : 'were'} left out`
      : ''
  const note = noteBody + foldNote + skippedNote
  /* Names the version whose payload was merged in. That payload is carried forward as is, so it can hold content
     from messages hidden since it was written: its own provenance (not this one's source list) says what it came from. */
  const carriedFrom = prior ? (existing?.currentVersion as { _id?: unknown } | undefined)?._id : undefined
  const provenance = await buildProvenance(
    'topicConceptGraph',
    conversations.map((c) => c._id),
    sourceMessages,
    carriedFrom ? { carriedForwardFrom: String(carriedFrom) } : {}
  )

  if (existing) {
    const version = await artifactService.appendVersion(existing._id!.toString(), { payload, note, provenance }, caller)
    return { artifact: existing, version, report }
  }

  const { artifact, version } = await artifactService.createArtifact(
    {
      type: CONCEPT_GRAPH_ARTIFACT,
      topicId,
      title: `Concept map — ${topic.name}`,
      description: 'Concepts this series has turned on, and how its discussions related them. Refined after each event.',
      payload,
      note,
      provenance
    },
    caller
  )
  return { artifact, version, report }
}

/*
 * Claims (or creates) the target artifact and hands the actual generation off to a
 * background job (jobs/handlers/conceptGraph.ts), rather than running generateConceptGraph/
 * refineTopicGraph's LLM chain inline. POST /v1/artifacts/generate sits behind a load
 * balancer with a much shorter timeout than this pipeline can take
 * (infra/modules/webserver-mig/lb.tf), so a caller must never wait on either function
 * directly.
 *
 * The atomic claim below — flip generationStatus to 'pending', but only if it is not
 * already 'pending' — is the "claim before you act" guard jobs/CLAUDE.md asks for, and it
 * doubles as the only thing stopping two overlapping requests for the same artifact from
 * both starting a generation run and paying for the LLM calls twice. A generation already
 * in flight is a no-op: the caller gets the same, still-pending artifact back rather than a
 * second job.
 *
 * `pending` is only trusted for as long as the job's own lock could still be held: a claim
 * older than LLM_JOB_LOCK_LIFETIME (or one with no generationStartedAt at all) is treated as
 * abandoned and can be taken over, since agenda would have handed the job to another worker by
 * then anyway. Without this, a failure between the claim and the job landing in the queue would
 * leave the artifact `pending` for good and every later request would return early.
 */
export const enqueueGeneration = async (
  { conversationId, topicId, reset }: { conversationId?: string; topicId?: string; reset?: boolean },
  caller: IBaseUser
) => {
  if (!!topicId === !!conversationId) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Provide exactly one of topicId or conversationId')
  }

  const container = await artifactService.resolveContainer({ topicId, conversationId })
  if (!container) {
    throw new ApiError(
      httpStatus.NOT_FOUND,
      conversationId ? `Conversation with id ${conversationId} not found` : `Topic with id ${topicId} not found`
    )
  }
  await artifactService.authorizeArtifactWrite(container, caller)

  const existing = await Artifact.findOne({
    ...(conversationId ? { conversation: conversationId } : { topic: topicId, scope: 'topic' }),
    __t: CONCEPT_GRAPH_ARTIFACT,
    isDeleted: { $ne: true }
  })
    .sort('createdAt')
    .exec()

  const callerId = caller._id!.toString()

  /* The generic message a failed enqueue leaves on the artifact, which reaches every reader
     of it. The real error is logged, not stored. */
  const ENQUEUE_FAILED = 'Generation could not be started. Try again, or check the server logs.'

  if (existing) {
    const staleBefore = new Date(Date.now() - LLM_JOB_LOCK_LIFETIME)
    const claimed = await Artifact.findOneAndUpdate(
      {
        _id: existing._id,
        // `$not: { $gte }` also matches a missing generationStartedAt, which counts as stale.
        $or: [{ generationStatus: { $ne: 'pending' } }, { generationStartedAt: { $not: { $gte: staleBefore } } }]
      },
      { $set: { generationStatus: 'pending', generationStartedAt: new Date() }, $unset: { generationError: '' } },
      { new: true }
    ).exec()
    if (!claimed) {
      // Already generating — hand back the in-flight artifact rather than starting a duplicate.
      return existing
    }
    try {
      await schedule.generateConceptGraph({ artifactId: claimed._id!.toString(), conversationId, topicId, callerId, reset })
    } catch (err) {
      logger.error(`conceptGraph: failed to enqueue generation for artifact ${claimed._id}`, err)
      /* A shell with no version has nothing to show, so it goes away like a first run that
         failed in the handler; one with a version goes back to showing it, marked failed. */
      await Artifact.updateOne(
        { _id: claimed._id },
        claimed.currentVersion
          ? { $set: { generationStatus: 'failed', generationError: ENQUEUE_FAILED } }
          : { $set: { isDeleted: true } }
      ).exec()
      throw err
    }
    return claimed
  }

  const name = conversationId
    ? (await Conversation.findById(conversationId).select('name').lean().exec())?.name
    : (
        await Topic.findOne({ _id: topicId, isDeleted: { $ne: true } })
          .select('name')
          .lean()
          .exec()
      )?.name

  const artifact = await Artifact.create({
    __t: CONCEPT_GRAPH_ARTIFACT,
    scope: container.scope,
    topic: container.topicId,
    ...(container.scope === 'conversation' && { conversation: container.conversationId }),
    title: `Concept map — ${name ?? (conversationId ? 'event' : 'series')}`,
    createdBy: caller?._id,
    generationStatus: 'pending',
    generationStartedAt: new Date()
  })

  try {
    await schedule.generateConceptGraph({ artifactId: artifact._id!.toString(), conversationId, topicId, callerId, reset })
  } catch (err) {
    logger.error(`conceptGraph: failed to enqueue generation for new artifact ${artifact._id}`, err)
    // Freshly created, so it has no version: soft-delete the shell rather than leave an empty failed one.
    await Artifact.updateOne({ _id: artifact._id }, { $set: { isDeleted: true } }).exec()
    throw err
  }

  return artifact
}

const conceptGraphService = {
  generateConceptGraph,
  refineTopicGraph,
  enqueueGeneration,
  chunkSources,
  loadSources,
  GRAPH_SOURCE_CHANNELS
}
export default conceptGraphService
