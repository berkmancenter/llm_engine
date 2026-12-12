import mongoose from 'mongoose'
import httpStatus from 'http-status'
import logger from '../config/logger.js'
import { Message, Conversation, User } from '../models/index.js'
import schedule from '../jobs/schedule.js'
import ApiError from '../utils/ApiError.js'
import websocketGateway from '../websockets/websocketGateway.js'
import { IAgent, IMessage, AgentMessageActions, UNPACK_CARD_TYPES } from '../types/index.types.js'
import authChannels from '../utils/authChannels.js'
import assertMembership from '../utils/assertMembership.js'
import channelService from './channel.service.js'
import { resolveDisplayName } from './user.service.js'
import {
  hiddenMessagesMatch,
  isMessageHidden,
  populateMessagesForModel,
  loadHideContext,
  renderMessageView,
  viewMessageFor,
  viewerOf
} from '../utils/messageVisibility.js'

/**
 * Check if we can create a message and fetch conversation
 *
 * Note for real-name pseudonym entries (isRealName: true, see IPseudonym): they are
 * excluded from the conversation-pin lookup below on purpose, so they never affect
 * who can post here — see the inline comment at pseudoForConversation.
 *
 * Note for real-name pseudonym entries (isRealName: true, see IPseudonym): they are
 * excluded from the conversation-pin lookup below on purpose, so they never affect
 * who can post here — see the inline comment at pseudoForConversation. The lookup
 * itself is skipped entirely for a useRealNames conversation — see the inline comment
 * below.
 * @param {Object} messageBody
 * @param {User} user
 * @returns {Promise<Conversation>}
 */

const fetchConversation = async (messageBody, user) => {
  let { conversation } = messageBody
  if (typeof conversation === 'string' || conversation instanceof mongoose.Types.ObjectId) {
    conversation = await Conversation.findOne({ _id: conversation })
  } else {
    // reload the conversation within the lock to update version
    conversation = await Conversation.findOne({ _id: conversation._id })
  }
  // hidden messages never enter the conversation context handed to agents
  await populateMessagesForModel(conversation, [{ path: 'agents' }, { path: 'channels' }, { path: 'adapters' }], {
    visible: true
  })

  if (conversation.locked) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'This conversation is locked and cannot receive messages.')
  }
  // A useRealNames conversation resolves identity through a real-name entry pre-seeded
  // with this conversation at registration (see userService.createUser), not through
  // this pin — running it there would reject the conversation's very first post before
  // that name resolution ever gets a chance to run.
  if (!conversation.useRealNames) {
    const activePseudo = resolveDisplayName(user, conversation)
    // Real-name entries are excluded here deliberately: they can carry a conversation
    // in their own `conversations` scoping (see userService.createUser), but that's
    // for identity display, not authorship — a real name can never be active (see
    // userService.activatePseudonym), so if this lookup matched one, the member could
    // never post in that conversation with any pseudonym at all, ever (activation is
    // permanently refused for real names, so nothing could later satisfy the match
    // below).
    const pseudoForConversation = user.pseudonyms.find((x) => !x.isRealName && x.conversations.includes(conversation._id))
    if (pseudoForConversation && activePseudo._id.toString() !== pseudoForConversation._id.toString()) {
      logger.error(`CANNOT POST - CONVERSATION: ${pseudoForConversation._id}, ACTIVE: ${activePseudo._id}`)
      throw new ApiError(httpStatus.BAD_REQUEST, 'You cannot post in this conversation with your active pseudonym.')
    }
    if (!pseudoForConversation) {
      /* Atomic $addToSet, not a fetch-mutate-save: this agent/user document can be saved
         concurrently from elsewhere (e.g. an agent answering a chat question at the same
         moment its own periodic tick is persisting a generated response) — a plain .save()
         here raced against that and threw a Mongoose VersionError, dropping the response. */
      await user.updateOne(
        { $addToSet: { 'pseudonyms.$[elem].conversations': conversation._id } },
        { arrayFilters: [{ 'elem.active': true }] }
      )
      user.pseudonyms.forEach((x) => {
        if (x.active && !x.conversations.includes(conversation._id)) x.conversations.push(conversation._id)
      })
    }
  }
  return conversation
}
/**
 * Create a message
 * @param {Object} messageBody
 * @param {User} user
 * @param {Conversation} conversation
 * @param {Object} options - `serverCard`: the server built this message, so it may choose its ID like an agent
 * @returns {Promise<Message>}
 */
const createMessage = async (messageBody, user, conversation, { serverCard = false } = {}) => {
  const activePseudo = resolveDisplayName(user, conversation)
  if (!messageBody.body) throw new ApiError(httpStatus.BAD_REQUEST, 'Message body is required')

  // handle optional channel(s) selection
  if (messageBody.channels) {
    await authChannels(messageBody.channels, conversation, user)
  }

  const message = await Message.create({
    // The websocket path passes client bodies through unvalidated, so only agents and the server may choose an ID
    ...((user.agentType || serverCard) && messageBody._id !== undefined && { _id: messageBody._id }),
    body: messageBody.body,
    ...(messageBody.bodyType !== undefined && { bodyType: messageBody.bodyType }),
    ...(messageBody.createdAt !== undefined && { createdAt: messageBody.createdAt }),
    ...(messageBody.prompt !== undefined && { prompt: messageBody.prompt }),
    ...(messageBody.answersPrompt !== undefined && { answersPrompt: messageBody.answersPrompt }),
    ...(messageBody.parentMessage !== undefined && { parentMessage: messageBody.parentMessage }),
    conversation: conversation._id,
    owner: user,
    pseudonym: activePseudo.pseudonym,
    pseudonymId: activePseudo._id,
    // TODO control this more carefully
    fromAgent: !!messageBody.fromAgent,
    source: messageBody.source,
    channels: messageBody.channels?.map((c) => c.name),
    ...(messageBody.blocks !== undefined && { blocks: messageBody.blocks }),
    // Neutral render instruction (responseKind + renderData) so an adapter can
    // build its own blocks (e.g. Slack Block Kit) at send time.
    ...(messageBody.responseKind !== undefined && { responseKind: messageBody.responseKind }),
    ...(messageBody.renderData !== undefined && { renderData: messageBody.renderData })
  })

  message.parseOutput = messageBody.parseOutput
  if (conversation.useRealNames) message.ownerIsAdmin = user.role === 'admin'

  // Only set visible if it's explicitly included in the request from agent, else use default true
  if ('visible' in messageBody) {
    message.visible = !!messageBody.visible
  }
  conversation.messages.push(message.toObject())
  // Count documents the same way the agent save path does (saveMessage.ts), not the in-memory
  // array: the array here is only filtered on visible, not on parentMessage, so it double-counts
  // replies that messageCount() correctly excludes.
  message.count = await conversation.messageCount()
  message.pause = messageBody.pause
  return message
}

/**
 * Clients append "(Admin)" to an admin's name when they render it, so a role change applies to
 * old messages too. That needs each author's role as it is now, looked up here rather than stored
 * on the message. Only real-name conversations get it: elsewhere it would reveal which anonymous
 * poster is an admin.
 */
const withOwnerIsAdmin = async (messages, conversation) => {
  if (!conversation?.useRealNames) return messages
  const ownerIds = [...new Set(messages.map((m) => m.owner?.toString()).filter(Boolean))]
  const admins = await User.find({ _id: { $in: ownerIds }, role: 'admin' })
    .select('_id')
    .lean()
  const adminIds = new Set(admins.map((a) => a._id.toString()))
  return messages.map((m) => ({ ...m, ownerIsAdmin: adminIds.has(m.owner?.toString()) }))
}

const conversationMessages = async (id, channels, user) => {
  await assertMembership(user, id)
  if (channels?.length) {
    // check channel passcodes first, if any
    await authChannels(channels, id, user)
  }

  // fetch visible in the right channels, including those with no channel (main channel)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const query: any = {
    conversation: id,
    visible: true,
    parentMessage: { $exists: false },
    $or: [{ channels: { $size: 0 } }, { channels: { $in: (channels || []).map((c) => c.name) } }]
  }

  const viewer = viewerOf(user)
  const hideCtx = await loadHideContext(id)

  const messages = await Message.find(query)
    .select(
      'body bodyType owner upVotes downVotes pseudonym pseudonymId createdAt fromAgent source channels prompt answersPrompt hiddenByAdmin'
    )
    .sort({ createdAt: 1 })
    .exec()

  // What this viewer may see of each message; replies counted below follow the same rule.
  const visibleMessages = messages
    .map((msg) => ({ msg, kind: viewMessageFor(msg, viewer, hideCtx) }))
    .filter(({ kind }) => kind !== 'omit')

  // fetch reply counts
  const messageIds = visibleMessages.map(({ msg }) => msg._id)
  const hidesFromViewer = !viewer.isAdmin && hideCtx.display === 'omit' && hideCtx.hiddenIds.size > 0
  const replyCounts = await Message.aggregate([
    {
      $match: {
        parentMessage: { $in: messageIds },
        visible: true,
        // Non-admins don't count hidden replies, except the ones they wrote themselves (they still see those).
        ...(hidesFromViewer && {
          $or: [
            { _id: { $nin: [...hideCtx.hiddenIds].map((hid) => new mongoose.Types.ObjectId(hid)) } },
            ...(viewer.id ? [{ owner: new mongoose.Types.ObjectId(viewer.id) }] : [])
          ]
        })
      }
    },
    {
      $group: {
        _id: '$parentMessage',
        count: { $sum: 1 }
      }
    }
  ])

  const replyCountMap = {}
  replyCounts.forEach((item) => {
    replyCountMap[item._id.toString()] = item.count
  })

  const annotatedMessages = visibleMessages.map(({ msg }) => {
    const mId = msg._id
    const msgObj = msg.toObject({
      transform: (doc, ret) => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { _id, ...cleanRet } = ret as typeof ret & { hiddenByAdmin?: boolean }
        delete cleanRet.hiddenByAdmin

        return {
          ...cleanRet,
          id: mId,
          replyCount: replyCountMap[msg._id.toString()] || 0
        }
      }
    })
    return msgObj
  })

  const conversation = await Conversation.findById(id).select('useRealNames').lean()
  const withAdminLabel = await withOwnerIsAdmin(annotatedMessages, conversation)
  return withAdminLabel.map((m, i) => renderMessageView(m, visibleMessages[i].kind))
}

/**
 * Upvote or downvote a message
 * @param {Object} messageId
 * @param {Object} direction
 * @returns {Promise<Message>}
 */
const vote = async (messageId, direction, status, requestUser) => {
  const user = await User.findById(requestUser.id)
  if (!user) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'User not found')
  }
  const message = await Message.findById(messageId)
  if (!message) {
    throw new ApiError(httpStatus.BAD_REQUEST, `Message with ID ${messageId} not found`)
  }
  await assertMembership(user, message.conversation)
  // A message the voter cannot see is as good as absent to them.
  const hideKind = viewMessageFor(message, viewerOf(user), await loadHideContext(message.conversation._id!))
  if (hideKind === 'omit' || hideKind === 'stub') {
    throw new ApiError(httpStatus.NOT_FOUND, `Message with ID ${messageId} not found`)
  }
  if (message.owner?.toString() === user!._id.toString()) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Users cannot vote for their own messages.')
  }
  // TODO should prevent voting to a channel to which you do not have access
  const votes = message.upVotes?.concat(message.downVotes)
  if (status) {
    if (votes && votes.length > 0) {
      const existingVote = votes.find((x) => x.owner?.toString() === user!._id.toString())
      if (existingVote) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'User has already voted for this message.')
      }
    }
  }
  if (status) {
    if (direction === 'up') {
      message.upVotes.push({ owner: user })
    } else {
      message.downVotes.push({ owner: user })
    }
  } else if (direction === 'up') {
    message.upVotes = message.upVotes.filter((vt) => vt.owner?.toString() !== user!._id.toString())
  } else {
    message.downVotes = message.downVotes.filter((vt) => vt.owner?.toString() !== user!._id.toString())
  }
  // if (status) {
  //   message.votes.push({ owner: user._id, direction: direction})
  // } else {
  //   message.votes.remove({ owner: user._id, direction: direction })
  // }
  await message.save()
  websocketGateway.broadcastNewVote(message)
  return message
}

/**
 * Handle feedback messages by routing them to the feedback channel
 * @param {Object} message
 * @param {User} user
 * @param {Conversation} conversation
 * @returns {Promise<[Message]>}
 */
const handleFeedbackMessage = async (message, user, conversation) => {
  // Find or create the feedback channel
  let feedbackChannel = conversation.channels.find((c) => c.name === 'feedback')
  if (!feedbackChannel) {
    feedbackChannel = await channelService.createChannel(conversation, {
      name: 'feedback',
      direct: false
      // passcode will auto-generate via the model default
    })
  }

  // Create a modified copy of the message for feedback
  let feedbackMessageBody = message.body
  let feedbackBodyType = message.bodyType

  // Transform text messages to JSON format
  if (message.bodyType === 'text') {
    const parts = message.body.split('|').map((p) => p.trim())

    // Validate that all required parts are present
    if (!parts[1] || !parts[2] || !parts[3]) {
      logger.warn('Feedback message missing required parts. Expected format: /feedback|type|messageId|value')
      return []
    }

    // Remove "/feedback" from first element and create JSON body
    feedbackMessageBody = {
      type: parts[1].toLowerCase(),
      messageId: parts[2],
      value: parts[3]
    }
    feedbackBodyType = 'json'
  }

  // Create message object with feedback channel
  const feedbackMessageData = {
    ...message,
    body: feedbackMessageBody,
    bodyType: feedbackBodyType,
    channels: [feedbackChannel]
  }

  // Create and save the message
  const feedbackMessage = await createMessage(feedbackMessageData, user, conversation)

  // NO adapters or websockets for feedback messages

  return [feedbackMessage]
}

/**
 * Handle all stages of processing a new message
 * @param {Object} message
 * @param {User} user
 * @returns {Promise<[Message]>}
 */
// A client may parse any text body that looks like JSON, so text is read whatever its bodyType
const isUnpackCard = (message) => {
  let { body } = message
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body)
    } catch {
      return false
    }
  }
  return UNPACK_CARD_TYPES.includes(body?.type)
}

/**
 * @param {Object} options - `serverCard`: an Unpacker card the server built for this user, such as a share to Group
 *   Chat. Clients can't pass it, so it is the only way a non-agent's message can be a card. Agents don't evaluate it:
 *   it is the assistant's explanation, not something the user wrote. `skipAdapters`: keep it out of chats such as
 *   Zoom, for a message that means nothing without something only the website shows.
 */
const newMessageHandler = async (
  message,
  user,
  request: string | null = null,
  { serverCard = false, skipAdapters = false }: { serverCard?: boolean; skipAdapters?: boolean } = {}
) => {
  if (!user.agentType) {
    await assertMembership(user, message.conversation)
  }
  // `fromAgent` comes from the client's own message, so only the sender's real account says who may post a card
  if (!user.agentType && !serverCard && isUnpackCard(message)) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Only the server can post Unpacker cards.')
  }

  // Check if this is a feedback message
  const isFeedback =
    (message.bodyType === 'text' && message.body?.toLowerCase().startsWith('/feedback')) ||
    (message.bodyType === 'json' && message.body?.feedback === true)

  if (isFeedback) {
    const conversation = await fetchConversation(message, user)
    return await handleFeedbackMessage(message, user, conversation)
  }

  // Existing processing logic continues here
  const conversation = await fetchConversation(message, user)
  let userContributionVisible = true
  const respondingAgents: Array<IAgent> = []
  // A post by a hidden author, or a reply under a hidden message, is hidden from the moment it exists.
  const hideContext = await loadHideContext(conversation._id)
  const hiddenOnArrival = isMessageHidden(
    { owner: user._id, parentMessage: message.parentMessage, channels: message.channels?.map((c) => c.name) },
    hideContext
  )

  let modifiedMessage = {
    ...message,
    pseudonym: resolveDisplayName(user, conversation).pseudonym,
    channels: message.channels?.map((c) => c.name),
    owner: user._id
  }
  // Hidden messages stay out of every model's context, so agents neither evaluate nor answer them.
  if (conversation.enableAgents && !hiddenOnArrival && !serverCard) {
    // process evaluations and check for any rejections. Process in priority order
    const sortedAgents = conversation.agents.sort((a, b) => a.priority - b.priority)
    for (const agent of sortedAgents) {
      // use in memory conversation for speed
      agent.conversation = conversation
      const agentEvaluation = await agent.evaluate(modifiedMessage)
      if (!agentEvaluation) continue
      if (agentEvaluation.action === AgentMessageActions.REJECT) {
        logger.info(`Rejecting message: ${agentEvaluation.suggestion}`)
        throw new ApiError(httpStatus.UNPROCESSABLE_ENTITY, agentEvaluation.suggestion)
      }
      if (agentEvaluation.userMessage) modifiedMessage = agentEvaluation.userMessage
      if (agentEvaluation.action === AgentMessageActions.CONTRIBUTE) respondingAgents.push(agent)
      if (!agentEvaluation.userContributionVisible) userContributionVisible = false
    }
  }

  const messages: Array<IMessage> = []
  let sentMessage = modifiedMessage
  if (userContributionVisible) {
    // Convert channels back to objects for createMessage
    const messageWithObjectChannels = {
      ...modifiedMessage,
      channels: modifiedMessage.channels?.map((channelName) => {
        // First check original message channels
        const originalChannel = message.channels?.find((c) => c.name === channelName)
        if (originalChannel) return originalChannel

        // If not found (agent added it), get from conversation
        const conversationChannel = conversation.channels?.find((c) => c.name === channelName)
        return conversationChannel
      })
    }

    sentMessage = await createMessage(messageWithObjectChannels, user, conversation, { serverCard })
    messages.push(sentMessage)
    sentMessage.owner = user._id

    /* Adapters (Slack, Zoom, ...) are one-way: once a message has been forwarded to an external
       platform, hiding it here cannot recall it, and it stays visible there. The only protection we
       can offer is to never forward a message that is already hidden when it is created (a hidden
       author's chat post, or a chat reply under a hidden message; hiding never applies outside the
       chat channel, so other channels are forwarded as always). Anything forwarded before it was hidden
       remains out there. See moderation.service.ts. */
    for (const adapter of skipAdapters || isMessageHidden(sentMessage, hideContext) ? [] : conversation.adapters) {
      try {
        const adapterMsg = sentMessage.parseOutput ? sentMessage.parseOutput(sentMessage) : sentMessage
        await adapter.sendMessage(adapterMsg)
      } catch (err) {
        logger.error(`Error sending message through adapter ${adapter._id}: ${err.message}`)
      }
    }
    // TODO websocket should be an adapter, keeping here for now until we require messages to have channels
    websocketGateway.broadcastNewMessage(sentMessage, request, hideContext)
  }

  for (const respondingAgent of respondingAgents) {
    await schedule.agentResponse({ agentId: respondingAgent._id, message: sentMessage.toObject() })
  }
  return messages
}

const getMessageReplies = async (messageId, user, messageQuery = {}) => {
  const parentMessage = await Message.findById(messageId).select('conversation').lean()
  if (parentMessage) {
    await assertMembership(user, parentMessage.conversation)
  }

  const replies = await Message.find({
    ...messageQuery,
    parentMessage: messageId
  })
    .sort({ createdAt: 1 })
    .exec()

  const viewer = viewerOf(user)
  const hideCtx = parentMessage ? await loadHideContext(parentMessage.conversation._id!) : null
  const kinds = replies.map((reply) => (hideCtx ? viewMessageFor(reply, viewer, hideCtx) : 'full'))
  /* toJSON rather than lean(): the query has to return documents so the toJSON plugin runs and
     renames _id to id, which is the shape every other message route already returns. */
  const serializedReplies = replies.map((reply) => reply.toJSON()).filter((_, i) => kinds[i] !== 'omit')
  const shownKinds = kinds.filter((kind) => kind !== 'omit')
  const render = (list) => list.map((m, i) => renderMessageView(m, shownKinds[i]))
  if (!parentMessage) return render(serializedReplies)
  const conversation = await Conversation.findById(parentMessage.conversation).select('useRealNames').lean()
  if (!conversation?.useRealNames) return render(serializedReplies)
  return render(await withOwnerIsAdmin(serializedReplies, conversation))
}

// duplicate messages from one conversation to another
export const duplicateConversationMessages = async (conversationOrId, duplicateConversationOrId, messageQuery = {}) => {
  let conversation = conversationOrId
  if (typeof conversationOrId === 'string' || conversationOrId instanceof mongoose.Types.ObjectId) {
    conversation = await Conversation.findOne({ _id: conversationOrId })
  }

  /* Hidden messages are not copied into another conversation: the copies feed experiments' model context, and the
     copy has no moderation log or admin to explain or undo a hide. The model audience also drops a hidden author's
     messages and replies under a hidden one, so a copied reply never points at a missing parent. */
  const messages = await Message.find({
    ...messageQuery,
    ...(await hiddenMessagesMatch(conversation._id, 'model')),
    conversation: conversation._id
  })

  const duplicateConversationId = duplicateConversationOrId._id || duplicateConversationOrId

  const duplicatedMessages = messages.map((msg) => {
    // hiddenByAdmin is moderation state of the source conversation; a copy starts unflagged
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { _id, hiddenByAdmin, ...msgData } = msg.toObject()
    const obj = {
      ...msgData,
      conversation: duplicateConversationId
    }
    return obj
  })

  await Message.insertMany(duplicatedMessages)
}

export const agentResponseToMessageData = (response, agent) => ({
  ...(response.messageId !== undefined && { _id: response.messageId }),
  body: response.message,
  ...(response.messageType !== undefined && { bodyType: response.messageType }),
  ...(response.createdAt !== undefined && { createdAt: response.createdAt }),
  conversation: agent.conversation,
  fromAgent: true,
  visible: response.visible,
  pause: response.pause,
  pseudonym: agent.pseudonyms[0].pseudonym,
  pseudonymId: agent.pseudonyms[0]._id,
  upVotes: [],
  downVotes: [],
  channels: response.channels,
  parseOutput: agent.parseOutput,
  ...(response.replyFormat !== undefined && { prompt: response.replyFormat }),
  ...(response.parent !== undefined && { parentMessage: response.parent }),
  /* Pass adapter-specific blocks (e.g. Slack Block Kit) through to the
     message so the adapter can include them in the outbound API call. */
  ...(response.blocks !== undefined && { blocks: response.blocks }),
  /* Pass the neutral render instruction through so the Slack adapter can
     render it into blocks at send time. */
  ...(response.responseKind !== undefined && { responseKind: response.responseKind }),
  ...(response.renderData !== undefined && { renderData: response.renderData }),
  /* Sibling of renderData: the scalar metrics a curatedVibesSummary card was built from, so a
     later thread reply can answer a follow-up question about the same numbers. */
  ...(response.metricsContext !== undefined && { metricsContext: response.metricsContext }),
  ...(response.provenance !== undefined && { provenance: response.provenance }),
  source: { type: 'agent', ...(response.proactive === true && { proactive: true }) }
})

const messageService = {
  fetchConversation,
  createMessage,
  conversationMessages,
  vote,
  duplicateConversationMessages,
  agentResponseToMessageData,
  newMessageHandler,
  getMessageReplies
}
export default messageService
