import mongoose from 'mongoose'
import catchAsync from '../../utils/catchAsync.js'
import { checkAuth, getRoomId, getRoomIds, getAdminRoomId, getModeratorTrackerRoomId } from '../utils.js'
import { roleRights } from '../../config/roles.js'
import logger from '../../config/logger.js'
import authChannels from '../../utils/authChannels.js'
import { conversationService } from '../../services/index.js'
import { agentResponseToMessageData } from '../../services/message.service.js'
import { Conversation, Topic } from '../../models/index.js'
import { IChannel } from '../../types/index.types.js'
import introduceOnce from '../../services/agentIntroduction.service.js'
import isPreEventWindowOpen from '../../services/conversation.service/preEventWindow.js'
import websocketGateway from '../websocketGateway.js'
import { resolveDisplayName } from '../../services/user.service.js'

/**
 * @param {boolean} [options.observer] - a shared screen gets the presentation greeting, built fresh
 *   and never saved: saved greetings are keyed by user, and the screen usually runs as the organizer,
 *   so saving would swap greetings between their participant view and the screen.
 */
export async function collectChannelIntros(conversation, channelNames, user, { observer = false } = {}) {
  const intros: ReturnType<typeof agentResponseToMessageData>[] = []
  // Admit the preEvent window too, not just the live event — see isPreEventWindowOpen.
  if (!conversation.active && !isPreEventWindowOpen(conversation)) return intros
  for (const channelName of channelNames) {
    const channel = conversation.channels?.find((c) => c.name === channelName)
    if (!channel) continue
    for (const agent of conversation.agents) {
      agent.conversation = conversation
      const agentIntros = observer
        ? await agent.introduce(channel, 'presentation')
        : await introduceOnce({ conversation, agent, channel, user })
      for (const intro of agentIntros) {
        intros.push(agentResponseToMessageData(intro, agent))
      }
    }
  }
  return intros.map((intro) => ({
    ...intro,
    channels: intro.channels?.map((ch) => ch.name)
  }))
}

/**
 * Who's currently in a conversation's bare room, deduped by userId so a person with two tabs
 * open only counts once. Relies on `fetchSockets()` going through the cluster adapter (see
 * SocketIO.evictFromAdminRooms for the existing precedent), so this reaches sockets held by
 * other worker processes too — no separate counter/map to keep in sync across them.
 */
async function getConversationParticipants(io, roomId: string): Promise<{ id: string; name: string }[]> {
  const sockets = await io.in(roomId).fetchSockets()
  const byUserId = new Map<string, string>()
  for (const s of sockets) {
    if (s.data?.userId) byUserId.set(s.data.userId, s.data.displayName)
  }
  return [...byUserId].map(([id, name]) => ({ id, name }))
}

export default (io, socket) => {
  /* Shared by an explicit conversation:leave, an implicit leave when the same socket joins a
     different conversation without one, and disconnect — all three mean "this socket is no
     longer present here" and must clean up identically. socket.leave() on a room the socket
     isn't in (already left, or disconnect already dropped it) is a harmless no-op, so this is
     always safe to call even when there's nothing to do (the userId/conversationId guard below
     handles that case too).
     Only broadcasts participant:left when no *other* socket of the same user is still in the
     room — a person with two tabs open must not show as having left just because they closed
     one of them. Async but never awaited by callers (including the synchronous, non-catchAsync
     disconnect handler): every awaited step has its own catch, so nothing here ever rejects
     unhandled regardless of whether a caller awaits it. */
  const leaveCurrentPresence = async () => {
    const { conversationId, userId } = socket.data
    if (!conversationId || !userId) return
    const roomId = getRoomId(conversationId)
    socket.leave(roomId)
    socket.leave(getAdminRoomId(conversationId))
    Object.assign(socket.data, { userId: undefined, displayName: undefined, conversationId: undefined })

    let stillPresentElsewhere = false
    try {
      const remainingSockets = await io.in(roomId).fetchSockets()
      stillPresentElsewhere = remainingSockets.some((s) => s.id !== socket.id && s.data?.userId === userId)
    } catch (err) {
      logger.warn(`Could not check for other sockets of user ${userId} in conversation ${conversationId}: ${err}`)
    }
    if (stillPresentElsewhere) return

    await websocketGateway
      .broadcastParticipantLeft(conversationId, { id: userId })
      .catch((err) => logger.warn(`Failed to broadcast participant:left for conversation ${conversationId}: ${err}`))
  }
  const joinUser = catchAsync(async (data) => {
    logger.debug('Joining user via socket. UserId = %s', data.user._id)
    socket.join(data.user._id.toString())
  })
  const joinTopic = catchAsync(async (data) => {
    logger.debug('Joining topic via socket. TopicId = %s', data.topicId)
    // Room names are bare ids, so joining any id the client sends would reach other users' rooms too
    if (!mongoose.isValidObjectId(data.topicId) || !(await Topic.exists({ _id: data.topicId }))) {
      logger.warn(`topic:join refused: ${data.topicId} is not a topic (user ${data.user._id})`)
      return
    }
    socket.join(data.topicId.toString())
  })
  /* Moderators (the same right the hide routes need) also join `admin:<conversation>`, where hidden messages
     arrive flagged. Decided from the user's current role at join time (checkAuth reloads the user for every
     event). A room emit cannot look at the receiving user, so the join is the only check; a role change after
     it is closed by eviction instead (userService.updateUserRole -> websocketGateway.evictFromAdminRooms),
     which finds the user's sockets through the tracker room joined alongside. Chosen over a per-emit check
     because nothing on the emit path knows its recipients. A re-join under a role without the right also
     leaves the room, so a demoted user's socket cannot keep it by joining again. */
  const joinAdminRoomIfAdmin = (data) => {
    const adminRoom = getAdminRoomId(data.conversationId.toString())
    if (!roleRights.get(data.user?.role)?.includes('moderateMessages')) {
      socket.leave(adminRoom)
      return
    }
    socket.join(adminRoom)
    socket.join(getModeratorTrackerRoomId(data.user._id.toString()))
  }
  /* Socket.io gives a client no room attribution on a received event, so a client moving
     between topics — a series' artifacts page navigated to another series — has to leave
     the old room explicitly to stop hearing its topic-level events (e.g. artifact:version
     for that series' graph). Mirrors leaveConversation below; topic:disconnect already
     drops the room on a full disconnect, but that is not the same as navigating away while
     the socket stays open. */
  const leaveTopic = catchAsync(async (data) => {
    logger.debug('Leaving topic via socket. TopicId = %s', data.topicId)
    socket.leave(data.topicId.toString())
  })
  const joinChannel = catchAsync(async (data, callback) => {
    const startedAt = Date.now()
    await authChannels([data.channel], data.conversationId.toString(), data.user)
    const roomId = getRoomId(data.conversationId.toString(), data.channel.name)
    socket.join(roomId)
    joinAdminRoomIfAdmin(data)
    const conversation = await Conversation.findOne({ _id: data.conversationId }).populate(['agents', 'channels'])
    const intros = await collectChannelIntros(conversation, [data.channel.name], data.user)
    logger.info(`Socket join: user ${data.user._id} joined room ${roomId} in ${Date.now() - startedAt}ms`)
    if (typeof callback === 'function') callback({ intros })
  })
  const joinConversation = catchAsync(async (data, callback) => {
    const startedAt = Date.now()
    const observer = data.observer === true
    // Implicit leave: a client switching conversations on the same socket without an
    // intervening conversation:leave would otherwise leave a stale entry in the old
    // conversation's roster forever (its own disconnect, whenever that eventually happens,
    // only ever cleans up whatever conversationId is stamped *then* — this one, not the old one).
    if (socket.data.conversationId && socket.data.conversationId !== data.conversationId.toString()) {
      await leaveCurrentPresence()
    }
    const conversation = await conversationService.joinConversation(data.conversationId.toString(), data.user, {
      observer
    })

    // Support both single channel and array of channels
    const channels: IChannel[] = data.channels || []
    if (data.channel) {
      channels.push(data.channel)
    }

    // Always join the bare conversation room (receives conversation-level events e.g. resources:updated)
    const conversationRoomId = getRoomId(data.conversationId.toString())
    socket.join(conversationRoomId)
    joinAdminRoomIfAdmin(data)

    // A shared-screen observer is not a participant, same as it's excluded from
    // ConversationMembership's firstJoin welcome (see conversation.service/index.js's own
    // joinConversation) — stamping identity only for a real join is what keeps it out of the
    // live roster below, with no separate observer check needed there.
    if (!observer) {
      // resolveDisplayName throws for a useRealNames conversation the user hasn't registered a
      // real name in yet — previously only reached on a member's very first join (gated behind
      // ConversationMembership's firstJoin), but presence needs it on every join, including a
      // returning member who was never required to have a real name just to reconnect and read.
      // Degrade to skipping presence rather than letting the throw reach catchAsync: a bare
      // socket.on registration gets no real `next`, so an uncaught error here would silently
      // drop the ack and hang the client's join instead of failing it cleanly.
      let displayName: string | undefined
      try {
        displayName = resolveDisplayName(data.user, conversation).pseudonym
      } catch (err) {
        logger.warn(`Could not resolve a display name for user ${data.user._id}, skipping live presence: ${err}`)
      }
      if (displayName) {
        const userId = data.user._id.toString()
        // Only broadcast participant:joined for this user's first active tab in this room — a
        // second tab for the same person must not double-count them on anyone else's live total.
        // Checked before stamping socket.data below, so this socket (already room-joined above,
        // but with no userId yet) can't match itself here.
        let alreadyPresentElsewhere = false
        try {
          const existingSockets = await io.in(conversationRoomId).fetchSockets()
          alreadyPresentElsewhere = existingSockets.some((s) => s.data?.userId === userId)
        } catch (err) {
          logger.warn(`Could not check for other sockets of user ${userId} in conversation ${data.conversationId}: ${err}`)
        }

        Object.assign(socket.data, {
          userId,
          displayName,
          conversationId: data.conversationId.toString()
        })

        if (!alreadyPresentElsewhere) {
          await websocketGateway.broadcastParticipantJoined(data.conversationId.toString(), {
            id: userId,
            name: displayName
          })
        }
      }
    }
    const participants = await getConversationParticipants(io, conversationRoomId)

    let intros: Awaited<ReturnType<typeof collectChannelIntros>> = []
    if (channels.length > 0) {
      await authChannels(channels, data.conversationId.toString(), data.user)
      const channelNames = channels.map((ch) => ch.name)
      const roomIds = getRoomIds(data.conversationId.toString(), channelNames) as string[]
      roomIds.forEach((roomId) => socket.join(roomId))
      await conversation.populate(['agents', 'channels'])
      intros = await collectChannelIntros(conversation, channelNames, data.user, { observer })
    }
    // Timed through the agent intros: those LLM calls are the slow part of a join, not the room membership
    logger.info(
      `Socket join: user ${data.user._id} joined room ${conversationRoomId} (${channels.length} channels) in ${
        Date.now() - startedAt
      }ms`
    )
    if (typeof callback === 'function') callback({ intros, participants })
  })
  /* A side-effect-free passcode check — unlike conversation:join/channel:join, never joins a
     room or generates agent intros, so it's safe to call once per incoming client rather than
     once per (shared, service-account-authenticated) connection. Written as a plain function,
     not wrapped in catchAsync: catchAsync's error path calls a `next` callback that socket.io
     never supplies for a bare `socket.on(event, handler)` registration (only socket.use()
     middleware gets one), so a thrown error there is silently swallowed — exactly the behavior
     this handler exists to avoid. Always acks, success or failure, so the caller (bot-media-server,
     deciding whether to admit a browser socket) never has to infer the answer from silence. */
  const verifyChannelPasscode = async (data, callback) => {
    try {
      const conversation = await Conversation.findById(data.conversationId).select('channels').populate('channels')
      if (!conversation) {
        if (typeof callback === 'function') callback({ ok: false, reason: 'notFound' })
        return
      }
      const allowedChannel = conversation.channels?.find((c) => c.name === data.channel)
      const passcodeRequired = !!allowedChannel?.passcode
      await authChannels([{ name: data.channel, passcode: data.passcode }], conversation, data.user)
      if (typeof callback === 'function') callback({ ok: true, passcodeRequired })
    } catch (err) {
      if (typeof callback === 'function') callback({ ok: false, reason: err.reason ?? 'invalid' })
    }
  }
  /* Only the bare room (and the admin room): Socket.io gives a client no room attribution on a received event,
     so a client moving between conversations has to leave the old room to stop hearing
     conversation-level events for it. Channel rooms are still dropped on disconnect. */
  const leaveConversation = catchAsync(async (data) => {
    const roomId = getRoomId(data.conversationId.toString())
    logger.debug('Leaving conversation via socket. Room: %s', roomId)
    socket.leave(roomId)
    socket.leave(getAdminRoomId(data.conversationId.toString()))
    // Only when this is actually the conversation presence is currently tracking for this socket
    // — an unrelated/mismatched leave call must not broadcast or clear state for the wrong one.
    if (socket.data.conversationId === data.conversationId.toString()) {
      await leaveCurrentPresence()
    }
  })
  socket.use(([event, args], next) => {
    logger.debug('Checking auth (JWT) for topic socket requests.')
    checkAuth(event, args, next)
  })
  socket.on('user:join', joinUser)
  socket.on('topic:join', joinTopic)
  socket.on('topic:leave', leaveTopic)
  socket.on('channel:join', joinChannel)
  socket.on('conversation:join', joinConversation)
  socket.on('channel:verifyPasscode', verifyChannelPasscode)
  socket.on('conversation:leave', leaveConversation)
  socket.on('topic:disconnect', () => {
    logger.info('Socket disconnecting from topic.')
    socket.disconnect(true)
  })
  // Identity comes from socket.data (stamped above in joinConversation), not from socket.rooms —
  // socket.io already left every room by the time 'disconnect' fires, but socket.data survives
  // that cleanup. A socket that never joined a conversation (or only ever joined as an observer)
  // has neither field set, so leaveCurrentPresence is a no-op for it.
  socket.on('disconnect', leaveCurrentPresence)
}
