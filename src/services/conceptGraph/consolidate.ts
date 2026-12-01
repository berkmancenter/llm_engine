import { z } from 'zod'
import { traceable } from 'langsmith/traceable'
import logger from '../../config/logger.js'
import { getChatPromptResponse } from '../../agents/helpers/llmChain.js'
import { ConceptGraphPayload, GraphConcept } from '../../types/index.types.js'
import { addReports, assembleGraph, AssemblyReport } from './assemble.js'
import { StatementCheckInput } from './quoteSafety.js'
import { CONCEPT_CAP, MAX_FOLD_ROUNDS, payloadToExtraction, SOFT_MEMBER_CAP } from './topicGraph.js'

/*
 * Folds a series graph that has grown past CONCEPT_CAP (topicGraph.ts) back within it. The cap
 * is hard: foldToCap asks the model for AssemblyOptions.foldedGroups (assemble.ts) a bounded
 * number of times, then makes whatever folds are still needed itself.
 *
 * Deliberately its own prompt, not a loosened ALIAS_PROMPT (topicGraph.ts): alias resolution's
 * whole job is catching genuine synonyms, and it is conservative on purpose — "merging two
 * distinct concepts destroys information that cannot be recovered." This pass is the opposite
 * instruction. It only runs once the map is too large to show every case at its own size, and
 * its job is to say which ideas are narrow enough cases of another that a reader would
 * comfortably find them described under it — which is exactly the kind of merge ALIAS_PROMPT is
 * written to refuse. Reusing or loosening that prompt would teach it to merge things it exists
 * to leave alone; this module exists so it doesn't have to.
 */

const CONSOLIDATE_SCHEMA = z.object({
  folds: z
    .array(
      z.object({
        into: z
          .string()
          .describe("The group's most central concept, which survives the fold. Copied exactly from the list."),
        fold: z.array(z.string()).describe('The other concepts in the group, folded into it. Copied exactly from the list.')
      })
    )
    .describe('Enough groups to fold away at least the number of concepts asked for.')
})

const PROMPT_HEAD = `
You are trimming an overgrown concept map, built across many sessions of one discussion
series, back down to a size a reader can actually take in.

You are given concepts from the map, each with its own short gloss, how many relationships
connect it to the rest of the map, and which sessions it came up in, and told exactly how many
concepts to fold away.

Group concepts that belong together at a coarser grain. In each group, name the survivor (the
most central member, the one a reader would look under to find the others) and list the
concepts to fold into it. Prefer folding a narrower case, a specific instance, or a restatement
into the broader idea it belongs to.

A folded concept is not lost: its label, its description and the sessions it came up in are
kept under the survivor, which keeps its own label and meaning unchanged.
`.trim()

const PROMPT_MODES = {
  /* Within one session: the model only ever sees that session's own concepts. */
  session: `
All of these concepts came up in one session. Fold this session's concepts down to a tighter
list of its own themes: fold restatements and narrow cases into the broader idea of the same
session. Keep every distinct theme of the session represented by a survivor of its own, and do
not let a broad concept swallow a different theme. Never look for connections to other
sessions; they are handled later.
`.trim(),
  /* Across events: the model sees the combined survivors and must bring the events together. */
  bridge: `
The concepts come from more than one session. Your job is to join the sessions: find groups in
which at least one concept comes from one session and at least one comes from another, because
they are the same theme, or a case of it, discussed in each. Every group you propose must span
at least two sessions; groups made of one session's concepts alone are discarded. Prefer a
survivor that already appears in several sessions, and never fold away a concept that appears
in several sessions into one that appears in only one. The number asked for is a ceiling, not a target: fewer
genuine cross-session pairs than that is the normal case, so propose only the genuine ones. Never
join ideas that do not belong together just to mix sessions, and never pile many ideas under one
survivor: a group of cross-session pairs is better than one broad catch-all.
`.trim(),
  tighten: `
Any concepts may be grouped, including two of the least-connected ones together. Where a group
can span more than one session, prefer that, but never join ideas that do not belong together
just to mix sessions.
`.trim()
}

const PROMPT_TAIL = `
Keep groups small: aim for no more than about ${SOFT_MEMBER_CAP} folded concepts under any one
survivor, counting those it already holds (shown for each concept). A survivor gathering a
long list of loosely related ideas is a grab-bag, not a theme: prefer more, tighter groups,
and only fold ideas together that a reader would expect to find described under one name.
This is a guide, not a hard limit.

The one thing never to fold together is two ideas that are opposed, or two sides of a live
debate: a fold must never make a concept look like it took a position it did not.

Copy every label exactly as it is listed. A concept may appear in at most one group, and a
survivor may not itself be folded into another group. The number of concepts you fold away
(every concept listed after "fold", counted across all groups) must equal the number asked for.
Fewer is better than more: folding too many cannot be undone, while any shortfall is
finished by a later step.
`.trim()

export type FoldMode = keyof typeof PROMPT_MODES

const buildPrompt = (mode: FoldMode) => [PROMPT_HEAD, PROMPT_MODES[mode], PROMPT_TAIL].join('\n\n')

export interface ConsolidationCandidate {
  label: string
  gloss?: string
  /* How many contribution links this concept has. */
  degree: number
  /* How many sessions it came up in. */
  sessions?: number
  /* Which sessions of the series it came up in, as short labels such as "Session 2 (2026-10-14)". */
  sessionLabels?: string[]
  /* Ids of the sessions it came up in, for the bridge sanitiser; never shown to the model. */
  sessionIds?: string[]
  /* How many concepts earlier folds already put under this one. */
  held?: number
}

/*
 * Every concept, least central first: fewest contributions, then fewest sessions, then id, so
 * the order is the same for the same graph however it was assembled.
 */
export const rankConcepts = (payload: ConceptGraphPayload): (GraphConcept & { degree: number })[] => {
  const degree = new Map<string, number>()
  for (const contribution of payload.contributions) {
    for (const id of contribution.concepts) degree.set(id, (degree.get(id) ?? 0) + 1)
  }
  return payload.concepts
    .map((c) => ({ ...c, degree: degree.get(c.id) ?? 0 }))
    .sort(
      (a, b) =>
        a.degree - b.degree ||
        (a.conversationIds?.length ?? 0) - (b.conversationIds?.length ?? 0) ||
        a.id.localeCompare(b.id)
    )
}

/**
 * @param concepts Every concept on the map.
 * @param mustRemove How many concepts the folds have to remove to bring the map within `cap`.
 * @returns Groups shaped like AssemblyOptions.aliases/foldedGroups — each group's first entry
 *   is the surviving label, the rest are labels to fold into it — or the error the call failed
 *   with. Every label is the listed spelling, whatever casing the model copied it in.
 *
 * Neither fails open nor closed: the caller treats an error as "the model will not help" and
 * makes the folds itself (see foldToCap), so a failure costs fold quality, never the cap and
 * never the version.
 */
export const proposeConsolidations = async (
  llm,
  concepts: ConsolidationCandidate[],
  { cap, mustRemove, mode = 'tighten', feedback }: { cap: number; mustRemove: number; mode?: FoldMode; feedback?: string },
  topicId?: string
): Promise<{ groups: string[][]; error?: unknown; nonBridging?: number; softCapDropped?: number }> => {
  if (concepts.length < 2 || mustRemove <= 0) return { groups: [] }

  const describe = (c: ConsolidationCandidate) =>
    `- "${c.label}"${c.gloss ? `: ${c.gloss}` : ''} (connects to ${c.degree}; sessions ${c.sessions ?? 0}` +
    `${c.sessionLabels?.length ? `: ${c.sessionLabels.join(', ')}` : ''}` +
    `${c.held ? `; already holds ${c.held} folded` : ''})`

  let result: z.infer<typeof CONSOLIDATE_SCHEMA>
  try {
    result = (await traceable(
      async () =>
        getChatPromptResponse(
          llm,
          buildPrompt(mode),
          'The map holds {count} concepts and may show at most {cap}. Fold away {limit} {mustRemove}.{feedback}\n\n' +
            'Concepts:\n\n{concepts}',
          {
            count: String(concepts.length),
            cap: String(cap),
            mustRemove: String(mustRemove),
            limit: mode === 'bridge' ? 'at most' : 'exactly',
            feedback: feedback ? `\n${feedback}` : '',
            concepts: concepts.map(describe).join('\n')
          },
          undefined,
          CONSOLIDATE_SCHEMA
        ),
      { name: 'conceptGraphConsolidation', metadata: { topicId, costPhase: 'postEvent' as const } }
    )()) as z.infer<typeof CONSOLIDATE_SCHEMA>
  } catch (error) {
    logger.warn(`conceptGraph: consolidation failed for topic ${topicId}, folding deterministically instead: ${error}`)
    return { groups: [], error }
  }

  /* Only labels actually offered, matched without regard to case and returned in their listed
     spelling: a model that invents or paraphrases one would otherwise fold onto or away a
     concept nothing else expects. And no chains: a member belongs to one group only and is
     never also a survivor, so one round's groups apply in any order with the same result. */
  const offered = new Map(concepts.map((c) => [c.label.toLowerCase().trim(), c.label]))
  const survivors = new Set<string>()
  const members = new Set<string>()
  const dropped: string[] = []
  const bySurvivor = new Map<string, string[]>()
  for (const fold of result?.folds ?? []) {
    const into = offered.get(fold.into?.toLowerCase().trim() ?? '')
    if (!into || members.has(into)) {
      dropped.push(`survivor "${fold.into}"`)
      continue
    }
    for (const raw of fold.fold ?? []) {
      const member = offered.get(raw?.toLowerCase().trim() ?? '')
      if (!member || member === into || members.has(member) || survivors.has(member)) {
        if (member !== into) dropped.push(`member "${raw}"`)
        continue
      }
      survivors.add(into)
      members.add(member)
      bySurvivor.set(into, [...(bySurvivor.get(into) ?? []), member])
    }
  }
  if (dropped.length > 0) {
    logger.info(`conceptGraph: consolidation for topic ${topicId} ignored ${dropped.length} label(s): ${dropped.join(', ')}`)
  }
  let groups = [...bySurvivor].map(([into, folded]) => [into, ...folded])
  let nonBridging = 0
  let softCapDropped = 0
  if (mode === 'bridge') {
    /* Only groups that really join sessions count, and a concept that already bridges sessions is
       never folded into one that does not: that would lose the bridge. */
    const sessionsOf = new Map(concepts.map((c) => [c.label, new Set(c.sessionIds ?? [])]))
    groups = groups
      .map(([into, ...folded]) => [
        into,
        ...folded.filter((m) => (sessionsOf.get(m)?.size ?? 0) <= 1 || (sessionsOf.get(into)?.size ?? 0) > 1)
      ])
      .map(([into, ...folded]) => {
        /* In this mode the soft limit is enforced: a bridge is a pair or a small group, and what
           does not fit under the survivor is left for the later rounds. Members that bring a
           session the survivor lacks are kept first. */
        const room = Math.max(0, SOFT_MEMBER_CAP - (concepts.find((c) => c.label === into)?.held ?? 0))
        const brings = (m: string) => [...(sessionsOf.get(m) ?? [])].some((x) => !sessionsOf.get(into)?.has(x))
        const kept = [...folded.filter(brings), ...folded.filter((m) => !brings(m))].slice(0, room)
        softCapDropped += folded.length - kept.length
        return [into, ...kept]
      })
      .filter((g) => {
        const union = new Set(g.flatMap((label) => [...(sessionsOf.get(label) ?? [])]))
        const ok = g.length > 1 && union.size > 1
        if (!ok) nonBridging += 1
        return ok
      })
  }
  const held = new Map(concepts.map((c) => [c.label, c.held ?? 0]))
  const oversized = groups.filter(([into, ...folded]) => (held.get(into) ?? 0) + folded.length > SOFT_MEMBER_CAP)
  for (const [into, ...folded] of oversized) {
    logger.info(
      `conceptGraph: consolidation for topic ${topicId} puts ${(held.get(into) ?? 0) + folded.length} concepts ` +
        `under "${into}", over the soft limit of ${SOFT_MEMBER_CAP}`
    )
  }
  if (groups.length > 0) {
    logger.debug(`conceptGraph: consolidation proposed folding ${members.size} concept(s) into ${groups.length} group(s)`)
  }
  return { groups, ...(mode === 'bridge' && { nonBridging, softCapDropped }) }
}

/* Per fold past the soft member limit, large enough to outweigh any plausible similarity. */
const SOFT_OVER_PENALTY = 10

/* Concepts folded under each survivor: the records, or the labels where a record was dropped. */
const foldedCounts = (payload: ConceptGraphPayload): Map<string, number> =>
  new Map(
    payload.concepts.map((c) => [
      c.id,
      Math.max(c.foldedFrom?.length ?? 0, (payload.foldedConcepts ?? []).filter((f) => f.foldedInto === c.id).length)
    ])
  )

const STOPWORDS = new Set([
  'about',
  'their',
  'there',
  'these',
  'those',
  'which',
  'while',
  'where',
  'other',
  'into',
  'from',
  'with',
  'that',
  'this',
  'what',
  'when',
  'they',
  'have',
  'been',
  'more',
  'than',
  'such',
  'also'
])
const tokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4 && !STOPWORDS.has(t))
  )

/**
 * The fallback for whatever the model would not fold: exactly `count` folds, chosen by a fixed
 * rule, so the same graph always folds the same way.
 *
 * The `count` least central concepts (rankConcepts) are folded, each into whichever of the rest
 * it has most in common with: neighbours shared through contributions, plus words shared
 * between labels and glosses, less a little for each fold the target already holds so one
 * concept does not swallow the map. Direct adjacency only breaks ties, since folding a concept
 * into its own neighbour collapses the contribution between them. Members never survive and
 * survivors are never folded, so there are no chains and each member removes exactly one
 * concept from the surface.
 */
export const deterministicPlan = (payload: ConceptGraphPayload, count: number): string[][] => {
  if (count <= 0) return []
  const ranked = rankConcepts(payload)
  const members = ranked.slice(0, count)
  const targets = ranked.slice(count)
  if (targets.length === 0) return []

  const neighbours = new Map<string, Set<string>>()
  for (const contribution of payload.contributions) {
    for (const id of contribution.concepts) {
      const set = neighbours.get(id) ?? new Set<string>()
      for (const other of contribution.concepts) if (other !== id) set.add(other)
      neighbours.set(id, set)
    }
  }
  const words = new Map(payload.concepts.map((c) => [c.id, tokens(`${c.label} ${c.gloss ?? ''}`)]))
  const held = foldedCounts(payload)
  const sessionsOf = new Map(payload.concepts.map((c) => [c.id, new Set(c.conversationIds ?? [])]))
  const overlap = (a: Set<string>, b: Set<string>) => [...a].filter((x) => b.has(x)).length

  const groups = new Map<string, string[]>()
  for (const member of members) {
    const mine = neighbours.get(member.id) ?? new Set<string>()
    let best: { target: (typeof targets)[number]; score: number; adjacent: boolean } | undefined
    for (const target of targets) {
      const score =
        overlap(mine, neighbours.get(target.id) ?? new Set()) +
        overlap(words.get(member.id)!, words.get(target.id)!) -
        0.5 * (held.get(target.id) ?? 0) -
        /* A survivor that would end up past the soft limit is a last resort. */
        SOFT_OVER_PENALTY * Math.max(0, (held.get(target.id) ?? 0) + 1 - SOFT_MEMBER_CAP) +
        /* A little for reaching a session the target does not yet cover, so a fold bridges events. */
        ([...(sessionsOf.get(member.id) ?? [])].some((s) => !sessionsOf.get(target.id)?.has(s)) ? 1 : 0)
      const adjacent = mine.has(target.id)
      /* targets is ranked least central first, so on a full tie the later (more central) wins. */
      if (!best || score > best.score || (score === best.score && (adjacent || !best.adjacent))) {
        best = { target, score, adjacent }
      }
    }
    const { target } = best!
    held.set(target.id, (held.get(target.id) ?? 0) + 1)
    groups.set(target.label, [...(groups.get(target.label) ?? []), member.label])
  }
  return [...groups].map(([into, folded]) => [into, ...folded])
}

export interface GroupBalance {
  survivor: string
  size: number
  /* Distinct sessions the group's concepts came up in. */
  sessions: number
  /* One session supplies at least DOMINANCE_SHARE of a group of three or more, in a series of
     more than one session. */
  dominated: boolean
}

const DOMINANCE_SHARE = 0.8

/*
 * Per-group session balance of proposed folds, measured on the payload they are about to be
 * applied to. A check for the log and the report, not a gate: a fold that fails it is still
 * applied.
 */
export const sessionBalance = (payload: ConceptGraphPayload, groups: string[][]): GroupBalance[] => {
  const byLabel = new Map(payload.concepts.map((c) => [c.label, new Set(c.conversationIds ?? [])]))
  const seriesSessions = new Set(payload.concepts.flatMap((c) => c.conversationIds ?? []))
  return groups.map(([survivor, ...members]) => {
    const all = [survivor, ...members].map((label) => byLabel.get(label) ?? new Set<string>())
    const union = new Set(all.flatMap((s) => [...s]))
    const soloCounts = new Map<string, number>()
    for (const s of all) {
      if (s.size === 1) {
        const [only] = [...s]
        soloCounts.set(only, (soloCounts.get(only) ?? 0) + 1)
      }
    }
    const biggest = Math.max(0, ...soloCounts.values())
    return {
      survivor,
      size: all.length,
      sessions: union.size,
      dominated: seriesSessions.size > 1 && all.length >= 3 && biggest / all.length >= DOMINANCE_SHARE
    }
  })
}

const logBalance = (payload: ConceptGraphPayload, groups: string[][], topicId?: string): number => {
  const balance = sessionBalance(payload, groups)
  const dominated = balance.filter((b) => b.dominated)
  const spanning = balance.filter((b) => b.sessions > 1).length
  logger.info(
    `conceptGraph: topic ${topicId} fold balance: ${spanning}/${balance.length} group(s) span more than one ` +
      `session, ${dominated.length} dominated by one session`
  )
  for (const b of dominated) {
    logger.info(`conceptGraph: topic ${topicId} fold group "${b.survivor}" (${b.size} concepts) is dominated by one session`)
  }
  return dominated.length
}

/* Counters this module adds to the assembly report. */
type CounterKey =
  | 'sessionStageFolds'
  | 'bridgeStageFolds'
  | 'bridgeGroups'
  | 'tightenFolds'
  | 'overshootRejections'
  | 'overshootTrims'

/* A proposal removing more than this many past what is needed is rejected and asked for again. */
const OVERSHOOT_TOLERANCE = 2
/* Stage 1 leaves this much more than the cap in total, so the bridging round has groups to make. */
const SESSION_STAGE_HEADROOM = 1.15
const MIN_SESSION_BUDGET = 4
const BRIDGE_ROUNDS = 2

/* Labels of the groups that join sessions, for the trim: a bridge is the last thing to give up. */
const bridgingOf = (concepts: ConsolidationCandidate[] | { label: string; conversationIds?: string[] }[]) => {
  const sessions = new Map(
    (concepts as { label: string; conversationIds?: string[]; sessionIds?: string[] }[]).map((c) => [
      c.label,
      new Set(c.conversationIds ?? c.sessionIds ?? [])
    ])
  )
  return (group: string[]) => new Set(group.flatMap((label) => [...(sessions.get(label) ?? [])])).size > 1
}

/**
 * Removes `excess` members from the proposal, so that it folds exactly what is needed. Members
 * of groups that do not join sessions go first, then the last-listed members: a fixed rule, so
 * the same proposal is always trimmed the same way. A group left with no members disappears.
 */
export const trimGroups = (groups: string[][], excess: number, bridges?: (group: string[]) => boolean): string[][] => {
  const order = groups
    .flatMap((g, gi) => g.slice(1).map((_, mi) => ({ gi, mi, keep: bridges?.(g) ? 1 : 0 })))
    .sort((a, b) => a.keep - b.keep || b.gi - a.gi || b.mi - a.mi)
  const drop = new Set(order.slice(0, excess).map(({ gi, mi }) => `${gi}:${mi}`))
  return groups
    .map(([into, ...folded], gi) => [into, ...folded.filter((_, mi) => !drop.has(`${gi}:${mi}`))])
    .filter((g) => g.length > 1)
}

type Folding = { payload: ConceptGraphPayload; report: AssemblyReport }

/* Re-assembles the payload with the given folds applied, the same trick `prior` plays in
   refineTopicGraph: one code path folds concepts the same way it merges chunks of a transcript
   or sessions of a series. `aliases` is left empty: alias resolution has already run for this
   refinement. Every fold the payload already holds is re-applied from its records. */
const applyFolds = (
  { payload, report }: Folding,
  groups: string[][],
  safety: StatementCheckInput,
  forced: boolean
): Folding => {
  const folded = assembleGraph([payloadToExtraction(payload)], safety, { foldedGroups: groups, forced })
  return {
    payload: { ...folded.payload, ...(payload.sessions && { sessions: payload.sessions }) },
    report: addReports(report, folded.report)
  }
}

/**
 * Folds the payload until it holds at most CONCEPT_CAP concepts.
 *
 * Up to MAX_FOLD_ROUNDS model rounds, each offered the whole map and told how many concepts it
 * must remove; a round that proposes nothing usable just moves on to the next. A model error
 * skips straight to the fallback rather than spending the remaining rounds on a model that is
 * down. Whatever is still over the cap after that is folded by deterministicPlan, which always
 * reaches it, and those folds are marked `forced` on their records.
 *
 * Nothing here writes text: every label and gloss after a fold is one that existed before it,
 * already screened, so the Chatham House screens do not need to run again.
 *
 * @throws Only when the graph is still over the cap after the fallback, which is a bug in the
 *   fallback rather than anything about the data.
 */
export const foldToCap = async (
  llm,
  payload: ConceptGraphPayload,
  report: AssemblyReport,
  safety: StatementCheckInput,
  topicId?: string,
  /* conversation id -> short label, so the model can be told which event each concept is from. */
  sessionLabels?: Map<string, string>
): Promise<Folding> => {
  let current: Folding = { payload, report }
  let modelDown = false

  const offer = (concepts: (GraphConcept & { degree: number })[], heldBy: Map<string, number>) =>
    concepts.map((c) => ({
      label: c.label,
      gloss: c.gloss,
      degree: c.degree,
      sessions: c.conversationIds?.length ?? 0,
      held: heldBy.get(c.id) ?? 0,
      sessionIds: c.conversationIds ?? [],
      sessionLabels: (c.conversationIds ?? []).map((id) => sessionLabels?.get(id)).filter((l): l is string => !!l)
    }))

  const bump = (counters: Partial<Record<CounterKey, number>>) => {
    const next = { ...current.report }
    for (const [key, n] of Object.entries(counters)) next[key] = (next[key] ?? 0) + (n ?? 0)
    current = { ...current, report: next }
  }

  /* One stage's ask: the model is told the exact number to remove. A proposal that removes more
     than OVERSHOOT_TOLERANCE too many is rejected and asked for once more; whatever still
     overshoots after that, or by a little, is trimmed back to exactly the number needed, so a
     stage never lands below its target. A shortfall is simply left for the next stage. */
  const ask = async (
    mode: FoldMode,
    concepts: (GraphConcept & { degree: number })[],
    mustRemove: number
  ): Promise<string[][]> => {
    const offered = offer(concepts, foldedCounts(current.payload))
    let feedback: string | undefined
    let groups: string[][] = []
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await proposeConsolidations(llm, offered, { cap: CONCEPT_CAP, mustRemove, mode, feedback }, topicId)
      if (result.error) {
        modelDown = true
        return []
      }
      groups = result.groups
      const removed = groups.reduce((n, g) => n + g.length - 1, 0)
      if (removed - mustRemove <= OVERSHOOT_TOLERANCE) break
      if (attempt === 1) {
        bump({ overshootRejections: 1 })
        logger.info(
          `conceptGraph: topic ${topicId} ${mode} fold proposal removes ${removed}, ${mustRemove} needed: asking again`
        )
        feedback = `Your last answer folded away ${removed} concepts. Fold away ${
          mode === 'bridge' ? 'at most' : 'exactly'
        } ${mustRemove}, no more.`
      }
    }
    const removed = groups.reduce((n, g) => n + g.length - 1, 0)
    if (removed > mustRemove) {
      bump({ overshootTrims: 1 })
      groups = trimGroups(groups, removed - mustRemove, mode === 'bridge' ? undefined : bridgingOf(concepts))
    }
    return groups
  }

  const apply = (groups: string[][], counter: CounterKey) => {
    const before = current.payload.concepts.length
    const dominated = logBalance(current.payload, groups, topicId)
    current = applyFolds(current, groups, safety, false)
    current.report = { ...current.report, dominatedGroups: current.report.dominatedGroups + dominated }
    bump({ [counter]: before - current.payload.concepts.length })
    return before - current.payload.concepts.length
  }

  const sessionIds = [...new Set(current.payload.concepts.flatMap((c) => c.conversationIds ?? []))]

  /* Stage 1: each session on its own, down to its share of the cap plus room for the bridging
     round. Only a session's own single-session concepts are offered, so this stage cannot group
     across sessions, and it never goes below the cap. */
  if (sessionIds.length > 1 && current.payload.concepts.length > CONCEPT_CAP) {
    const counts = new Map(
      sessionIds.map((id) => [id, current.payload.concepts.filter((c) => c.conversationIds?.includes(id)).length])
    )
    const total = [...counts.values()].reduce((a, b) => a + b, 0)
    const target = Math.ceil(CONCEPT_CAP * SESSION_STAGE_HEADROOM)
    for (const id of sessionIds) {
      if (modelDown) break
      const budget = Math.max(MIN_SESSION_BUDGET, Math.ceil((target * (counts.get(id) ?? 0)) / total))
      const inSession = current.payload.concepts.filter((c) => c.conversationIds?.includes(id)).length
      const solo = rankConcepts(current.payload).filter(
        (c) => c.conversationIds?.length === 1 && c.conversationIds[0] === id
      )
      const need = Math.min(inSession - budget, solo.length - 1, current.payload.concepts.length - CONCEPT_CAP)
      if (need <= 0) continue
      const groups = await ask('session', solo, need)
      if (groups.length > 0) {
        const folded = apply(groups, 'sessionStageFolds')
        logger.info(
          `conceptGraph: topic ${topicId} session stage folded ${folded} concept(s) within one session ` +
            `(budget ${budget}), now ${current.payload.concepts.length}/${CONCEPT_CAP}`
        )
      }
    }
  }

  /* Stage 2: bridging rounds over the combined survivors, cross-session groups only. */
  for (
    let round = 1;
    sessionIds.length > 1 && !modelDown && current.payload.concepts.length > CONCEPT_CAP && round <= BRIDGE_ROUNDS;
    round += 1
  ) {
    const groups = await ask('bridge', rankConcepts(current.payload), current.payload.concepts.length - CONCEPT_CAP)
    if (groups.length === 0) break
    const folded = apply(groups, 'bridgeStageFolds')
    bump({ bridgeGroups: groups.length })
    logger.info(
      `conceptGraph: topic ${topicId} bridge round ${round} folded ${folded} concept(s) in ${groups.length} ` +
        `cross-session group(s), now ${current.payload.concepts.length}/${CONCEPT_CAP}`
    )
  }

  /* Stage 3: whatever is still over, any grouping, a bounded number of rounds. */
  for (let round = 1; !modelDown && current.payload.concepts.length > CONCEPT_CAP && round <= MAX_FOLD_ROUNDS; round += 1) {
    const groups = await ask('tighten', rankConcepts(current.payload), current.payload.concepts.length - CONCEPT_CAP)
    if (groups.length === 0) continue
    const folded = apply(groups, 'tightenFolds')
    logger.info(
      `conceptGraph: topic ${topicId} fold round ${round} folded ${folded} concept(s), now ` +
        `${current.payload.concepts.length}/${CONCEPT_CAP}`
    )
  }

  if (current.payload.concepts.length > CONCEPT_CAP) {
    const before = current.payload.concepts.length
    const plan = deterministicPlan(current.payload, before - CONCEPT_CAP)
    const dominated = logBalance(current.payload, plan, topicId)
    current = applyFolds(current, plan, safety, true)
    current.report = { ...current.report, dominatedGroups: current.report.dominatedGroups + dominated }
    logger.info(
      `conceptGraph: topic ${topicId} folded ${before - current.payload.concepts.length} concept(s) by the ` +
        `fallback rule, now ${current.payload.concepts.length}/${CONCEPT_CAP}`
    )
  }

  if (current.payload.concepts.length > CONCEPT_CAP) {
    throw new Error(
      `conceptGraph: topic ${topicId} still has ${current.payload.concepts.length} concepts after folding ` +
        `(cap ${CONCEPT_CAP}) — the fallback fold should always reach the cap`
    )
  }
  const oversized = [...foldedCounts(current.payload)].filter(([, n]) => n > SOFT_MEMBER_CAP)
  current.report = { ...current.report, oversizedSurvivors: oversized.length }
  if (oversized.length > 0) {
    logger.info(
      `conceptGraph: topic ${topicId} has ${oversized.length} survivor(s) holding more than ${SOFT_MEMBER_CAP} ` +
        `folded concepts (largest ${Math.max(...oversized.map(([, n]) => n))})`
    )
  }
  /* Cumulative across this refinement's assembly passes, not only the folds: the counts the
     rollout checks to see what folding cost. */
  const { collapsedContributions, duplicateContributions, collapsedStatements, droppedFoldedConcepts } = current.report
  logger.info(
    `conceptGraph: topic ${topicId} after folding: ${collapsedContributions} collapsed and ` +
      `${duplicateContributions} duplicate contribution(s) dropped, taking ${collapsedStatements} statement(s), ` +
      `and ${droppedFoldedConcepts} fold record(s) dropped`
  )
  return current
}

export default { proposeConsolidations, foldToCap, deterministicPlan, rankConcepts, sessionBalance, trimGroups }
