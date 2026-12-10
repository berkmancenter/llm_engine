import mongoose from 'mongoose'
import migration, {
  PREVIOUS_SYSTEM_PROMPT,
  UPDATED_SYSTEM_PROMPT
} from '../../migrations/20261210000000-moderator-notifier-sharing-instructions.js'
import moderatorNotifier from '../../src/agents/moderatorNotifier/moderatorNotifier.js'
import setupIntTest from '../utils/setupIntTest.js'

setupIntTest()

const users = () => mongoose.connection.db!.collection('baseusers')
const params = () => ({ name: migration.name, context: { db: mongoose.connection.db! }, path: undefined })

const savedAgent = (system: string, agentType = 'moderatorNotifier') => ({
  __t: 'Agent',
  agentType,
  name: 'Moderator Notifier',
  llmTemplates: { system, user: 'User template' }
})

const storedSystemPrompt = async (_id: mongoose.Types.ObjectId) =>
  ((await users().findOne({ _id }))!.llmTemplates as { system: string }).system

describe('moderator-notifier-sharing-instructions migration', () => {
  it('updates to the current default', () => {
    expect(UPDATED_SYSTEM_PROMPT).toBe(moderatorNotifier.defaultLLMTemplates.system)
  })

  it('adds the sharing rules to a notifier that kept the previous default', async () => {
    const { insertedId } = await users().insertOne(savedAgent(PREVIOUS_SYSTEM_PROMPT))

    await migration.up(params())

    expect(await storedSystemPrompt(insertedId)).toBe(UPDATED_SYSTEM_PROMPT)
  })

  it('leaves a notifier whose prompt an organizer edited alone', async () => {
    const edited = `${PREVIOUS_SYSTEM_PROMPT}\n\nAlso flag questions about pricing.`
    const { insertedId } = await users().insertOne(savedAgent(edited))

    await migration.up(params())

    expect(await storedSystemPrompt(insertedId)).toBe(edited)
  })

  it('leaves other agent types alone', async () => {
    const { insertedId } = await users().insertOne(savedAgent(PREVIOUS_SYSTEM_PROMPT, 'eventAssistant'))

    await migration.up(params())

    expect(await storedSystemPrompt(insertedId)).toBe(PREVIOUS_SYSTEM_PROMPT)
  })

  it('down puts the previous default back', async () => {
    const { insertedId } = await users().insertOne(savedAgent(PREVIOUS_SYSTEM_PROMPT))

    await migration.up(params())
    await migration.down(params())

    expect(await storedSystemPrompt(insertedId)).toBe(PREVIOUS_SYSTEM_PROMPT)
  })
})
