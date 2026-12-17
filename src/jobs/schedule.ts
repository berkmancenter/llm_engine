import agenda from './index.js'
import { ConversationPhase } from '../types/index.types.js'

const schedule = {
  retryArchiveEvent: async (conversationId: string) => {
    const jobs = await agenda.jobs({ name: 'archiveEvent', 'data.conversationId': conversationId })
    for (const job of jobs) {
      if (!['failed', 'skipped'].includes(job.attrs.data.status)) continue
      job.attrs.data = { conversationId, status: 'queued', attempts: 0 }
      job.schedule(new Date())
      await job.save()
    }
  },
  archiveEvent: async (conversationId: string) => {
    const job = agenda.create('archiveEvent', { conversationId, status: 'queued', attempts: 0 })
    job.unique({ 'data.conversationId': conversationId }, { insertOnly: true })
    job.schedule(new Date())
    await job.save()
  },
  /* periodicAgent/cronAgent share one job name across every agent (see define.ts), so the
     recurring-schedule identity has to come from data.agentId rather than from the name.
     agenda.every() can't express that: its upsert key is {name, type:'single'} with no data
     in it at all, so two agents sharing a name would collide into one document. unique()
     upserts on {name, ...query} instead - agenda.create()'s default type is 'normal', which
     routes save() through that path instead of the type:'single' one. This still needs the
     same skipImmediate + $set-on-every-save behavior every() gave us, so callers keep relying
     on the same reschedule-vs-recovery guard (see agent.service's "Boot vs. reschedule" note)
     to decide *whether* to call this at all - it does not itself protect an existing
     nextRunAt the way agenda's type:'single' path partially does. */
  periodicAgent: async (timerPeriod, data) => {
    const job = agenda.create('periodicAgent', data)
    job.unique({ 'data.agentId': data.agentId })
    job.repeatEvery(timerPeriod, { skipImmediate: true })
    await job.save()
  },
  agentResponse: async (data) => {
    await agenda.now('agentResponse', data)
  },
  cancelPeriodicAgent: async (agentId) => {
    await agenda.cancel({ name: 'periodicAgent', 'data.agentId': agentId })
  },
  /* Existence checks so callers can tell "this agent already has a live schedule in the
     shared job collection" from "this agent needs one". Kept here rather than in the
     caller so the job-name format stays owned by this file. */
  periodicAgentExists: async (agentId) => (await agenda.jobs({ name: 'periodicAgent', 'data.agentId': agentId })).length > 0,
  cronAgentExists: async (agentId) => (await agenda.jobs({ name: 'cronAgent', 'data.agentId': agentId })).length > 0,
  cronAgent: async (expression: string, data, timezone?: string) => {
    const job = agenda.create('cronAgent', data)
    job.unique({ 'data.agentId': data.agentId })
    job.repeatEvery(expression, { skipImmediate: true, ...(timezone && { timezone }) })
    await job.save()
  },
  cancelCronAgent: async (agentId) => {
    await agenda.cancel({ name: 'cronAgent', 'data.agentId': agentId })
  },
  autoStartConversation: async (scheduledAt: Date, data) => {
    await agenda.schedule(scheduledAt, 'autoStart', data)
  },
  cancelAutoStartConversation: async (conversationId) => {
    await agenda.cancel({ name: 'autoStart', 'data.conversationId': conversationId })
  },
  // Shared by every conversation window (currently just preEvent; postEvent will reuse this
  // same job once it exists), keyed by `data.phase` so cancelling one window never touches
  // another scheduled for the same conversation.
  triggerOpenConversationWindow: async (scheduledAt: Date, data: { conversationId: string; phase: ConversationPhase }) => {
    await agenda.schedule(scheduledAt, 'openConversationWindow', data)
  },
  cancelOpenConversationWindow: async (conversationId: string, phase: ConversationPhase) => {
    await agenda.cancel({ name: 'openConversationWindow', 'data.conversationId': conversationId, 'data.phase': phase })
  },
  // Recurring, started once the window opens, self-cancelling (see the job handler) once it
  // no longer applies, so no caller outside that handler ever needs to cancel this directly.
  startConversationWindowCountdown: async (data: { conversationId: string; phase: ConversationPhase }) => {
    const job = agenda.create('conversationWindowCountdown', data)
    job.unique({ 'data.conversationId': data.conversationId, 'data.phase': data.phase })
    job.repeatEvery('1 minute', { skipImmediate: true })
    await job.save()
  },
  cancelConversationWindowCountdown: async (conversationId: string, phase: ConversationPhase) => {
    await agenda.cancel({
      name: 'conversationWindowCountdown',
      'data.conversationId': conversationId,
      'data.phase': phase
    })
  },
  // For adapter types that need to be live before the conversation officially starts (see
  // preStartAdapter). Scoped by both conversationId and adapterType so cancelling one adapter
  // type's pre-start never touches another type's, scheduled separately for the same conversation.
  adapterPreStart: async (scheduledAt: Date, data: { conversationId: string; adapterType: string }) => {
    await agenda.schedule(scheduledAt, 'adapterPreStart', data)
  },
  cancelAdapterPreStart: async (conversationId: string, adapterType: string) => {
    await agenda.cancel({ name: 'adapterPreStart', 'data.conversationId': conversationId, 'data.adapterType': adapterType })
  },
  autoStopConversation: async (timerPeriod, data, firstRunAt: Date) => {
    const job = agenda.create(`autoStop - ${data.conversationId}`, data)
    job.repeatEvery(timerPeriod)
    job.schedule(firstRunAt)
    await job.save()
  },
  cancelAutoStopConversation: async (conversationId) => {
    await agenda.cancel({ name: `autoStop - ${conversationId}` })
  },
  batchTranscript: async (timerPeriod, data) => {
    await agenda.every(timerPeriod, `batchTranscript - ${data.conversationId}`, data, { skipImmediate: true })
  },
  cancelBatchTranscript: async (conversationId) => {
    await agenda.cancel({ name: `batchTranscript - ${conversationId}` })
  },
  cleanUpTranscripts: async () => {
    await agenda.every('0 2 * * *', 'clean up expired transcripts')
  },
  cleanUpTopics: async () => {
    await agenda.every('0 1 * * *', 'clean up inactive topics')
  },
  expireUnconfirmedConversations: async () => {
    await agenda.every('0 3 * * *', 'expire unconfirmed organizer confirmations')
  },
  summarizePdf: async (data: { conversationId: string; resourceId: string; filePath: string; citation: string }) => {
    await agenda.now('summarize pdf', data)
  },
  generateConceptGraph: async (data: {
    artifactId: string
    conversationId?: string
    topicId?: string
    callerId: string
    reset?: boolean
  }) => {
    await agenda.now('generateConceptGraph', data)
  },
  conversationEvent: async (data: { agentId: string; event: unknown }) => {
    await agenda.now('conversationEvent', data)
  },
  conversationCost: async (data: { conversationId: string; topicIsPrivate: boolean }) => {
    await agenda.now('conversationCost', data)
  },
  conversationEndingSoon: async (scheduledAt: Date, data: { conversationId: string }) => {
    await agenda.schedule(scheduledAt, 'conversationEndingSoon', data)
  },
  cancelConversationEndingSoon: async (conversationId) => {
    await agenda.cancel({ name: 'conversationEndingSoon', 'data.conversationId': conversationId })
  },
  conversationStartingSoon: async (scheduledAt: Date, data: { conversationId: string }) => {
    await agenda.schedule(scheduledAt, 'conversationStartingSoon', data)
  },
  cancelConversationStartingSoon: async (conversationId) => {
    await agenda.cancel({ name: 'conversationStartingSoon', 'data.conversationId': conversationId })
  },
  pollExpired: async (expirationDate: Date, data: { pollId: string; conversationId: string }) => {
    await agenda.schedule(expirationDate, 'poll expired', data)
  },
  cancelPollExpired: async (pollId: string) => {
    await agenda.cancel({ name: 'poll expired', 'data.pollId': pollId })
  },
  publicInviteResend: async (data: { membershipId: string; attempt: number }) => {
    await agenda.now('publicInviteResend', data)
  },
  retryPublicInviteResend: async (runAt: Date, data: { membershipId: string; attempt: number }) => {
    await agenda.schedule(runAt, 'publicInviteResend', data)
  },
  unpackPendingAsk: async (runAt: Date, data: { askId: string; attempt: number }) => {
    await agenda.schedule(runAt, 'unpackPendingAsk', data)
  },
  unpackVisualCheck: async (runAt: Date, data: { cardId: string; conversationId: string }) => {
    await agenda.schedule(runAt, 'unpackVisualCheck', data)
  }
}

export default schedule
