import type { MigrationFn } from 'umzug'
import type { MigrationContext } from './context.js'

/* An event with no saved Unpacker value follows the type default, which is on. Events made before the switch existed
   have no saved value but were created with it off, so this saves "off" on them. */
const eventsWithoutUnpackerValue = { conversationType: 'eventAssistant', 'features.name': { $ne: 'unpacker' } }

export const up: MigrationFn<MigrationContext> = async ({ context: { db } }) => {
  const result = await db
    .collection('conversations')
    // A pipeline rather than $push, which fails on a features field that is null
    .updateMany(eventsWithoutUnpackerValue, [
      { $set: { features: { $concatArrays: [{ $ifNull: ['$features', []] }, [{ name: 'unpacker', enabled: false }]] } } }
    ])
  return result.modifiedCount
}

// A saved "off" added here looks the same as one the event form saved, so there is nothing safe to undo.
export const down: MigrationFn<MigrationContext> = async () => {}

export default {
  name: '20261211000001-save-unpacker-off-for-older-events',
  up,
  down
}
