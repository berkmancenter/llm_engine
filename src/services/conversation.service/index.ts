import mongoose from 'mongoose'
import crypto from 'crypto'
import httpStatus from 'http-status'
import config from '../../config/config.js'
import { Conversation, Topic, Follower, Message, Channel, Agent, ConversationMembership } from '../../models/index.js'
import updateDocument from '../../utils/updateDocument.js'
import ApiError from '../../utils/ApiError.js'
import websocketGateway from '../../websockets/websocketGateway.js'
import agentService from '../agent.service/index.js'
import Adapter from '../../models/adapter.model.js'
import schedule from '../../jobs/schedule.js'
import logger from '../../config/logger.js'
import adapterService from '../adapter.service.js'
import channelService from '../channel.service.js'
import { ConversationDocument } from '../../models/conversation.model.js'
import { TopicDocument } from '../../models/topic.model.js'
import { getAdminChannelTypeNames, getConversationType, isFeatureEnabled } from '../../conversations/index.js'
import adapterTypes from '../../adapters/index.js'
import platformRegistry from '../../platforms/index.js'
import { EventLink } from '../../platforms/types.js'
import brkMnUrlShortener from '../urlShorteners/brkMnUrlShortener.service.js'
import resolveConversationType, { resolveFeatures, resolveDynamicProperties } from '../../conversations/resolver.js'
import isPreEventWindowOpen from './preEventWindow.js'
import { supportedModels } from '../../agents/helpers/getEmbeddings.js'
import transcript from '../../agents/helpers/transcript.js'
import memberBios from '../../utils/memberBios.js'
import reportService from '../report.service.js'
import {
  doStartConversation,
  doStopConversation,
  updateTranscriptStatus,
  isConversationDraft,
  satisfiesTypeProperties
} from './lifecycle.js'
import agentDispatcher from '../../jobs/agentDispatcher.js'
import userService, { resolveDisplayName } from '../user.service.js'
import assertMembership from '../../utils/assertMembership.js'
import resourceService from '../resource.service.js'
import {
  scheduleConversationAutoStart,
  scheduleConversationPreEventWindow,
  scheduleAdapterPreStarts,
  rescheduleConversationTimers
} from './scheduleConversationTimers.js'

export { updateTranscriptStatus }

const returnFields =
  'name slug locked owner createdAt active draft conversationType platforms eventLinks scheduledTime scheduledEndTime preEventMinutes startTime endTime description moderators presenters transcript properties features autoStop'

const LINK_SUFFIX_LENGTH = 6
function linkSecuritySuffix(url: string): string {
  return crypto.createHash('sha256').update(url).digest('hex').slice(0, LINK_SUFFIX_LENGTH)
}

const SLUG_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'of',
  'in',
  'on',
  'to',
  'into',
  'for',
  'and',
  'or',
  'but',
  'nor',
  'is',
  'are',
  'was',
  'were',
  'with',
  'at',
  'by',
  'from',
  'about',
  'as',
  'up',
  'out',
  'over'
])

// The last two meaningful (non-stopword) hyphen-separated words of a slug tend to be its most
// distinctive ones (English titles usually end on the subject, not a filler word) — e.g.
// 'thinking-like-a-rogue-agent' -> 'rogue-agent'. Stopwords are filtered out first so one
// landing in last place — 'the-great-debate-of-2024' -> 'of-2024' unfiltered — doesn't win a
// slot; falls back to the unfiltered last two (or whatever's there) if filtering empties the list.
function slugShortName(slug: string): string {
  const words = slug.split('-').filter(Boolean)
  const meaningful = words.filter((word) => !SLUG_STOPWORDS.has(word))
  return (meaningful.length > 0 ? meaningful : words).slice(-2).join('-')
}

// Code shape: '<prefix>-<short slug>-<key>-<suffix>' (e.g. 'acme-rogue-agent-moderator-a1b2c3').
// Participant drops <key> and <suffix> when a prefix is configured — the prefix is itself the
// secret keeping it unguessable, and that's the one link meant to be freely shared. Without a
// prefix, participant falls back to the suffixed form too, so it's never a bare guessable slug.
// The suffix is derived from the url, so a changed url (e.g. a rotated passcode) naturally gets a
// new code instead of reusing a stale one; a renamed conversation changes the slug for the same
// reason, so a previously-shortened link is only reused when the url and slug both still match.
async function shortenLinks(
  conversationSlug: string,
  links: Record<string, EventLink>,
  previousLinks: Record<string, EventLink> | undefined
): Promise<Record<string, EventLink>> {
  const prefix = config.brkMnUrlShortener.codePrefix
  const shortSlug = slugShortName(conversationSlug)
  const shortName = prefix ? `${prefix}-${shortSlug}` : shortSlug

  const entries = await Promise.all(
    Object.entries(links).map(async ([key, link]) => {
      const suffix = linkSecuritySuffix(link.url)
      let shortened: string
      if (key === 'participant') {
        shortened = prefix ? shortName : `${shortName}-${suffix}`
      } else {
        shortened = `${shortName}-${key}-${suffix}`
      }
      const previous = previousLinks?.[key]
      if (previous?.url === link.url && previous.shortUrl?.split('/').pop() === shortened) {
        return [key, { ...link, shortUrl: previous.shortUrl }] as const
      }
      const shortUrl = await brkMnUrlShortener.createShortLink(link.url, shortened)
      return [key, { ...link, ...(shortUrl && { shortUrl }) }] as const
    })
  )
  return Object.fromEntries(entries)
}

/* Platform-agnostic: for each platform present on the conversation, ask it for links and store
   whatever it returns under its own name. No knowledge here of why a platform did or didn't
   return anything (see each Platform's own buildEventLinks for that), only whether it did.
   Callers must save() a renamed conversation before calling this: conversation.slug isn't
   recomputed until the model's pre('validate') hook runs, so calling this on a dirty, unsaved
   rename would still read the pre-rename slug. */
async function buildEventLinksForConversation(conversation): Promise<Record<string, Record<string, EventLink>> | undefined> {
  const result: Record<string, Record<string, EventLink>> = {}
  const slug = conversation.slug.toLowerCase()
  // No shortener configured: store the long urls as-is, rather than calling shortenLinks only for
  // it to resolve every link's createShortLink call to null anyway.
  const shorteningConfigured = Boolean(config.brkMnUrlShortener.apiUrl && config.brkMnUrlShortener.apiToken)
  for (const platformName of conversation.platforms ?? []) {
    const links = platformRegistry[platformName]?.buildEventLinks?.(conversation)
    if (!links) continue
    result[platformName] = shorteningConfigured
      ? await shortenLinks(slug, links, conversation.eventLinks?.[platformName])
      : links
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/* A Draft conversation can no longer be edited once its scheduled start time is imminent;
   past this point the owner should create a new event rather than editing this one. */
const draftEditLockoutMs = 6 * 60 * 1000 // 6 minutes
export const maxScheduledInterval = 10 * 60 * 1000 // 10 minutes in milliseconds

/**
 * Removed messages array property and replaces with messageCount
 * @param {Array} conversations
 * @returns {Array}
 */
const addMessageCount = async (conversations) => {
  const counts = await Promise.all(conversations.map((c) => c.messageCount()))
  return conversations.map((conversation, index) => {
    const c = conversation.toObject()
    c.messageCount = counts[index]
    // Replace _id with id since toJSON plugin will not be applied
    c.id = c._id.toString()
    delete c._id
    return c
  })
}

const startConversation = async (conversationOrId, user) => {
  let conversation = conversationOrId
  if (typeof conversationOrId === 'string' || conversationOrId instanceof mongoose.Types.ObjectId) {
    conversation = await Conversation.findOne({ _id: conversationOrId })
    if (!conversation) {
      throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${conversationOrId} not found`)
    }
  }
  await conversation.populate(['topic', 'agents', 'adapters'])
  if (
    user.role !== 'admin' &&
    user._id.toString() !== conversation.owner._id.toString() &&
    user._id.toString() !== conversation.topic?.owner?._id.toString()
  ) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Only conversation or topic owner can start conversation')
  }
  return doStartConversation(conversation)
}

const stopConversation = async (conversationOrId, user) => {
  let conversation = conversationOrId
  if (typeof conversationOrId === 'string' || conversationOrId instanceof mongoose.Types.ObjectId) {
    conversation = await Conversation.findOne({ _id: conversationOrId })
    if (!conversation) {
      throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${conversationOrId} not found`)
    }
  }
  await conversation.populate(['topic', 'agents', 'adapters'])
  if (
    user.role !== 'admin' &&
    user._id.toString() !== conversation.owner.toString() &&
    user._id.toString() !== conversation.topic?.owner?.toString()
  ) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Only conversation or topic owner can stop conversation')
  }
  return doStopConversation(conversation)
}

async function scheduleConversationEndingSoon(conversation) {
  await schedule.cancelConversationEndingSoon(conversation._id)
  // Schedule maxScheduledInterval before the scheduled end time;
  // this could eventually become configurable in conversation object
  // Failsafe: do nothing if event is somehow less than 10 minutes long as scheduled
  if (conversation.scheduledEndTime.getTime() - maxScheduledInterval < new Date().getTime()) {
    logger.debug(`Conversation ${conversation._id} ending soon event skipped due to short duration`)
    return
  }
  const scheduledAt = new Date(conversation.scheduledEndTime.getTime() - maxScheduledInterval)
  await schedule.conversationEndingSoon(scheduledAt, { conversationId: conversation._id })
  logger.info(`Scheduled conversation ending soon for conversation ${conversation._id} at ${scheduledAt}`)
}

// 1 hour before scheduledTime — the admin "starting soon" reminder (see
// jobs/handlers/conversation.ts's conversationStartingSoon), not to be confused with
// preEventMinutes/scheduleConversationPreEventWindow, which is pregame-feature-gated and
// defaults to 15 minutes.
const startingSoonLeadMs = 60 * 60 * 1000

async function scheduleConversationStartingSoon(conversation) {
  await schedule.cancelConversationStartingSoon(conversation._id)
  // Failsafe: skip entirely (rather than firing immediately) if the event is already less than
  // an hour out — same choice scheduleConversationEndingSoon already makes for a short event.
  const scheduledAt = new Date(conversation.scheduledTime.getTime() - startingSoonLeadMs)
  if (scheduledAt.getTime() < Date.now()) {
    logger.debug(`Conversation ${conversation._id} starting-soon reminder skipped: start is under an hour out`)
    return
  }
  await schedule.conversationStartingSoon(scheduledAt, { conversationId: conversation._id })
  logger.info(`Scheduled starting-soon reminder for conversation ${conversation._id} at ${scheduledAt}`)
}

/**
 * Create a conversation
 * @param {Object} conversationBody
 * @param {Object} user
 * @param {Object} [options]
 * @param {boolean} [options.allowDraft] trusted internal callers only; lets a conversation be created
 *   with no topic, saved as a draft for the owner to complete (see createConversationFromType)
 * @returns {Promise<Conversation>}
 */
const createConversation = async (conversationBody, user, { allowDraft = false } = {}) => {
  let topic: TopicDocument | null = null
  if (conversationBody.topicId) {
    const topicId = new mongoose.Types.ObjectId(conversationBody.topicId)
    topic = await Topic.findById(topicId)
    if (!topic) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'No such topic')
    }
    if (!topic.conversationCreationAllowed && user._id.toString() !== topic.owner.toString()) {
      throw new ApiError(httpStatus.FORBIDDEN, 'Conversation creation not allowed.')
    }
  } else if (!allowDraft) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'topic id must be passed in request body')
  }

  /* useRealNames is create-time only (see IConversation.useRealNames): an explicit value in
     the body wins, otherwise it falls back to the conversation type's own default (e.g.
     communityRoom.ts), otherwise false. updateConversation never reads this field at all, so
     it can't change after creation. */
  const conversationType = conversationBody.conversationType ? getConversationType(conversationBody.conversationType) : null
  const useRealNames = conversationBody.useRealNames ?? conversationType?.useRealNames ?? false
  const enforceMembership = conversationBody.enforceMembership ?? conversationType?.enforceMembership ?? false

  if (conversationBody.scheduledTime && new Date(conversationBody.scheduledTime) <= new Date()) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'scheduledTime must be in the future')
  }

  const { embeddingsPlatform, embeddingsModelName } = conversationBody.transcript?.vectorStore ?? {}
  if (embeddingsPlatform || embeddingsModelName) {
    if (!supportedModels.find((m) => embeddingsPlatform === m.platform && embeddingsModelName === m.model))
      throw new Error('No such supported embedding model')
  }

  /* Trusted-caller-only, same as allowDraft itself: the public routes never pass allowDraft:true,
     so a client can never write source on a conversation it creates. Without this gate, an
     ordinary user could squat on a future invite's or email's dedup key via the public API and
     make a legitimate one silently no-op against their decoy (see createConversationFromInvite
     and createConversationFromEmail, which both dedup by reading source back), or set
     pendingOrganizerConfirmation themselves to fake out isConversationDraft's gate. The allowlist
     itself, not just allowDraft, still applies: an allowDraft caller can only ever write these
     known keys, never an arbitrary one. */
  const ALLOWED_SOURCE_KEYS = ['inviteUid', 'messageId', 'pendingOrganizerConfirmation']
  const allowedSource = allowDraft
    ? Object.fromEntries(Object.entries(conversationBody.source ?? {}).filter(([key]) => ALLOWED_SOURCE_KEYS.includes(key)))
    : {}

  /* Generated up front (rather than left to Mongoose's own auto-assignment on construction) so
     enrichUrlResource has a real conversationId to cache a fetched page's text under before the
     conversation is ever saved — every resource here is "new," so every url-bearing one is a
     candidate for enrichment. */
  const conversationId = new mongoose.Types.ObjectId()
  const enrichedResources =
    conversationBody.resources !== undefined
      ? await resourceService.updateResources(conversationId.toString(), [], conversationBody.resources)
      : undefined

  const conversation = new Conversation({
    _id: conversationId,
    name: conversationBody.name,
    owner: user,
    ...(topic && { topic }),
    ...(Object.keys(allowedSource).length > 0 && { source: allowedSource }),
    enableAgents: !!conversationBody.agentTypes?.length,
    useRealNames,
    enforceMembership,
    ...(conversationBody.enableDMs !== undefined && { enableDMs: conversationBody.enableDMs }),
    ...(conversationBody.conversationType !== undefined && { conversationType: conversationBody.conversationType }),
    ...(conversationBody.platforms !== undefined && { platforms: conversationBody.platforms }),
    ...(conversationBody.description !== undefined && { description: conversationBody.description }),
    ...(conversationBody.moderators !== undefined && { moderators: conversationBody.moderators }),
    ...(conversationBody.presenters !== undefined && { presenters: conversationBody.presenters }),
    ...(conversationBody.properties !== undefined && { properties: conversationBody.properties }),
    ...(conversationBody.analyticsRefs !== undefined && { analyticsRefs: conversationBody.analyticsRefs }),
    ...(conversationBody.features !== undefined && { features: conversationBody.features }),
    ...(conversationBody.goals !== undefined && { goals: conversationBody.goals }),
    ...(conversationBody.behaviorPolicy !== undefined && { behaviorPolicy: conversationBody.behaviorPolicy }),
    ...(conversationBody.autoStop !== undefined && { autoStop: conversationBody.autoStop }),
    ...(conversationBody.preEventMinutes !== undefined && { preEventMinutes: conversationBody.preEventMinutes }),
    ...(enrichedResources !== undefined && { resources: enrichedResources }),
    ...(conversationBody.announcements !== undefined && { announcements: conversationBody.announcements }),
    agents: [],
    transcript: {
      status: 'stopped',
      vectorStore: conversationBody.transcript?.vectorStore
    },
    scheduledTime: conversationBody.scheduledTime,
    scheduledEndTime: conversationBody.scheduledEndTime
  })
  conversation.draft = isConversationDraft(conversation)
  // need to save to get id
  try {
    await conversation.save()
  } catch (err) {
    /* save() is all-or-nothing at the document level: if it throws, this conversation never ends
       up persisted, which means none of its resources do either — but updateResources above
       already wrote their cache files and rebuilt the Chroma collection for conversationId before
       we ever got here. Nothing will ever reference that id again, so without this they're
       orphaned permanently, not just transiently. */
    if (enrichedResources !== undefined) {
      try {
        await resourceService.deleteResources(conversationId.toString())
      } catch (cleanupErr) {
        logger.warn(
          `createConversation: failed to roll back resources for ${conversationId} after save failure: ${cleanupErr}`
        )
      }
    }
    throw err
  }

  for (const agentType of conversationBody.agentTypes || []) {
    let agent
    if (typeof agentType === 'string') {
      agent = await agentService.createAgent(agentType, conversation)
    } else {
      agent = await agentService.createAgent(agentType.name, conversation, agentType.properties)
    }
    conversation.agents.push(agent)
  }

  /* allowDraft relaxes the property check, so a draft conversation can be missing a property an
     adapter's config depends on (e.g. a Zoom event with no zoomMeetingUrl yet). Adapter config is
     rendered from a template and saved independently, so an adapter built from a missing property
     would save with an empty required field and fail its own validation. satisfiesTypeProperties
     checks only conversation properties (never topic or scheduledEndTime, see resolver.ts's
     resolvePropertyReferences, which never receives either), so a conversation that's draft for
     one of those unrelated reasons still gets its adapters created here; updateConversation's
     backfill block creates them once a still-missing property arrives. */
  if (satisfiesTypeProperties(conversation)) {
    for (const adapterProps of conversationBody.adapters || []) {
      const adapter = await adapterService.createAdapter(adapterProps, conversation)
      conversation.adapters.push(adapter)
    }
  }

  for (const channelProps of conversationBody.channels || []) {
    await channelService.createChannel(conversation, channelProps)
  }

  // A topicless draft has nothing to link back to, so only touch the topic when one resolved.
  if (topic) {
    topic.conversations.push(conversation.toObject())
    await Promise.all([conversation.save(), topic.save()])
  } else {
    await conversation.save()
  }
  await transcript.loadEventMetadataIntoVectorStore(conversation)

  websocketGateway.broadcastNewConversation(conversation)

  if (conversation.scheduledTime) {
    await rescheduleConversationTimers(conversation)
    await scheduleConversationStartingSoon(conversation)
    if (conversation.scheduledEndTime) {
      await scheduleConversationEndingSoon(conversation)
    }
  } else if (!conversation.draft) {
    await startConversation(conversation, user)
  }
  // A join-now conversation still in Draft (e.g. source.pendingOrganizerConfirmation — see
  // emailSetup.service.ts/organizerConfirmation.service.ts) is left unstarted here; whatever
  // clears the Draft flag later is responsible for starting it, the same way confirming a
  // scheduled one is what reschedules its timers instead of this function doing it up front.

  const eventLinks = await buildEventLinksForConversation(conversation)
  if (eventLinks) {
    conversation.eventLinks = eventLinks
    conversation.markModified('eventLinks') // Mongoose won't detect changes inside a Mixed field without this
    await conversation.save()
  }

  /* Skips the ops bots' own provisioning (numberCruncher, admin, etc. — same adminChannel
     exclusion numberCruncher's own nightly sweep uses): otherwise creating one of those
     conversations would post a conversationCreated notice about the very channel the notice is
     posted into. Everything else still notifies, matching how this codebase already treats "which
     conversations count" elsewhere (see numberCruncher.ts's nightlySnapshot comment). */
  if (!conversation.conversationType || !getAdminChannelTypeNames().includes(conversation.conversationType)) {
    const createdTopicId = conversation.topic?._id?.toString() ?? conversation.topic?.toString()
    try {
      await agentDispatcher.dispatch(
        { type: 'conversationCreated', conversationId: conversation._id.toString(), topicId: createdTopicId },
        { type: 'conversation', id: conversation._id.toString(), topicId: createdTopicId }
      )
    } catch (err) {
      // The conversation itself is already created and saved by this point — a notification
      // failure (e.g. a transient DB hiccup inside agentDispatcher's own Agent.find) must not
      // fail the whole request over a side effect that already missed its moment anyway.
      logger.error(`Failed to dispatch conversationCreated for ${conversation._id}`, err)
    }
  }

  return conversation
}

/**
 * Create a conversation from a conversation type specification
 * @param {Object} params - { type, name, platforms, topicId, properties, features, scheduledTime }
 * @param {Object} user
 * @returns {Promise<Conversation>}
 */
/* allowDraft comes from trusted internal callers only. The email webhook passes it so an
   incomplete invite resolves into a draft instead of a 400; the HTTP route omits it, so
   form submissions stay strict. */
const createConversationFromType = async (params, user, { allowDraft = false } = {}) => {
  const { type, platforms } = params

  const conversationType = getConversationType(type)
  if (!conversationType) {
    throw new ApiError(httpStatus.NOT_FOUND, `Conversation type ${type} not found`)
  }

  const invalidPlatforms = platforms?.filter((p) => !conversationType.platforms.some((cp) => cp.name === p))
  if (invalidPlatforms?.length) {
    throw new ApiError(httpStatus.NOT_FOUND, `Invalid platform(s): ${invalidPlatforms.join(', ')}`)
  }

  const resolved = await resolveConversationType(params, conversationType, allowDraft)
  return createConversation({ ...params, conversationType: type, ...resolved, ...resolved.conversationFields }, user, {
    allowDraft
  })
}

/**
 * Update a conversation
 * @param {Object} conversationBody
 * @param {Object} user
 * @returns {Promise<Conversation>}
 */
const updateConversation = async (conversationBody, user) => {
  let conversationDoc = await Conversation.findById(conversationBody.id).populate('topic').populate('channels')
  if (!conversationDoc) {
    throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${conversationBody.id} not found`)
  }
  if (
    user.role !== 'admin' &&
    user._id.toString() !== conversationDoc.owner.toString() &&
    user._id.toString() !== conversationDoc.topic?.owner?.toString()
  ) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Only conversation or topic owner can update.')
  }
  if (conversationDoc.active) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Cannot update an active conversation')
  }

  if (isPreEventWindowOpen(conversationDoc)) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Cannot update a conversation during its pre-event window')
  }
  /* Once a Draft conversation's scheduled start time is within 6 minutes (including
     after it has already passed), it stays locked from further edits: the owner
     should create a new event rather than editing this one. Non-Draft conversations
     aren't subject to this: they're already separately blocked from updates once
     active by the guard above. */
  if (
    conversationDoc.draft &&
    conversationDoc.scheduledTime &&
    Date.now() >= conversationDoc.scheduledTime.getTime() - draftEditLockoutMs
  ) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'This draft event is too close to its scheduled start time to edit. Please create a new event instead.'
    )
  }

  const {
    resources: incomingResources,
    properties: incomingProperties,
    features: incomingFeatures,
    /* platforms is extracted manually so we can detect changes and recreate adapters.
       Leaving it in restBody would let updateDocument overwrite platforms directly,
       bypassing the adapter reconciliation below. */
    platforms: incomingPlatforms,
    topicId,
    type,
    // draft is server-computed (see recompute below); never let the client set it directly.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    draft: _incomingDraft,
    // useRealNames and enforceMembership are create-time only; update never touches them.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    useRealNames: _incomingUseRealNames,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    enforceMembership: _incomingEnforcesMembership,
    ...restBody
  } = conversationBody

  const oldResources = incomingResources !== undefined ? [...conversationDoc.resources] : null
  const oldFeatures = incomingFeatures !== undefined ? conversationDoc.features : undefined

  await resolveDynamicProperties(
    incomingProperties,
    getConversationType(type ?? conversationDoc.conversationType ?? '')?.properties ?? []
  )

  /* updateDocument sets doc[key] = body[key] directly, so passing properties through
     would overwrite all existing keys with only what the caller sent. We merge manually
     so only the changed keys are affected. */
  if (incomingProperties !== undefined) {
    conversationDoc.properties = { ...conversationDoc.properties, ...incomingProperties }
    conversationDoc.markModified('properties') // Mongoose won't detect changes inside a Mixed field without this

    /* Adapter config fields rendered from conversation properties at creation time don't
       resync automatically when properties change later. Each adapter type declares a
       configSyncMap from conversation property keys to adapter config keys; any changed
       property that appears in a map is pushed to that type's adapter documents now. */
    for (const [adapterType, adapterDef] of Object.entries(adapterTypes)) {
      const syncMap = (adapterDef as { configSyncMap?: Record<string, string> }).configSyncMap
      if (!syncMap) continue
      const configUpdates: Record<string, unknown> = {}
      for (const [convKey, configKey] of Object.entries(syncMap)) {
        if (incomingProperties[convKey] !== undefined) {
          configUpdates[configKey] = incomingProperties[convKey]
        }
      }
      if (Object.keys(configUpdates).length > 0) {
        const adapters = await Adapter.find({ conversation: conversationDoc._id, type: adapterType })
        for (const adapter of adapters) {
          adapter.config = { ...adapter.config, ...configUpdates }
          adapter.markModified('config')
          await adapter.save()
        }
      }
    }

    /* Agents get their llmModel and llmPlatform baked in at creation time via $ref
       resolution. They don't pick up property changes automatically, so push any
       model update to Agent documents now. */
    if (incomingProperties.llmModel !== undefined) {
      /* llmModel is stored as { llmModel: string, llmPlatform: string }, an enum property
         validated by the frontend. Check both keys before writing; a malformed payload
         would otherwise null out the model on every agent. */
      const modelObj = incomingProperties.llmModel as Record<string, string>
      const { llmModel, llmPlatform } = modelObj
      if (llmModel && llmPlatform) {
        await Agent.updateMany({ conversation: conversationDoc._id }, { $set: { llmModel, llmPlatform } })
      }
    }
  }

  if (incomingFeatures !== undefined) {
    const featureDefs = getConversationType(type ?? conversationDoc.conversationType ?? '')?.features
    conversationDoc.features = resolveFeatures(incomingFeatures, featureDefs)
    conversationDoc.markModified('features') // Mongoose won't detect changes inside a Mixed array without this

    /* When features change without a type change, reconcile agents to match. Type changes
       recreate all agents from scratch (see the block below), so skip this path when
       type is also changing. */
    if (type === undefined || type === conversationDoc.conversationType) {
      // conversationDoc.conversationType is always set for a persisted conversation
      const convType = conversationDoc.conversationType ? getConversationType(conversationDoc.conversationType) : null
      if (convType) {
        /* A feature is enabled if it's present in the array and its enabled flag is
           not explicitly false. */
        const enabledFeatureNames = new Set(incomingFeatures.filter((f) => f.enabled !== false).map((f) => f.name))

        /* Resolved once, explicitly, rather than left to each resolveConversationType call below
           independently re-running it as its own first step: both calls below share this same
           conversationDoc.properties reference, so once resolution has mutated it in place here,
           their own internal resolution pass is a guaranteed no-op. Mutates in place, so it must
           be followed by markModified before the eventual save() — Mongoose won't detect a
           change inside a Mixed field otherwise. */
        await resolveDynamicProperties(conversationDoc.properties, convType.properties)

        /* Resolved once from the new feature set, the same way createConversationFromType
           resolves at creation, so a property bound onto the conversation (e.g. pregame's
           preEventMinutes) is applied here too rather than only when creating agents from
           scratch. Diffed against what the *previous* feature set would have resolved to so a
           binding whose feature was just disabled gets cleared instead of left stale — leaving
           it stale would make isPreEventWindowOpen keep reporting a window long after the
           feature (and its agent) were removed. */
        const resolved = await resolveConversationType(
          { platforms: conversationDoc.platforms, properties: conversationDoc.properties, features: incomingFeatures },
          convType
        )
        const previousFields = (
          await resolveConversationType(
            { platforms: conversationDoc.platforms, properties: conversationDoc.properties, features: oldFeatures ?? [] },
            convType
          )
        ).conversationFields
        for (const key of Object.keys(previousFields)) {
          if (!(key in resolved.conversationFields)) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ;(conversationDoc as any)[key] = undefined
          }
        }
        Object.assign(conversationDoc, resolved.conversationFields)

        for (const featureDef of convType.features ?? []) {
          for (const agentSpec of featureDef.agents ?? []) {
            if (!enabledFeatureNames.has(featureDef.name)) {
              /* Feature disabled: remove the agent document and drop the ref from
                 the conversation's agents array. */
              const agentToRemove = await Agent.findOne({
                conversation: conversationDoc._id,
                agentType: agentSpec.name
              })
              if (agentToRemove) {
                await agentToRemove.deleteOne()
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                conversationDoc.agents = (conversationDoc.agents as any[]).filter(
                  (a) => a.toString() !== agentToRemove._id.toString()
                )
              }
            } else {
              /* Feature enabled: create the agent if it doesn't exist yet. */
              const exists = await Agent.findOne({ conversation: conversationDoc._id, agentType: agentSpec.name })
              if (!exists) {
                const agentDef = resolved.agentTypes.find((a) => a.name === agentSpec.name)
                if (agentDef) {
                  const agent = await agentService.createAgent(agentDef.name, conversationDoc, agentDef.properties)
                  /* Push the ObjectId, not the full document. conversationDoc.agents holds
                     plain refs when not populated; mixing full docs in causes type errors
                     later. */
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  conversationDoc.agents.push(agent._id as any)
                }
              }
            }
          }
        }
      }
    }
  }

  /* When platforms change without a type change, delete the existing adapters and recreate
     them for the new combination. Without this, switching from Zoom-only to Zoom+NextSpace
     keeps the old adapter config with the wrong dmChannels count. */
  if (incomingPlatforms !== undefined && (type === undefined || type === conversationDoc.conversationType)) {
    const currentSorted = (conversationDoc.platforms ?? []).slice().sort().join(',')
    const newSorted = incomingPlatforms.slice().sort().join(',')
    if (currentSorted !== newSorted) {
      await Adapter.deleteMany({ conversation: conversationDoc._id })
      conversationDoc.adapters = []

      // conversationDoc.conversationType is always set for a persisted conversation
      const convType = conversationDoc.conversationType ? getConversationType(conversationDoc.conversationType) : null
      if (convType) {
        const resolved = await resolveConversationType(
          {
            platforms: incomingPlatforms,
            properties: conversationDoc.properties,
            features: incomingFeatures ?? conversationDoc.features
          },
          convType
        )
        // resolveConversationType may have rewritten conversationDoc.properties in place (e.g. a
        // short link resolved to its destination) — Mongoose won't detect that on its own inside
        // a Mixed field.
        conversationDoc.markModified('properties')
        for (const adapterProps of resolved.adapters) {
          const adapter = await adapterService.createAdapter(adapterProps, conversationDoc)
          conversationDoc.adapters.push(adapter)
        }
      }
    }
    conversationDoc.platforms = incomingPlatforms
  }

  if (topicId !== undefined) {
    const newTopic = await Topic.findById(topicId)
    if (!newTopic) {
      throw new ApiError(httpStatus.NOT_FOUND, 'Topic not found')
    }

    /* Keep topic membership in sync on both sides. Without this, the old topic's
       conversations list would still include this event after it's been reassigned.
       oldTopic is undefined for a conversation that never had one, e.g. an invite-created
       draft with no matching Topic at creation time (see emailSetup.service's resolveTopic),
       so there is nothing to pull it from in that case. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const oldTopic = conversationDoc.topic as any
    if (oldTopic?._id?.toString() !== topicId) {
      if (oldTopic?._id) {
        await Topic.findByIdAndUpdate(oldTopic._id, { $pull: { conversations: conversationDoc._id } })
      }
      newTopic.conversations.push(conversationDoc.toObject())
      await newTopic.save()
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    conversationDoc.topic = newTopic._id as any
  }

  // Agents and adapters are wired to a specific conversation type, so switching types requires recreating them.
  if (type !== undefined && type !== conversationDoc.conversationType) {
    const conversationType = getConversationType(type)
    if (!conversationType) {
      throw new ApiError(httpStatus.NOT_FOUND, `Conversation type ${type} not found`)
    }

    /* If a platform list was sent alongside the type change, use it; otherwise keep
       the existing platforms. The platform reconciliation block above is skipped when
       type is also changing, so this is the one place incomingPlatforms gets applied. */
    const effectivePlatforms = incomingPlatforms ?? conversationDoc.platforms

    /* Verify the effective platforms are supported by the new type.
       resolveConversationType silently produces no adapters for unrecognized platforms,
       so we catch this here and return a clear error instead. */
    const incompatiblePlatforms = effectivePlatforms?.filter((p) => !conversationType.platforms.some((cp) => cp.name === p))
    if (incompatiblePlatforms?.length) {
      throw new ApiError(httpStatus.BAD_REQUEST, `Platform(s) not supported by ${type}: ${incompatiblePlatforms.join(', ')}`)
    }

    await Agent.deleteMany({ conversation: conversationDoc._id })
    await Adapter.deleteMany({ conversation: conversationDoc._id })
    conversationDoc.agents = []
    conversationDoc.adapters = []

    /* Fall back to the conversation's existing features if none were sent with this
       request. Without this, a type-only update would drop all feature-gated agents. */
    const previousFeatures = conversationDoc.features ?? []
    const resolved = await resolveConversationType(
      {
        platforms: effectivePlatforms,
        properties: conversationDoc.properties,
        features: incomingFeatures ?? previousFeatures
      },
      conversationType
    )
    // resolveConversationType may have rewritten conversationDoc.properties in place (e.g. a
    // short link resolved to its destination) — Mongoose won't detect that on its own inside a
    // Mixed field.
    conversationDoc.markModified('properties')
    // Entries the new type doesn't define are kept, so switching back restores those choices
    conversationDoc.features = [
      ...resolved.features,
      ...previousFeatures.filter(({ name }) => !resolved.features.some((feature) => feature.name === name))
    ]
    conversationDoc.markModified('features')

    for (const agentType of resolved.agentTypes) {
      const agent = await agentService.createAgent(agentType.name, conversationDoc, agentType.properties)
      conversationDoc.agents.push(agent)
    }
    for (const adapterProps of resolved.adapters) {
      const adapter = await adapterService.createAdapter(adapterProps, conversationDoc)
      conversationDoc.adapters.push(adapter)
    }

    conversationDoc.conversationType = type
    if (incomingPlatforms !== undefined) {
      conversationDoc.platforms = incomingPlatforms
    }
  }

  conversationDoc = updateDocument(restBody, conversationDoc)

  if (incomingResources !== undefined) {
    const reconciled = await resourceService.updateResources(
      conversationDoc!._id!.toString(),
      oldResources!,
      incomingResources
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    conversationDoc!.resources = reconciled as any
  }

  /* Whatever changed above (a property, the topic, ...) may have made an adapter that was
     deferred at creation time (see createConversation's satisfiesTypeProperties guard) safe to
     create now. This runs on every update, not just ones that flip overall draft status: an
     adapter only depends on conversation properties, never on topic or scheduledEndTime, so it
     can become ready well before the conversation as a whole is no longer Draft. The existence
     check makes this a no-op on every update that doesn't need it. */
  const conversationType = conversationDoc!.conversationType ? getConversationType(conversationDoc!.conversationType) : null
  if (conversationType && satisfiesTypeProperties(conversationDoc!)) {
    const resolved = await resolveConversationType(
      {
        platforms: conversationDoc!.platforms,
        properties: conversationDoc!.properties,
        features: incomingFeatures ?? conversationDoc!.features
      },
      conversationType
    )
    // resolveConversationType may have rewritten conversationDoc.properties in place (e.g. a
    // short link resolved to its destination) — Mongoose won't detect that on its own inside a
    // Mixed field.
    conversationDoc!.markModified('properties')
    for (const adapterProps of resolved.adapters) {
      const adapterType = (adapterProps as { type?: string }).type
      const exists = await Adapter.findOne({ conversation: conversationDoc!._id, type: adapterType })
      if (!exists) {
        const adapter = await adapterService.createAdapter(adapterProps, conversationDoc!)
        conversationDoc!.adapters.push(adapter)
      }
    }
  }

  const wasDraft = conversationDoc!.draft

  conversationDoc!.draft = isConversationDraft(conversationDoc!)

  // Saved before building eventLinks (rather than deriving the slug ourselves a second time) so a
  // renamed conversation's slug is already recomputed by the model's pre('validate') hook by the
  // time buildEventLinksForConversation reads it.
  await conversationDoc!.save()

  /* Rebuilt on every update, not just when platforms/channels look like they changed: unconditional
     is simpler and safer than enumerating every field that could affect a platform's links, and
     it's still cheap in the common case — shortenLinks reuses a previously-shortened link as-is
     unless the long url or the slug actually changed, so an unrelated edit costs no network call,
     only a rename or platform change does. Set (not conditionally skipped) even when undefined, so
     removing the last link-having platform actually clears a previously-stored value instead of
     leaving it stale. */
  conversationDoc!.eventLinks = await buildEventLinksForConversation(conversationDoc!)
  conversationDoc!.markModified('eventLinks') // Mongoose won't detect changes inside a Mixed field without this

  await conversationDoc!.save()

  /* Reschedule auto-start and auto-stop jobs whenever the scheduled times change.
     scheduleConversationAutoStart cancels the existing job before creating the new one,
     so this is safe to call even if a job was already registered. */
  if (restBody.scheduledTime !== undefined && conversationDoc!.scheduledTime) {
    await scheduleConversationAutoStart(conversationDoc!)
    await scheduleAdapterPreStarts(conversationDoc!)
  }
  /* Also reschedule on a preEventMinutes change, or when this update just turned a draft into a
     complete event: openConversationWindow skips drafts (see jobs/handlers/conversation.ts), so
     a draft finished after its pre-event window would have opened never gets one unless this
     edit reschedules it. scheduleConversationPreEventWindow runs the job immediately when the
     computed start time has already passed, so this also covers a late finish. */
  const finishedDraft = wasDraft && !conversationDoc!.draft
  if (
    (restBody.scheduledTime !== undefined || restBody.preEventMinutes !== undefined || finishedDraft) &&
    conversationDoc!.scheduledTime
  ) {
    await scheduleConversationPreEventWindow(conversationDoc!)
  }
  // Unlike scheduleConversationPreEventWindow, the starting-soon job handler already covers
  // drafts (see jobs/handlers/conversation.ts), so finishing a draft never needs a reschedule —
  // only an actual scheduledTime edit does. Cancel outright when it was cleared rather than
  // calling scheduleConversationStartingSoon: that function would just skip rescheduling
  // (nothing to schedule), leaving the stale job from before the clear still armed.
  if (restBody.scheduledTime !== undefined) {
    if (conversationDoc!.scheduledTime) {
      await scheduleConversationStartingSoon(conversationDoc!)
    } else {
      await schedule.cancelConversationStartingSoon(conversationDoc!._id)
    }
  }
  if (restBody.scheduledEndTime !== undefined && conversationDoc!.scheduledEndTime) {
    await scheduleConversationEndingSoon(conversationDoc!)
  }

  await transcript.loadEventMetadataIntoVectorStore(conversationDoc!)
  websocketGateway.broadcastConversationUpdate(conversationDoc)
  return conversationDoc
}

const userConversations = async (user) => {
  const deletedTopics = await Topic.find({ isDeleted: true }).select('_id')
  const followedConversations = await Follower.find({ user }).select('conversation').exec()
  const followedConversationsIds = followedConversations.map((el) => el.conversation).filter((el) => el)
  let conversations = await Conversation.find({
    $and: [
      { $or: [{ owner: user }, { _id: { $in: followedConversationsIds } }] },
      {
        topic: { $nin: deletedTopics }
      },
      {
        experimental: { $ne: true }
      }
    ]
  })
    .populate({ path: 'messages', select: 'id visible' })
    .select(returnFields)
    .exec()
  conversations = await addMessageCount(conversations)
  conversations.forEach((conversation) => {
    if (followedConversationsIds.map((f) => f.toString()).includes(conversation.id)) {
      // eslint-disable-next-line
      conversation.followed = true
    }
  })
  return conversations
}

const findById = async (id) => {
  const conversation = await Conversation.findOne({ _id: id }).populate('followers').select('name slug owner').exec()
  return conversation
}

const findByIdFull = async (id, user) => {
  const conversation = await Conversation.findOne({ _id: id })
    .select(`${returnFields} resources announcements topic`)
    .populate('agents')
    .populate('channels')
    .populate('adapters')
    .populate({ path: 'topic', select: 'name slug description owner private' })
    .exec()
  if (!conversation) {
    throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${id} not found`)
  }
  const followed = (await Follower.findOne({ conversation, user }).select('_id').exec()) !== null
  const conversationPojo = conversation.toObject({
    transform: (doc, ret: ConversationDocument) => {
      // Only transform the top-level conversation document
      if (doc !== conversation) {
        return ret
      }
      const { _id, ...cleanRet } = ret
      const isOwnerOrAdmin = user._id.toString() === conversation.owner.toString() || user.role === 'admin'

      // display channel passcodes only to conversation owner or admin user
      let { channels } = cleanRet
      if (channels && !isOwnerOrAdmin) {
        channels = channels.map((channel) => {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { passcode, ...channelWithoutPasscode } = channel
          return channelWithoutPasscode
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any[]
      }

      // strip agentConfig, generatedContent, and adapter config from non-owners — agentConfig may
      // contain API keys, and generatedContent can hold not-yet-delivered content (e.g. a cached
      // warm-up question meant to arrive as a private DM, not be readable from this endpoint).
      let { agents, adapters } = cleanRet
      if (!isOwnerOrAdmin) {
        if (agents) {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          agents = agents.map(({ agentConfig, generatedContent: _generatedContent, ...rest }) => {
            // Clients need the bot's name to label the chat, so it is the one key that survives.
            const botName = agentConfig?.botName
            return typeof botName === 'string' && botName !== '' ? { ...rest, agentConfig: { botName } } : rest
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          }) as any[]
        }
        if (adapters) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars
          adapters = adapters.map(({ config: _config, ...rest }) => rest) as any[]
        }
      }
      const resources = cleanRet.resources?.map((r) => {
        /* Strip internal fileName and expose hasPdf so the client knows a PDF
           is attached without seeing the on-disk path. */
        const { _id: resourceId, fileName, ...rest } = r as unknown as Record<string, unknown>
        return { ...rest, id: (resourceId as { toString(): string }).toString(), hasPdf: !!fileName }
      })
      return {
        ...cleanRet,
        id: _id.toString(),
        followed,
        ...(channels && { channels }),
        ...(agents && { agents }),
        ...(adapters && { adapters }),
        ...(resources && { resources })
      }
    }
  })

  return conversationPojo
}

const topicConversations = async (topicId) => {
  const conversations = await Conversation.find({ topic: topicId, experimental: { $ne: true } })
    .populate({ path: 'messages', select: 'id visible' })
    .select(returnFields)
    .exec()
  return addMessageCount(conversations)
}

const follow = async (status, conversationId, user) => {
  const conversation = await findById(conversationId)
  if (!conversation) {
    throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${conversationId} not found`)
  }
  const params = {
    user,
    conversation
  }
  if (status === true) {
    const follower = await Follower.create(params)
    conversation.followers.push(follower.toObject())
    conversation.save()
  } else {
    await Follower.deleteMany(params)
  }
}

const allPublic = async () => {
  const deletedTopics = await Topic.find({ isDeleted: true }).select('_id')
  const conversations = await Conversation.find({ topic: { $nin: deletedTopics }, experimental: { $ne: true } })
    .select(returnFields)
    .populate({ path: 'messages', select: 'id visible' })
    .exec()
  return addMessageCount(conversations)
}

const activeConversations = async () => {
  const deletedTopics = await Topic.find({ isDeleted: true }).select('_id')
  const conversations = await Conversation.find({
    topic: { $nin: deletedTopics },
    experimental: { $ne: true },
    active: true
  })
    .select(returnFields)
    .populate({ path: 'messages', select: 'id visible' })
    .exec()
  return addMessageCount(conversations)
}

const deleteConversation = async (id, user) => {
  const conversation = await Conversation.findOne({ _id: id })
    .populate(['topic', 'agents'])
    .select('name slug owner topic active channels')
    .exec()
  if (!conversation) {
    throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${id} not found`)
  }
  if (
    user.role !== 'admin' &&
    user._id.toString() !== conversation.owner.toString() &&
    user._id.toString() !== conversation.topic?.owner?.toString()
  ) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Only conversation or topic owner can delete.')
  }
  if (conversation.active) {
    await stopConversation(id, user)
  }

  try {
    await transcript.deleteTranscript(conversation)
  } catch {
    logger.warn(`Failed to delete transcript for conversation ${conversation._id}.`)
  }

  try {
    await memberBios.deleteMemberBioCollection(conversation._id!.toString())
  } catch {
    logger.warn(`Failed to delete member bio collection for conversation ${conversation._id}.`)
  }

  try {
    await resourceService.deleteResources(conversation._id!.toString())
  } catch {
    logger.warn(`Failed to delete resources for conversation ${conversation._id}.`)
  }

  if (conversation.channels && conversation.channels.length > 0) {
    await Channel.deleteMany({ _id: { $in: conversation.channels } })
  }
  await Conversation.deleteOne({ _id: id })
  await Follower.deleteMany({ conversation })
  await Message.deleteMany({ conversation })
  // Also done by transcript.deleteTranscript, but that call above only logs a failure and carries on
  try {
    await transcript.deleteUnpackRows(conversation._id)
  } catch (error) {
    logger.error(`Failed to delete Unpacker rows for conversation ${conversation._id}`, error)
  }
  await Agent.deleteMany({ conversation })
  await Adapter.deleteMany({ conversation })
  await ConversationMembership.deleteMany({ conversation: id })
}

const patchConversationAgent = async (id, agentId, body, user) => {
  const conversation = await Conversation.findOne({ _id: id }).populate('topic').populate('agents').exec()
  if (!conversation) {
    throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${id} not found`)
  }
  const agentIdStr = agentId.toString() ? agentId.toString() : agentId
  if (
    user.role !== 'admin' &&
    user._id.toString() !== conversation.owner.toString() &&
    user._id.toString() !== conversation.topic?.owner?.toString()
  ) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Only conversation or topic owner can patch agents')
  }
  const agent = conversation.agents.find((a) => a._id!.toString() === agentIdStr)
  if (!agent) {
    throw new ApiError(httpStatus.NOT_FOUND, 'No such agent on this conversation')
  }
  await agentService.patchAgent(agent, body)
  return agent
}

/* One real name covers every room, so an admin who claimed one already carries it into the
   next room rather than being asked for the same name again. A room where someone else holds
   that name is left alone: only the admin can choose what to be called there instead. */
const carryAdminRealName = async (user, conversation) => {
  if (user.role !== 'admin' || !conversation.useRealNames) return
  const conversationId = conversation._id.toString()
  const claimed = user.pseudonyms.filter((p) => p.isRealName)
  if (!claimed.length || claimed.some((p) => p.conversations.includes(conversationId))) return

  try {
    await userService.registerRealName(user, conversationId, claimed[0].pseudonym)
  } catch (err) {
    if (err.statusCode !== httpStatus.CONFLICT) throw err
  }
}

/**
 * @param {Object} [options]
 * @param {boolean} [options.observer] - the caller only wants the room's updates, as a shared
 *   presentation screen does, and is not joining as a participant. It gets no direct channel, because
 *   attendee counts are built from direct channels, and agents never hear it joined as a new member.
 */
const joinConversation = async (conversationOrId, user, { observer = false } = {}) => {
  let conversation = conversationOrId
  if (typeof conversationOrId === 'string' || conversationOrId instanceof mongoose.Types.ObjectId) {
    conversation = await Conversation.findOne({ _id: conversationOrId })
      .select(returnFields)
      .select('enableDMs agents channels topic useRealNames enforceMembership')

    if (!conversation) {
      throw new ApiError(httpStatus.NOT_FOUND, `Conversation with ID ${conversationOrId} not found`)
    }
  }
  await assertMembership(user, conversation)
  if (observer) return conversation
  await carryAdminRealName(user, conversation)

  // Primary signal: atomically mark membership as joined on first visit.
  // Returns the pre-update doc when a record existed and wasn't yet joined; null otherwise.
  const prevMembership = await ConversationMembership.findOneAndUpdate(
    { conversation: conversation._id, userAccount: user._id, joined: { $ne: true } },
    { $set: { joined: true } }
  )
  let firstJoin = prevMembership !== null

  await conversation.populate({ path: 'topic', select: 'private' })

  if (conversation.enableDMs.includes('agents')) {
    await conversation.populate(['channels', 'agents'])

    for (const agent of conversation.agents) {
      const directChannelName = `direct-${user._id}-${agent._id}`
      if (!conversation.channels?.find((channel) => channel.name === directChannelName)) {
        await channelService.createChannel(conversation, {
          name: directChannelName,
          direct: true,
          participants: [user, agent],
          passcode: null
        })
        // Fallback for conversations without membership records: new DM channel = first join.
        // Only admins get into a members-only conversation with no record, and an admin is
        // not a new member to introduce.
        if (!prevMembership && !conversation.enforceMembership) firstJoin = true
      }
    }
  }

  if (firstJoin) {
    const conversationId = conversation._id.toString()
    const topicId = conversation.topic?._id?.toString() ?? conversation.topic?.toString()
    const topicIsPrivate = (conversation.topic as TopicDocument | null)?.private ?? true
    const name = resolveDisplayName(user, conversation).pseudonym
    await agentDispatcher.dispatch(
      {
        type: 'participantJoined',
        conversationId,
        userId: user._id.toString(),
        name,
        bio: user.bio,
        interests: user.interests
      },
      { type: 'conversation', id: conversationId, topicId, topicIsPrivate }
    )
  }

  return conversation
}

function validateReportType(conversation, reportName, agentType?) {
  if (reportName === 'periodicResponses') {
    const hasPeriodicAgent = conversation.agents.some((a) => a.triggers?.periodic)
    if (!hasPeriodicAgent) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Conversation has no periodic agents for periodicResponses report')
    }
  }

  if (reportName === 'directMessageResponses' || reportName === 'userMetrics') {
    const hasPerMessageAgent = conversation.agents.some((a) => a.triggers?.perMessage)
    if (!hasPerMessageAgent) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Conversation has no perMessage agents for this report type')
    }
  }

  if (reportName === 'userMetrics' && agentType) {
    const agent = conversation.agents.find((a) => a.agentType === agentType)
    if (!agent) {
      throw new ApiError(httpStatus.NOT_FOUND, `Agent '${agentType}' not found in conversation`)
    }
  }
}

const generateConversationReport = async (
  conversationId,
  reportName,
  format = 'text',
  timezone = 'UTC',
  additionalChannels: string[] = [],
  agentType?: string
) => {
  const conversation = await Conversation.findOne({ _id: conversationId })
  if (!conversation) throw new ApiError(httpStatus.NOT_FOUND, 'Conversation not found')
  if (conversation.active)
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'Cannot generate a report for an active conversation. Please stop the conversation first.'
    )

  await conversation.populate('agents')

  // Validate report type matches conversation agents
  validateReportType(conversation, reportName, agentType)

  return reportService.generateReport(conversation, reportName, format, timezone, additionalChannels, agentType, {
    name: conversation.name,
    description: conversation.description,
    executedAt: conversation.endTime || conversation.startTime
  })
}

const getFeatures = async (conversationId: string) => {
  const conv = await Conversation.findOne({ _id: conversationId }).select('conversationType properties features').exec()
  if (!conv || !conv.conversationType) {
    throw new ApiError(httpStatus.NOT_FOUND, `Conversation with id ${conversationId} not found`)
  }
  const convType = getConversationType(conv.conversationType)

  if (!convType || !convType.features) {
    throw new ApiError(httpStatus.BAD_REQUEST, `Features not found for this conversation`)
  }

  // defaults to the conversation type's bot name if the conversation's bot name was not found
  const botName = conv.properties?.botName || convType.properties?.find((prop) => prop.name === 'botName')?.default

  const featuresWithState = convType.features.map((feature) => ({
    ...feature,
    enabled: isFeatureEnabled(conv, feature.name)
  }))
  return {
    conversationType: conv.conversationType,
    conversationBotName: botName,
    features: featuresWithState
  }
}

const conversationService = {
  createConversation,
  createConversationFromType,
  userConversations,
  findById,
  topicConversations,
  activeConversations,
  follow,
  findByIdFull,
  allPublic,
  deleteConversation,
  updateConversation,
  patchConversationAgent,
  startConversation,
  stopConversation,
  joinConversation,
  generateConversationReport,
  updateTranscriptStatus,
  getFeatures
}
export default conversationService
