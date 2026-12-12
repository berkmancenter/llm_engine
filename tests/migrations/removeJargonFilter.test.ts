import mongoose from 'mongoose'
import migration from '../../migrations/20261211000000-remove-jargon-filter.js'
import setupIntTest from '../utils/setupIntTest.js'

// setupIntTest() only clears collections with a loaded model, and this file loads none, so it cleans up after itself.
setupIntTest()

const users = () => mongoose.connection.db!.collection('baseusers')
const conversations = () => mongoose.connection.db!.collection('conversations')
const agendaJobs = () => mongoose.connection.db!.collection('agendaJobs')
const params = () => ({ name: migration.name, context: { db: mongoose.connection.db! }, path: undefined })

const insertAgent = async (agentType: string, conversation: mongoose.Types.ObjectId) =>
  (await users().insertOne({ __t: 'Agent', agentType, conversation, active: true })).insertedId

const insertPeriodicJob = (agentId: mongoose.Types.ObjectId) =>
  agendaJobs().insertOne({ name: 'periodicAgent', type: 'normal', data: { agentId }, nextRunAt: new Date() })

async function seedEvent() {
  const conversationId = new mongoose.Types.ObjectId()
  const jargonAgent = await insertAgent('jargonFilterAgent', conversationId)
  const eventAssistant = await insertAgent('eventAssistant', conversationId)
  const moderatorNotifier = await insertAgent('moderatorNotifier', conversationId)
  await conversations().insertOne({
    _id: conversationId,
    name: 'Event',
    agents: [eventAssistant, jargonAgent, moderatorNotifier]
  })
  await insertPeriodicJob(jargonAgent)
  await insertPeriodicJob(moderatorNotifier)
  return { conversationId, jargonAgent, eventAssistant, moderatorNotifier }
}

const agentIdsOn = async (conversationId: mongoose.Types.ObjectId) =>
  ((await conversations().findOne({ _id: conversationId }))!.agents as mongoose.Types.ObjectId[]).map(String)

const jobAgentIds = async () => (await agendaJobs().find({}).toArray()).map((job) => String(job.data.agentId))

describe('remove-jargon-filter migration', () => {
  const clear = () => Promise.all([users(), conversations(), agendaJobs()].map((collection) => collection.deleteMany({})))
  beforeEach(clear)
  afterAll(clear)

  it('takes only the jargon filter agent off the event, keeping the other agents in order', async () => {
    const { conversationId, eventAssistant, moderatorNotifier } = await seedEvent()

    await migration.up(params())

    expect(await agentIdsOn(conversationId)).toEqual([String(eventAssistant), String(moderatorNotifier)])
  })

  it('deactivates only the jargon filter agent and keeps its document for old messages', async () => {
    const { jargonAgent, eventAssistant, moderatorNotifier } = await seedEvent()

    await migration.up(params())

    expect(await users().findOne({ _id: jargonAgent })).toMatchObject({ agentType: 'jargonFilterAgent', active: false })
    expect((await users().findOne({ _id: eventAssistant }))!.active).toBe(true)
    expect((await users().findOne({ _id: moderatorNotifier }))!.active).toBe(true)
  })

  it("cancels only the jargon filter agent's scheduled jobs", async () => {
    const { moderatorNotifier } = await seedEvent()

    await migration.up(params())

    expect(await jobAgentIds()).toEqual([String(moderatorNotifier)])
  })

  it('clears the saved jargon clarification preference and keeps the others', async () => {
    const { insertedId } = await users().insertOne({
      username: 'participant',
      preferences: { visualResponse: false, jargonClarification: true }
    })

    await migration.up(params())

    expect((await users().findOne({ _id: insertedId }))!.preferences).toEqual({ visualResponse: false })
  })

  it('down puts the jargon filter agent back on its event', async () => {
    const { conversationId, jargonAgent } = await seedEvent()

    await migration.up(params())
    await migration.down(params())

    expect(await agentIdsOn(conversationId)).toContain(String(jargonAgent))
  })
})
