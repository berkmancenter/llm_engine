import type { MigrationFn } from 'umzug'
import type { MigrationContext } from './context.js'

/* The Unpacker now starts on, and an event with no saved value for it follows that default. Events made before the
   switch existed have no saved value, but they were created with it off and should stay that way, so this saves it. */
const eventsWithoutUnpackerValue = { conversationType: 'eventAssistant', 'features.name': { $ne: 'unpacker' } }

export const up: MigrationFn<MigrationContext> = async ({ context: { db } }) => {
  const result = await db
    .collection<{ features: { name: string; enabled: boolean }[] }>('conversations')
    .updateMany(eventsWithoutUnpackerValue, { $push: { features: { name: 'unpacker', enabled: false } } })
  return result.modifiedCount
}

// A saved "off" added here looks the same as one the event form saved, so there is nothing safe to undo.
export const down: MigrationFn<MigrationContext> = async () => {}

export default {
  name: '20261211000001-save-unpacker-off-for-older-events',
  up,
  down
}
