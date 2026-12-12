import eventAssistant from './eventAssistant.js'
import backChannel from './backChannel.js'
import type { ConversationType } from '../types/index.types.js'
import chatbot from './chatbot.js'
import slackCommunityAssistant from './slackCommunityAssistant.js'
import communityRoom from './communityRoom.js'
import eventSetup from './eventSetup.js'
import vibesAnalyst from './vibesAnalyst.js'
import numberCruncher from './numberCruncher.js'
import scorekeeper from './scorekeeper.js'

// Internal conversation types are usable by the service but not exposed via the config API
const internal: Record<string, ConversationType> = {
  chatbot,
  communityRoom,
  slackCommunityAssistant,
  eventSetup,
  vibesAnalyst,
  numberCruncher,
  scorekeeper
}

const defaultConversationTypes: Record<string, ConversationType> = {
  eventAssistant,
  backChannel
}

let conversationTypes: Record<string, ConversationType> = { ...defaultConversationTypes, ...internal }

export const getConversationType = (typeName: string): ConversationType | undefined => conversationTypes[typeName]

// A conversation made before a feature existed has no saved setting for it, so it gets the type's default
export const isFeatureEnabled = (
  conversation: { conversationType?: string; features?: { name: string; enabled?: boolean }[] },
  featureName: string
): boolean => {
  const saved = conversation.features?.find((feature) => feature.name === featureName)
  if (saved) return saved.enabled !== false
  const type = conversation.conversationType ? getConversationType(conversation.conversationType) : undefined
  return type?.features?.find(({ name }) => name === featureName)?.default === true
}

export const getAllConversationTypes = (): Record<string, ConversationType> => ({ ...conversationTypes })

/* The type NAMES carrying adminChannel (see ConversationType), for querying conversations
   by their stored `conversationType` string. Read off the live registry on every call
   rather than computed once at module load, so a setConversationTypes() swap is reflected. */
export const getAdminChannelTypeNames = (): string[] =>
  Object.values(conversationTypes)
    .filter((type) => type.adminChannel)
    .map((type) => type.name)

export const setConversationTypes = (types: Record<string, ConversationType>): void => {
  conversationTypes = types
}

export const resetConversationTypes = (): void => {
  conversationTypes = { ...defaultConversationTypes, ...internal }
}

export default Object.freeze({ ...defaultConversationTypes })
