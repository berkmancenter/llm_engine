import archiveEventHandlers from './archiveEvent.js'
import agentHandlers from './agent.js'
import conceptGraphHandlers from './conceptGraph.js'
import conversationHandlers from './conversation.js'
import conversationEventHandlers from './conversationEvent.js'
import conversationCostHandlers from './conversationCost.js'
import inviteHandlers from './invite.js'
import organizerConfirmationHandlers from './organizerConfirmation.js'
import pollHandlers from './poll.js'
import resourceHandlers from './resource.js'
import topicHandlers from './topic.js'
import transcriptHandlers from './transcript.js'
import unpackHandlers from './unpack.js'

const JobHandlers = {
  archiveEvent: archiveEventHandlers.archiveEvent,
  // Agent handlers
  agentResponse: agentHandlers.agentResponse,
  periodicAgent: agentHandlers.periodicAgent,
  conversationEvent: conversationEventHandlers.conversationEvent,
  conversationCost: conversationCostHandlers.conversationCost,

  // Conversation handlers
  autoStartConversation: conversationHandlers.autoStartConversation,
  autoStopConversation: conversationHandlers.autoStopConversation,
  conversationEndingSoon: conversationHandlers.conversationEndingSoon,
  conversationStartingSoon: conversationHandlers.conversationStartingSoon,
  openConversationWindow: conversationHandlers.openConversationWindow,
  preStartAdapter: conversationHandlers.preStartAdapter,
  conversationWindowCountdown: conversationHandlers.conversationWindowCountdown,

  // Invite handlers
  publicInviteResend: inviteHandlers.publicInviteResend,

  // Poll handlers
  pollExpired: pollHandlers.pollExpired,

  // Resource handlers
  summarizePdf: resourceHandlers.summarizePdf,

  // Concept graph handlers
  generateConceptGraph: conceptGraphHandlers.generateConceptGraph,

  // Transcript handlers
  batchTranscript: transcriptHandlers.batchTranscript,
  cleanUpTranscripts: transcriptHandlers.cleanUpTranscripts,

  // Topic handlers
  cleanUpTopics: topicHandlers.cleanUpTopics,

  // Organizer confirmation handlers
  expireUnconfirmedConversations: organizerConfirmationHandlers.expireUnconfirmedConversations,

  // Unpacker handlers
  unpackPendingAsk: unpackHandlers.unpackPendingAsk,
  unpackVisualCheck: unpackHandlers.unpackVisualCheck
}

export default JobHandlers
