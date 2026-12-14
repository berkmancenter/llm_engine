import express from 'express'
import { messageController } from '../../controllers/index.js'
import messageValidation, * as hideValidation from '../../validations/message.validation.js'
import validate from '../../middlewares/validate.js'
import auth from '../../middlewares/auth.js'

const router = express.Router()

/**
 * @swagger
 * tags:
 *   name: Message
 *   description: Manage application Messages
 */

/**
 * @swagger
 * /messages:
 *   post:
 *     summary: Create a new message
 *     description: Creates a new message in a conversation. The message will be processed by agents if enabled.
 *     tags: [Message]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - body
 *               - conversation
 *             properties:
 *               body:
 *                 type: string
 *                 description: The message content
 *               conversation:
 *                 type: string
 *                 description: ID of the conversation to post the message to
 *               bodyType:
 *                 type: string
 *                 description: Type of message body (optional)
 *                 enum: [text, json]
 *               channels:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     name:
 *                       type: string
 *                     passcode:
 *                       type: string
 *                 description: Channels to post the message to
 *     responses:
 *       201:
 *         description: Message created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Message'
 *       400:
 *         description: >-
 *           Bad request - conversation locked or validation error. Also refused: any body whose `type` is an Unpacker
 *           card or visual (`unpack_explanation`, `catch_up_summary` or `unpack_visual`), including one
 *           sent as JSON text under any body type, since clients draw those and only the server may post them.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       422:
 *         description: Unprocessable Entity - message rejected by agent
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/', auth('createMessage'), validate(messageValidation), messageController.createMessage)

/**
 * @swagger
 * /messages/{conversationId}:
 *   get:
 *     summary: Get messages from a conversation
 *     description: Returns all visible messages from a specific conversation, optionally filtered by channels
 *     tags: [Message]
 *     parameters:
 *       - in: path
 *         name: conversationId
 *         required: true
 *         description: ID of the conversation to get messages from
 *         schema:
 *           type: string
 *       - in: query
 *         name: channel
 *         required: false
 *         description: Channel name and optional passcode (format "channelName,passcode"). Can be specified multiple times for multiple channels.
 *         schema:
 *           oneOf:
 *             - type: string
 *             - type: array
 *               items:
 *                 type: string
 *         example: "general,secretcode"
 *     responses:
 *       200:
 *         description: Array of messages from the conversation
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Message'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.route('/:conversationId').get(auth('getConversation'), messageController.conversationMessages)

/**
 * @swagger
 * /messages/{messageId}/vote:
 *   post:
 *     summary: Vote on a message
 *     description: Upvote or downvote a message. Users cannot vote on their own messages or vote multiple times on the same message.
 *     tags: [Message]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: messageId
 *         required: true
 *         description: ID of message to apply vote to
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - status
 *               - direction
 *             properties:
 *               status:
 *                 type: boolean
 *                 description: true to add vote, false to remove vote
 *               direction:
 *                 type: string
 *                 enum: [up, down]
 *                 description: Direction of the vote
 *     responses:
 *       200:
 *         description: Message object with updated vote counts
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Message'
 *       400:
 *         description: Bad request - cannot vote on own message, already voted, or message not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 */
router.route('/:messageId/vote').post(auth('vote'), messageController.vote)

/**
 * @swagger
 * /messages/{messageId}/replies:
 *   get:
 *     summary: Get replies to a message
 *     description: Returns all visible replies to a specific message, sorted by creation time
 *     tags: [Message]
 *     parameters:
 *       - in: path
 *         name: messageId
 *         required: true
 *         description: ID of the parent message to get replies for
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Array of reply messages
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Message'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.route('/:messageId/replies').get(auth('getConversation'), messageController.messageReplies)

/**
 * @swagger
 * /messages/{messageId}/hide:
 *   post:
 *     summary: Hide a message from non-admins
 *     description: >-
 *       Admin only. Hides one message, and its replies, from everyone except admins (who still see it
 *       flagged `hidden: true`) and its author (who keeps seeing it normally). Scoped to the message's
 *       conversation and to the group `chat` channel: a message in any other channel is rejected with 400.
 *       Reversible with DELETE. A message already forwarded to an external adapter (Slack,
 *       Zoom, ...) cannot be recalled and stays visible there. Idempotent.
 *     tags: [Message]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 $ref: '#/components/schemas/HideReason'
 *     responses:
 *       200:
 *         description: >-
 *           Concrete ids that became hidden (the message plus any replies that cascaded; ids that were
 *           already hidden are not repeated).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HideMessagesResult'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       400:
 *         description: The message is not in the `chat` channel, or the id is malformed.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *   delete:
 *     summary: Unhide a message
 *     description: >-
 *       Admin only. Reverses POST. Messages that remain hidden for another reason (their author is hidden,
 *       or an ancestor is still hidden) are not unhidden and are not listed in the result.
 *     tags: [Message]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *                 maxLength: 200
 *                 description: One of the hide reasons, or a short free-text note.
 *     responses:
 *       200:
 *         description: Concrete ids that became visible again.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HideMessagesResult'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router
  .route('/:messageId/hide')
  .post(auth('moderateMessages'), validate(hideValidation.hideMessage), messageController.hideMessage)
  .delete(auth('moderateMessages'), validate(hideValidation.unhideMessage), messageController.unhideMessage)

export default router
