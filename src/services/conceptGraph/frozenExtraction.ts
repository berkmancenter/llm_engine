import { FrozenExtraction } from './index.js'

/*
 * Reading and writing a FrozenExtraction (index.ts) as a file: the dev tooling behind
 * scripts/conceptGraphFrozen.ts. Kept free of config and database imports so it can be tested
 * on its own. The file holds contribution statements, so it must stay inside the shared scratch tree.
 */

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string')

/** Parses and checks a saved extraction; throws a message naming the first thing wrong with it. */
export const parseFrozenExtraction = (raw: string): FrozenExtraction => {
  let data: Partial<FrozenExtraction>
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error('frozen extraction is not valid JSON')
  }
  if (!data || data.version !== 1) throw new Error('frozen extraction has an unsupported version')
  if (!Array.isArray(data.results) || data.results.length === 0) throw new Error('frozen extraction has no results')
  for (const result of data.results) {
    if (!Array.isArray(result?.concepts) || !Array.isArray(result?.contributions) || !Array.isArray(result?.originPrompts)) {
      throw new Error('frozen extraction has a result without concepts, contributions and originPrompts')
    }
  }
  if (!isStringArray(data.texts)) throw new Error('frozen extraction texts must be strings')
  if (!Array.isArray(data.sourceMessages)) throw new Error('frozen extraction has no sourceMessages')
  if (!Array.isArray(data.aliases) || !data.aliases.every(isStringArray))
    throw new Error('frozen extraction aliases are malformed')
  /* Optional, and absent from a file captured before event graphs existed: those events' sources are re-read instead. */
  if (data.eventSources !== undefined) {
    const pairs = (v: unknown) =>
      Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && p.every((x) => typeof x === 'string'))
    if (
      !Array.isArray(data.eventSources) ||
      !data.eventSources.every(
        (e) =>
          typeof e?.conversationId === 'string' &&
          isStringArray(e.texts) &&
          Array.isArray(e.messages) &&
          pairs(e.sourceRefs) &&
          pairs(e.pollRefs)
      )
    )
      throw new Error('frozen extraction eventSources are malformed')
  }
  return data as FrozenExtraction
}

/** Plain counts for the log: what was frozen, without any of its text. */
export const describeFrozenExtraction = (frozen: FrozenExtraction) => ({
  results: frozen.results.length,
  concepts: new Set(frozen.results.flatMap((r) => r.concepts.map((c) => c.label))).size,
  contributions: frozen.results.reduce((n, r) => n + r.contributions.length, 0),
  aliasGroups: frozen.aliases.length,
  eventSources: frozen.eventSources?.length ?? 0,
  sessions: new Set(
    frozen.results.flatMap((r) =>
      [...r.concepts, ...r.contributions].map((n) => n.provenance?.conversationId).filter(Boolean)
    )
  ).size
})

/** The JSON written to disk: stable key order is not promised, but ids come out as strings. */
export const serializeFrozenExtraction = (frozen: FrozenExtraction): string => JSON.stringify(frozen)
