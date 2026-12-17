import logger from '../../config/logger.js'
import Agent from '../../models/user.model/agent.model/index.js'
import messageService, { agentResponseToMessageData } from '../../services/message.service.js'
import { AgentResponseZodSchema, ConversationEvent } from '../../types/index.types.js'

const conversationEventTriggerId = (event: ConversationEvent) => {
  switch (event.type) {
    case 'participantJoined':
      return `event:participantJoined:${event.conversationId}:${event.userId}`
    case 'conversationStopped':
      return `event:conversationStopped:${event.conversationId}`
    case 'conversationStarted':
      return `event:conversationStarted:${event.conversationId}`
    case 'conversationWindowOpened':
      return `event:conversationWindowOpened:${event.conversationId}:${event.phase}`
    case 'conversationWindowCountdown':
      return `event:conversationWindowCountdown:${event.conversationId}:${event.phase}:${event.remainingMs}`
    case 'conversationCreated':
      return `event:conversationCreated:${event.conversationId}`
    case 'conversationStartingSoon':
      return `event:conversationStartingSoon:${event.conversationId}`
    default: {
      const _exhaustive: never = event
      throw new Error(`Unhandled event type: ${(_exhaustive as ConversationEvent).type}`)
    }
  }
}

const conversationEvent = async (job) => {
  const { agentId, event } = job.attrs.data
  try {
    const agent = await Agent.findOne({ _id: agentId }).exec()
    if (!agent) {
      logger.warn(`Could not find agent ${agentId}`)
      return
    }
    logger.debug(`conversationEvent handler ${agent._id} - event type: ${event.type}`)

    const triggerId = conversationEventTriggerId(event)
    if (!(await agent.claimResponseTrigger(triggerId))) {
      logger.debug(`conversationEvent handler ${agent._id} - trigger ${triggerId} already handled, skipping`)
      return
    }

    const responses = await agent.onConversationEvent(event)
    for (const response of responses) {
      const parsed = AgentResponseZodSchema.safeParse(response)
      if (!parsed.success) {
        logger.error(`conversationEvent handler ${agent._id} - invalid response shape, skipping`, parsed.error)
        continue
      }
      await messageService.newMessageHandler(agentResponseToMessageData(response, agent), agent)
    }
  } catch (error) {
    logger.error(`conversationEvent job failed for agent ${agentId}`, error)
  }
}

export default { conversationEvent }
