/* eslint-disable no-console */
/**
 * Dev tooling: compare concept-graph fold strategies on identical input.
 *
 *   capture <topicId> <out.json>   Run a reset refinement (live LLM) and save its extraction, taken after
 *                                  extraction and alias resolution and before any folding.
 *   fold <topicId> <in.json>       Run a reset refinement that folds from a saved extraction: no transcripts
 *                                  are read and no extraction or alias call is made.
 *
 * Both write a new version to the database MONGODB_URL points at, so aim it at a throwaway local database.
 * Options: --caller=<baseUserId> (required, an existing user that may write the artifact).
 *          --control-dir=<dir> (optional) writes, for every graph whose fold the repair pass ran on, <scope>-<id>.json
 *          holding the payload before repair and after it (same fold, so repair off vs on), with the repair report.
 *          The files hold contribution statements: keep them under /srv/dev/scratch.
 * Run from a build: NODE_ENV=development MONGODB_URL=... node dist/scripts/conceptGraphFrozen.js fold ...
 */
import fs from 'node:fs'
import path from 'node:path'
import mongoose from 'mongoose'
import { pathToFileURL } from 'node:url'
import config from '../src/config/config.js'
import BaseUser from '../src/models/user.model/baseUser.model.js'
import { setRepairControlHook } from '../src/services/conceptGraph/consolidate.js'
import conceptGraphService, { FrozenExtraction } from '../src/services/conceptGraph/index.js'
import {
  describeFrozenExtraction,
  parseFrozenExtraction,
  serializeFrozenExtraction
} from '../src/services/conceptGraph/frozenExtraction.js'

export const parseArgs = (args: string[]) => {
  const [command, topicId, file, ...rest] = args
  if (command !== 'capture' && command !== 'fold') throw new Error('usage: capture|fold <topicId> <file.json> --caller=<id>')
  if (!topicId || !mongoose.isValidObjectId(topicId)) throw new Error('a valid topic id is required')
  if (!file) throw new Error('a file path is required')
  const caller = rest.find((a) => a.startsWith('--caller='))?.split('=')[1]
  if (!caller || !mongoose.isValidObjectId(caller)) throw new Error('--caller=<baseUserId> is required')
  const controlDir = rest.find((a) => a.startsWith('--control-dir='))?.slice('--control-dir='.length)
  return { command, topicId, file, caller, ...(controlDir && { controlDir }) }
}

export default async function conceptGraphFrozen(args: string[]) {
  const { command, topicId, file, caller, controlDir } = parseArgs(args)
  if (controlDir) {
    fs.mkdirSync(controlDir, { recursive: true, mode: 0o2770 })
    setRepairControlHook((e) => {
      const name = `${e.scope}-${e.topicId ?? 'unknown'}.json`
      const { scope, topicId: id, before, after, report } = e
      fs.writeFileSync(path.join(controlDir, name), JSON.stringify({ scope, topicId: id, before, after, report }), {
        mode: 0o660
      })
    })
  }
  const frozen = command === 'fold' ? parseFrozenExtraction(fs.readFileSync(file, 'utf8')) : undefined
  if (frozen) console.log('frozen extraction:', JSON.stringify(describeFrozenExtraction(frozen)))
  try {
    await mongoose.connect(config.mongoose.url, config.mongoose.options)
    const user = await BaseUser.findById(caller).exec()
    if (!user) throw new Error('caller not found')
    let captured: FrozenExtraction | undefined
    const result = await conceptGraphService.refineTopicGraph(topicId, user, undefined, {
      reset: true,
      frozen,
      onExtraction: (extraction) => {
        captured = extraction
        /* Written as soon as it exists, so a failure further on does not lose a costly extraction. */
        if (command === 'capture') fs.writeFileSync(file, serializeFrozenExtraction(extraction), { mode: 0o660 })
      }
    })
    if (command === 'capture') {
      if (!captured) throw new Error('nothing was extracted')
      console.log('captured:', JSON.stringify(describeFrozenExtraction(captured)), '->', file)
    }
    console.log('report:', JSON.stringify(result?.report ?? null))
  } finally {
    setRepairControlHook(undefined)
    await mongoose.disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await conceptGraphFrozen(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
  /* The service layer leaves timers and sockets open, which would keep this process alive after the run. */
  process.exit()
}
