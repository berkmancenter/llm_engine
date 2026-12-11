/** Just enough of a Conversation to build its links; accepts a document or a plain object. */
export interface LinkableConversation {
  _id?: { toString(): string } | string
  id?: string
  conversationType?: string
  scheduledTime?: Date
  platforms?: string[]
  channels?: { name?: string; passcode?: string | null }[]
}

export interface EventLink {
  url: string
  shortUrl?: string
  label: string
  description?: string
}

export interface Platform {
  name: string
  /** Absent/undefined when this platform has nothing to distribute for this conversation. */
  buildEventLinks?(conversation: LinkableConversation): Record<string, EventLink> | undefined
}
