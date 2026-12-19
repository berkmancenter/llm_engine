import Message from '../models/message.model.js'

/**
 * Whether a Message matching `filter` was created within the last `windowMs` — the standard way
 * to debounce a recurring job/agent tick with no natural per-occurrence id to claim (see
 * jobs/CLAUDE.md's "Recurring job, no natural per-tick id" guidance). Selects only `_id`, never
 * message text (see tests/unit/utils/messageReadGuard.test.ts's allowlist).
 */
export default async function recentMessageExists(filter: Record<string, unknown>, windowMs: number): Promise<boolean> {
  const cutoff = new Date(Date.now() - windowMs)
  const recent = await Message.findOne({ ...filter, createdAt: { $gte: cutoff } })
    .select('_id')
    .lean()
  return Boolean(recent)
}
