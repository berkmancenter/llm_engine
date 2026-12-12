import mongoose from 'mongoose'
import migration from '../../migrations/20261211000001-save-unpacker-off-for-older-events.js'
import setupIntTest from '../utils/setupIntTest.js'

// setupIntTest() only clears collections with a loaded model, and this file loads none, so it cleans up after itself.
setupIntTest()

const conversations = () => mongoose.connection.db!.collection('conversations')
const params = () => ({ name: migration.name, context: { db: mongoose.connection.db! }, path: undefined })

const insertEvent = async (fields: Record<string, unknown>) =>
  (await conversations().insertOne({ name: 'Event', conversationType: 'eventAssistant', ...fields })).insertedId

const featuresOf = async (_id: mongoose.Types.ObjectId) => (await conversations().findOne({ _id }))!.features

describe('save-unpacker-off-for-older-events migration', () => {
  beforeEach(() => conversations().deleteMany({}))
  afterAll(() => conversations().deleteMany({}))

  it('saves the Unpacker as off on an event that has no saved value, keeping its other features', async () => {
    const _id = await insertEvent({ features: [{ name: 'mindmap', enabled: true }] })

    await migration.up(params())

    expect(await featuresOf(_id)).toEqual([
      { name: 'mindmap', enabled: true },
      { name: 'unpacker', enabled: false }
    ])
  })

  it('saves it as off on an event with no features list at all', async () => {
    const _id = await insertEvent({})

    await migration.up(params())

    expect(await featuresOf(_id)).toEqual([{ name: 'unpacker', enabled: false }])
  })

  it('saves it as off on an event whose features list is null', async () => {
    const _id = await insertEvent({ features: null })

    await migration.up(params())

    expect(await featuresOf(_id)).toEqual([{ name: 'unpacker', enabled: false }])
  })

  it('leaves an event that already has a saved value alone', async () => {
    const _id = await insertEvent({ features: [{ name: 'unpacker', enabled: true }] })

    await migration.up(params())

    expect(await featuresOf(_id)).toEqual([{ name: 'unpacker', enabled: true }])
  })

  it('leaves other conversation types alone, since only events have the Unpacker', async () => {
    const _id = await insertEvent({ conversationType: 'communityRoom', features: [] })

    await migration.up(params())

    expect(await featuresOf(_id)).toEqual([])
  })
})
