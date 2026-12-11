import type { MigrationFn } from 'umzug'
import type { MigrationContext } from './context.js'

/* Every event used to get a jargon filter agent. Its agent type no longer exists, and an agent with an unknown type
   throws when its event starts or a message reaches it, so each one comes off its event. The agent document stays
   because its old messages still name it as their owner; clients stop loading its private chats once it is no longer
   listed on the event. */
const jargonFilterAgents = { __t: 'Agent', agentType: 'jargonFilterAgent' }

export const up: MigrationFn<MigrationContext> = async ({ context: { db } }) => {
  const users = db.collection('baseusers')
  const agentIds = (await users.find(jargonFilterAgents, { projection: { _id: 1 } }).toArray()).map(({ _id }) => _id)

  if (agentIds.length > 0) {
    await users.updateMany({ _id: { $in: agentIds } }, { $set: { active: false } })
    await db
      .collection<{ agents: unknown[] }>('conversations')
      .updateMany({ agents: { $in: agentIds } }, { $pull: { agents: { $in: agentIds } } })
    await db.collection('agendaJobs').deleteMany({ 'data.agentId': { $in: agentIds } })
  }

  await users.updateMany(
    { 'preferences.jargonClarification': { $exists: true } },
    { $unset: { 'preferences.jargonClarification': '' } }
  )
  return agentIds.length
}

/* Puts each agent back on its event, but inactive and without its schedule, and without anyone's saved preference:
   none of those were recorded. Only useful together with code that still defines the jargon filter agent type. */
export const down: MigrationFn<MigrationContext> = async ({ context: { db } }) => {
  const agents = await db
    .collection('baseusers')
    .find(jargonFilterAgents, { projection: { conversation: 1 } })
    .toArray()
  for (const { _id, conversation } of agents) {
    await db.collection('conversations').updateOne({ _id: conversation }, { $addToSet: { agents: _id } })
  }
}

export default {
  name: '20261211000000-remove-jargon-filter',
  up,
  down
}
