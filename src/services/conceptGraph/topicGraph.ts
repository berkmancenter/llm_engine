import { z } from 'zod'
import { traceable } from 'langsmith/traceable'
import logger from '../../config/logger.js'
import { getChatPromptResponse } from '../../agents/helpers/llmChain.js'
import { ConceptGraphPayload, GraphSession } from '../../types/index.types.js'
import { ExtractionResult } from './assemble.js'

/*
 * The pieces a topic-wide graph needs on top of the per-conversation one.
 *
 * A series unfolds over time, so its graph is refined rather than rebuilt: each event that
 * ends is merged into what the topic already knows and saved as a new version. That is
 * cheaper than re-reading six transcripts every time, and it matches how the understanding
 * actually accumulates — but it makes the merge the load-bearing step, because the same idea
 * will come back in different words months apart.
 */

/* How many established concepts to offer the extractor. A series' vocabulary grows without
   bound while the prompt does not, and the most-connected concepts are the ones an event is
   most likely to touch — so the list is capped by degree rather than truncated by age. */
export const KNOWN_CONCEPT_LIMIT = 60

/* The most concepts a stored series graph version may hold. A hard limit: consolidate.ts'
   foldToCap folds concepts into related ones until the graph is within it, and every version
   refineTopicGraph writes is. Deliberately conservative to start: there's no usage data yet to
   calibrate against, and it's easier to raise this once a real long-running series approaches
   it than to have let an unreadable graph accumulate first. Below KNOWN_CONCEPT_LIMIT for now
   as a result — once real graphs approach this cap, revisit both together. */
export const CONCEPT_CAP = 24

/* How many times foldToCap asks the model for folds before the deterministic fallback makes
   the rest. Each round costs a call; a model that keeps declining should not hold up a version. */
export const MAX_FOLD_ROUNDS = 3

/* How many concepts one survivor should hold folded under it. Soft: it shapes the prompt, is
   logged when exceeded and weighs against a survivor in the fallback, but never fails a fold. */
export const SOFT_MEMBER_CAP = 5

/*
 * The concepts a series has already established, most connected first.
 *
 * Handing these to the extractor is what lets one event's discussion link into the rest of
 * the series: a model that cannot name an earlier concept cannot relate anything to it, so
 * without this every event's contributions stay inside that event and the topic graph is
 * only ever joined where two events happen to coin the same label independently.
 */
export const knownConceptLabels = (payload?: ConceptGraphPayload): string[] => {
  if (!payload?.concepts?.length) return []
  const degree = new Map<string, number>()
  for (const contribution of payload.contributions ?? []) {
    for (const id of contribution.concepts) degree.set(id, (degree.get(id) ?? 0) + 1)
  }
  return [...payload.concepts]
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
    .slice(0, KNOWN_CONCEPT_LIMIT)
    .map((c) => c.label)
}

/*
 * Reads a stored graph back into the shape the assembler works in.
 *
 * Assembly is written against labels rather than ids, so a round-trip through this is what
 * lets an existing graph be merged with a new extraction by exactly the same code path that
 * merges two chunks of one transcript — no second merge implementation to drift.
 *
 * Provenance is carried through deliberately. Ids are not: they are derived from canonical
 * content on the way back out, so a concept that survives the merge is assigned the same id
 * it already had, and versions stay diffable.
 *
 * Folded concept records come along too, with `foldedInto` read back as the survivor's label,
 * which is what lets assembly re-apply every fold the stored graph already made.
 */
export const payloadToExtraction = (payload: ConceptGraphPayload): ExtractionResult => {
  const labelById = new Map(payload.concepts.map((c) => [c.id, c.label]))
  const promptById = new Map(payload.originPrompts.map((p) => [p.id, p.text]))

  return {
    concepts: payload.concepts.map((c) => ({
      label: c.label,
      gloss: c.gloss,
      foldedFrom: c.foldedFrom,
      conversationIds: c.conversationIds,
      provenance: c.provenance
    })),
    contributions: payload.contributions
      .map((k) => ({
        id: k.id,
        kind: k.kind,
        concepts: k.concepts.map((id) => labelById.get(id)).filter((label): label is string => !!label),
        statement: k.statement,
        originPrompt: k.origin ? promptById.get(k.origin) : undefined,
        provenance: k.provenance
      }))
      /* A contribution whose concepts no longer resolve cannot be re-expressed in labels, so
         it is left behind rather than re-entered half-formed. In practice this only fires on
         a graph written before some concept was dropped by a later safety pass. */
      .filter((k) => k.concepts.length > 0),
    originPrompts: payload.originPrompts.map((p) => ({ text: p.text, provenance: p.provenance })),
    ...(payload.foldedConcepts?.length && {
      foldedConcepts: payload.foldedConcepts
        .filter((f) => labelById.has(f.foldedInto))
        .map((f) => ({
          label: f.label,
          foldedInto: labelById.get(f.foldedInto)!,
          gloss: f.gloss,
          conversationIds: f.conversationIds,
          contributions: f.contributions,
          forced: f.forced
        }))
    })
  }
}

/* Every label a stored graph has folded away: its records' labels, plus `foldedFrom` for a
   version written before the records existed. A later event that extracts one of these again
   is re-folded by assembly, so alias resolution must not see it as a free-standing concept —
   otherwise it could alias the label onto some other concept and pull that one into the fold. */
export const foldedLabels = (payload?: ConceptGraphPayload): string[] => {
  if (!payload) return []
  return [
    ...new Set([
      ...(payload.foldedConcepts ?? []).map((f) => f.label),
      ...(payload.concepts ?? []).flatMap((c) => c.foldedFrom ?? [])
    ])
  ]
}

/* Every conversation a payload draws on, in first-seen order: the sessions its concepts list
   plus any single conversation a node's provenance names (contributions and prompts carry
   only that). Read off the finished payload rather than tracked alongside assembly, so a
   session that only survives on carried nodes is still counted and one whose every node was
   dropped is not. */
export const payloadConversationIds = (payload: ConceptGraphPayload): string[] => {
  const ids = new Set<string>()
  for (const concept of payload.concepts) {
    if (concept.provenance?.conversationId) ids.add(concept.provenance.conversationId)
    for (const id of concept.conversationIds ?? []) ids.add(id)
  }
  for (const node of [...payload.contributions, ...payload.originPrompts]) {
    if (node.provenance?.conversationId) ids.add(node.provenance.conversationId)
  }
  return [...ids]
}

export interface SessionConversation {
  _id: unknown
  name?: string
  startTime?: Date
  scheduledTime?: Date
}

/*
 * The payload-level `sessions` list: one entry per conversation, ordered by event date
 * ascending (`order` is 1-based).
 *
 * Only the event's own name and date are exposed, since this is readable by everyone who can
 * read the graph — never a participant name or pseudonym. The date is the start time, or the
 * scheduled time for an event that never started. A conversation that cannot be loaded (since
 * deleted, or moved out of the topic) still gets its id and place in the order; one with no
 * known date sorts after the dated ones, in the order the graph first met it.
 */
export const buildSessions = (conversationIds: string[], conversations: SessionConversation[]): GraphSession[] => {
  const byId = new Map(conversations.map((c) => [String(c._id), c]))
  const entries = conversationIds.map((conversationId, index) => {
    const conversation = byId.get(conversationId)
    const when = conversation?.startTime ?? conversation?.scheduledTime
    const time = when ? new Date(when).getTime() : NaN
    return {
      index,
      time: Number.isFinite(time) ? time : undefined,
      conversationId,
      ...(conversation?.name && { title: conversation.name }),
      ...(Number.isFinite(time) && { date: new Date(time).toISOString() })
    }
  })
  entries.sort((a, b) => {
    if (a.time !== undefined && b.time !== undefined && a.time !== b.time) return a.time - b.time
    if ((a.time === undefined) !== (b.time === undefined)) return a.time === undefined ? 1 : -1
    return a.index - b.index
  })
  return entries.map(({ conversationId, title, date }, i) => ({
    conversationId,
    order: i + 1,
    ...(title && { title }),
    ...(date && { date })
  }))
}

const ALIAS_SCHEMA = z.object({
  groups: z
    .array(
      z.object({
        canonical: z.string().describe('The clearest label for the shared idea, copied exactly from the list.'),
        aliases: z.array(z.string()).describe('The other labels for that same idea, copied exactly from the list.')
      })
    )
    .describe('Only genuine duplicates. Empty when every label is a distinct idea.')
})

const ALIAS_PROMPT = `
You are tidying the concept list of a map built across several sessions of one discussion
series. Because the sessions happened months apart, the same idea often appears under
different wording.

Given the list of concept labels, group together only those that name the SAME idea, and
pick the clearest label in each group as the canonical one.

Group these:
- straightforward rewordings of one idea ("trust registry" / "registry of trusted issuers")
- an abbreviation and its expansion ("VC" / "verifiable credential")
- singular and plural, or a different part of speech, for one idea

Do NOT group:
- two ideas that are merely related, or where one is part of the other ("credential" and
  "credential schema" are different concepts, and collapsing them loses the relationship
  between them, which is what this map is for)
- a general idea and a specific instance of it
- opposites, or two sides of a debate

Merging two distinct concepts destroys information that cannot be recovered, while leaving
a duplicate merely makes the map slightly redundant. When the two readings are close, leave
them apart.

Return only genuine duplicate groups. An empty list is a perfectly good answer.
`.trim()

/**
 * Asks a model which concept labels name the same idea, for AssemblyOptions.aliases.
 *
 * Canonical folding already collapses casing, punctuation and plurals; this catches what it
 * cannot see, which is the whole difficulty of merging a series rather than a single event.
 * Kept to labels alone — a short list, one call, no transcript — so it stays cheap enough to
 * run on every refinement.
 *
 * Fails open, unlike the identity screen: a merge that does not happen leaves a redundant
 * node, which is a cosmetic problem, where a dropped safety check would be a privacy one.
 */
export const resolveConceptAliases = async (llm, labels: string[], topicId?: string): Promise<string[][]> => {
  if (labels.length < 2) return []

  try {
    const result = (await traceable(
      async () =>
        getChatPromptResponse(
          llm,
          ALIAS_PROMPT,
          'Concept labels:\n\n{labels}',
          { labels: labels.join('\n') },
          undefined,
          ALIAS_SCHEMA
        ),
      { name: 'conceptGraphAliasResolution', metadata: { topicId, costPhase: 'postEvent' as const } }
    )()) as z.infer<typeof ALIAS_SCHEMA>

    const known = new Set(labels.map((l) => l.toLowerCase().trim()))
    const groups: string[][] = []
    for (const group of result?.groups ?? []) {
      /* Only labels that were actually in the list: a model that invents or paraphrases one
         would otherwise fold a concept onto a name nothing else uses, quietly renaming it. */
      const members = [group.canonical, ...(group.aliases ?? [])].filter(
        (label) => typeof label === 'string' && known.has(label.toLowerCase().trim())
      )
      if (members.length > 1) groups.push(members)
    }
    if (groups.length > 0) logger.debug(`conceptGraph: alias resolution merged ${groups.length} concept group(s)`)
    return groups
  } catch (error) {
    logger.warn(`conceptGraph: alias resolution failed for topic ${topicId}, merging on exact labels only: ${error}`)
    return []
  }
}

export default {
  payloadToExtraction,
  payloadConversationIds,
  foldedLabels,
  buildSessions,
  resolveConceptAliases,
  knownConceptLabels,
  KNOWN_CONCEPT_LIMIT,
  CONCEPT_CAP,
  MAX_FOLD_ROUNDS,
  SOFT_MEMBER_CAP
}
