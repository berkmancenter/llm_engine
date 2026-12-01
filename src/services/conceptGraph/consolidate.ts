import { z } from 'zod'
import { traceable } from 'langsmith/traceable'
import logger from '../../config/logger.js'
import { getChatPromptResponse } from '../../agents/helpers/llmChain.js'
import { ConceptGraphPayload, GraphConcept } from '../../types/index.types.js'
import { addReports, assembleGraph, AssemblyReport } from './assemble.js'
import { StatementCheckInput } from './quoteSafety.js'
import { overlap, tokens } from './tokens.js'
import { repairFolds, FoldStep } from './repair.js'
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
You are trimming an overgrown concept map, built across a series of discussion sessions, back
down to a size a reader can actually take in. There may be any number of sessions, and they can
differ a great deal in topic, format and register: one may be a formal panel, another a loose
conversation, another a workshop on something else entirely.

You are given concepts from the map, each with its own short gloss, how many relationships
connect it to the rest of the map, and which sessions it came up in, and told exactly how many
concepts to fold away.

Group concepts that belong together at a coarser grain. In each group, name the survivor (the
most central member, the one a reader would look under to find the others) and list the
concepts to fold into it. Prefer folding a narrower case, a specific instance, or a restatement
into the broader idea it belongs to.

Group by meaning, never by wording. The same idea is often put in very different words from one
session to the next, so look past vocabulary, register and shared keywords to what each concept
actually claims. Conversely, two concepts that share words or a topic are not the same theme: if
sessions treat one subject from opposed or clearly different stances or angles, keep each
framing as its own concept so a reader can still find every session's view. Fold concepts from
different sessions together only when they make the same point.

A folded concept is not lost: its label, its description and the sessions it came up in are
kept under the survivor, which keeps its own label and meaning unchanged.
`.trim()

const PROMPT_MODES = {
  /* Within one session: the model only ever sees that session's own concepts. */
  session: `
All of these concepts came up in one session. Fold this session's concepts down to a tighter
list of its own themes: fold restatements and narrow cases into the broader idea of the same
session. Keep every distinct theme of the session represented by a survivor of its own, and do
not let a broad concept swallow a different theme. A session with distinctive material should
keep it: fold only what truly restates something else. Never look for connections to other
sessions; they are handled later.
`.trim(),
  /* Across events: the model sees the combined survivors and must bring the events together. */
  bridge: `
The concepts come from several sessions. Your job is to find themes that came up in more than
one: groups in which the concepts come from at least two different sessions (any combination of
sessions: two of five, or three together) because they are the same theme, or a case of it,
discussed in each. Every group you propose must span at least two sessions; groups made of one
session's concepts alone are discarded. Prefer a survivor that already appears in several
sessions, and never fold away a concept that appears in several sessions into one that appears
in only one. The number asked for is a ceiling, not a target: fewer genuine cross-session
matches than that is the normal case, so propose only the genuine ones. Never join ideas that do
not belong together just to mix sessions, and never pile many ideas under one survivor: a group
of cross-session pairs is better than one broad catch-all.
`.trim(),
  /* One event on its own (an event graph): there is nothing to bridge, only that event's themes to tighten. */
  event: `
All of these concepts came up in the same session. Fold them down to a tighter list of that
session's own themes: fold restatements, narrow cases and specific instances into the broader
idea of the same session that holds them. Keep every distinct theme represented by a survivor of
its own, and do not let a broad concept swallow a different theme. Fold only what truly
restates something else, and never two concepts that take opposed positions.
`.trim(),
  tighten: `
Any concepts may be grouped, including two of the least-connected ones together. Where a group
can span more than one session, prefer that, but never join ideas that do not belong together
just to mix sessions.
`.trim(),
  /* A refinement: the map is established and new sessions were just added to it. */
  newcomer: `
The map is established and one or more new sessions have just been added to it. Only concepts
marked "may be folded away" (those the new sessions brought) can be folded. Fold a new concept
into a concept it restates, or is a narrow case of, whether that is another new concept or an
established one; the established concepts keep their labels and are only ever survivors. A new
concept that is a theme of its own, which the established map does not already hold, stays as
a survivor: do not fold it just to save space.
`.trim(),
  /* A refinement that needs room: new themes earn slots, taken from the least central established concepts. */
  displace: `
The map is established, and new sessions have brought themes that need room on it. Only
concepts marked "may be folded away" (the least central established ones) can be folded. Fold
each into the closest other established concept that can hold it as a narrower case or a
restatement. If a concept has no genuinely related home, still pick its nearest one; never
group the foldable concepts together unless they are really one theme.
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
  /* Set (true or false) on every concept of a restricted ask: only those marked true may be folded away. */
  foldable?: boolean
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
    `${c.held ? `; already holds ${c.held} folded` : ''}${c.foldable ? '; may be folded away' : ''})`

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
  /* A restricted ask (a refinement) names the only concepts that may be folded away. */
  const restricted = concepts.some((c) => c.foldable !== undefined)
  const foldable = new Set(concepts.filter((c) => c.foldable).map((c) => c.label))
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
      if (
        !member ||
        member === into ||
        members.has(member) ||
        survivors.has(member) ||
        (restricted && !foldable.has(member))
      ) {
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

/* The most established survivors one refinement may displace, as a share of the cap. */
const DISPLACEMENT_SHARE = 0.25
const maxDisplacement = () => Math.ceil(CONCEPT_CAP * DISPLACEMENT_SHARE)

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
export const deterministicPlan = (payload: ConceptGraphPayload, count: number, settled?: Set<string>): string[][] => {
  if (count <= 0) return []
  const ranked = rankConcepts(payload)
  let members = ranked.slice(0, count)
  if (settled?.size) {
    /* On a refinement, the new event's concepts fold only beyond the slots they earn (the free ones plus
       a bounded displacement, as in foldToCap), then the least central established ones. */
    const fresh = ranked.filter((c) => !settled.has(c.id))
    const established = ranked.filter((c) => settled.has(c.id))
    const earned = Math.min(fresh.length, Math.max(0, CONCEPT_CAP - established.length) + maxDisplacement())
    const chosen = [...fresh.slice(0, Math.min(count, fresh.length - earned)), ...established]
    members = [...chosen, ...ranked.filter((c) => !chosen.includes(c))].slice(0, count)
  }
  const memberIds = new Set(members.map((c) => c.id))
  const targets = ranked.filter((c) => !memberIds.has(c.id))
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
  | 'displacedConcepts'
  | 'dominatedGroups'

/* A proposal removing more than this many past what is needed is rejected and asked for again. */
const OVERSHOOT_TOLERANCE = 2
/* Stage 1 leaves this much more than the cap in total, so the bridging round has groups to make:
   15% for two sessions, 5% more per further session (more events, more themes shared by some of
   them), at most 50%. */
export const stageHeadroom = (sessions: number) => Math.min(1.5, 1.15 + 0.05 * Math.max(0, sessions - 2))
/* The fewest concepts a session keeps through stage 1, unless the cap leaves less room than that per session: with 15
   events, 3 each would be 45 slots against at most 36 (1.5 x the cap of 24), so the floor degrades to
   floor(slots / events), here 2. The budgets never sum to more than the slots, whatever the number of events. A series
   is not expected to exceed ~15 events, and nothing here is built for more (no paging, no further staging). */
const MIN_SESSION_BUDGET = 3
const BRIDGE_ROUNDS = 2
/* The fewest survivors a newly added event is offered when it brings that many new concepts. */
const NEW_EVENT_FLOOR = 3

/**
 * How many survivors each session's own (single-session) concepts get through stage 1.
 *
 * The rule: `slots` is what is left of the cap, plus a little headroom for bridging, once the
 * concepts several sessions share are counted. Each session is first guaranteed `floor`, then
 * the slots left are shared in proportion to how much material it has beyond that, and a session
 * that needs less than its share keeps everything it has and hands its surplus to the others
 * (so a session with little unique material is never squeezed to a fixed share, and a big one
 * cannot take more than it has). A session never gets more than it brought, so the budgets sum
 * to at most `slots`, however many sessions there are. Rounding goes to the larger remainders,
 * then the lower id, so the same input always gives the same budgets.
 *
 * @param unique Single-session concepts per session id.
 */
export const sessionBudgets = (unique: Map<string, number>, slots: number, floor: number): Map<string, number> => {
  const budgets = new Map<string, number>()
  const need = (id: string) => unique.get(id) ?? 0
  let pool = Math.max(0, slots)
  let active = [...unique.keys()].sort()
  for (const id of active.filter((i) => need(i) <= 0)) budgets.set(id, 0)
  active = active.filter((id) => need(id) > 0)
  const split = (ids: string[]) => {
    const f = Math.min(floor, Math.floor(pool / ids.length))
    const spare = pool - f * ids.length
    const demand = ids.reduce((n, id) => n + Math.max(0, need(id) - f), 0)
    return { f, spare, demand, share: (id: string) => (demand > 0 ? (spare * Math.max(0, need(id) - f)) / demand : 0) }
  }
  while (active.length > 0) {
    const { f, share } = split(active)
    const fitting = active.filter((id) => f + share(id) >= need(id))
    if (fitting.length === 0) break
    for (const id of fitting) {
      budgets.set(id, need(id))
      pool -= need(id)
    }
    active = active.filter((id) => !fitting.includes(id))
  }
  if (active.length > 0) {
    const { f, spare, share } = split(active)
    const whole = active.map((id) => ({ id, base: Math.floor(share(id)), rest: share(id) - Math.floor(share(id)) }))
    let leftover = spare - whole.reduce((n, w) => n + w.base, 0)
    const byRest = [...whole].sort((a, b) => b.rest - a.rest || a.id.localeCompare(b.id))
    for (const w of byRest) {
      const extra = leftover > 0 && w.rest > 0 ? 1 : 0
      leftover -= extra
      budgets.set(w.id, Math.min(need(w.id), f + w.base + extra))
    }
  }
  return budgets
}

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

/* What the dev control hook is given: the graph as the fold left it and as the repair left it (the same fold). */
export interface RepairControlEvent {
  scope: 'series' | 'event'
  topicId?: string
  before: ConceptGraphPayload
  after: ConceptGraphPayload
  report: AssemblyReport
}

let repairControlHook: ((event: RepairControlEvent) => void) | undefined

/*
 * Dev tooling only (scripts/conceptGraphFrozen.ts --control-dir): lets a run keep the pre-repair graph beside the
 * repaired one, so repair can be judged against the very same fold. Nothing in production sets it.
 */
export const setRepairControlHook = (hook?: (event: RepairControlEvent) => void) => {
  repairControlHook = hook
}

/**
 * Folds the payload until it holds at most CONCEPT_CAP concepts, whatever the number of events.
 *
 * Two shapes of run. A build or reset (no `settled`) works in stages: (1) each session's own
 * single-session concepts are folded down to its budget (sessionBudgets: proportional to its
 * unique material, never squeezing a session that has little, with a floor), (2) bridging rounds
 * look for themes shared by any two or more sessions (any subset, groups may span several), never
 * folding a multi-session concept into a single-session survivor, (3) any grouping, (4) the
 * deterministic fallback.
 *
 * A refinement (`settled` = ids of the concepts the previous version showed) must not churn what
 * readers already know, so: established concepts are never folded away by the bridge or
 * new-concept steps; (1) the new concepts bridge into established survivors where they restate
 * one, (2) the rest fold among themselves down to the survivors they earn, which is at least the
 * free slots and otherwise their proportional share of the cap (floor NEW_EVENT_FLOOR), at most
 * the free slots plus maxDisplacement(), (3) those survivors that exceed the free slots displace
 * the least central established concepts (rankConcepts order, drawn from a pool of twice the number
 * needed), which fold into the established concept that fits them best (a displaced concept's own
 * folded members move with it). Anything still over is folded by the tighten rounds and the
 * fallback, restricted the same way.
 *
 * Up to MAX_FOLD_ROUNDS tighten rounds, each told how many concepts it must remove; a model error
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
  sessionLabels?: Map<string, string>,
  /* Ids of the concepts the previous version of this graph showed; set only on a refinement. */
  settled?: Set<string>,
  /* 'event' for one event's own graph: a single session, so the per-session and bridging stages have nothing to do and
     the grouping rounds use the single-session prompt. 'series' (the default) is every other graph. */
  scope: 'series' | 'event' = 'series'
): Promise<Folding> => {
  let current: Folding = { payload, report }
  let modelDown = false
  /* Everything the repair pass needs to re-assemble from the pre-fold graph: each application of fold groups, in
     order, and the counters this function adds to the report outside assembly. */
  const steps: FoldStep[] = []
  const extras: Partial<Record<keyof AssemblyReport, number>> = {}

  const offer = (concepts: (GraphConcept & { degree: number })[], heldBy: Map<string, number>, foldable?: Set<string>) =>
    concepts.map((c) => ({
      label: c.label,
      gloss: c.gloss,
      degree: c.degree,
      sessions: c.conversationIds?.length ?? 0,
      held: heldBy.get(c.id) ?? 0,
      sessionIds: c.conversationIds ?? [],
      sessionLabels: (c.conversationIds ?? []).map((id) => sessionLabels?.get(id)).filter((l): l is string => !!l),
      ...(foldable && { foldable: foldable.has(c.id) })
    }))

  const bump = (counters: Partial<Record<CounterKey, number>>) => {
    const next = { ...current.report }
    for (const [key, n] of Object.entries(counters)) {
      next[key] = (next[key] ?? 0) + (n ?? 0)
      extras[key] = (extras[key] ?? 0) + (n ?? 0)
    }
    current = { ...current, report: next }
  }

  /* One stage's ask: the model is told the exact number to remove. A proposal that removes more
     than OVERSHOOT_TOLERANCE too many is rejected and asked for once more; whatever still
     overshoots after that, or by a little, is trimmed back to exactly the number needed, so a
     stage never lands below its target. A shortfall is simply left for the next stage. With
     `foldable`, only those concepts (by id) may be folded away. */
  const ask = async (
    mode: FoldMode,
    concepts: (GraphConcept & { degree: number })[],
    mustRemove: number,
    foldable?: Set<string>
  ): Promise<string[][]> => {
    const offered = offer(concepts, foldedCounts(current.payload), foldable)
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
    steps.push({ groups, forced: false })
    bump({ dominatedGroups: dominated })
    bump({ [counter]: before - current.payload.concepts.length })
    return before - current.payload.concepts.length
  }

  const size = () => current.payload.concepts.length
  const over = () => size() - CONCEPT_CAP
  const sessionIds = [...new Set(current.payload.concepts.flatMap((c) => c.conversationIds ?? []))]
  /* A refinement only when something established is still on the map and something new joined it. */
  const established = new Set(current.payload.concepts.filter((c) => settled?.has(c.id)).map((c) => c.id))
  const refinement = established.size > 0 && established.size < size()
  const isFresh = (c: GraphConcept) => !established.has(c.id)
  const ranked = () => rankConcepts(current.payload)

  if (refinement && over() > 0) {
    /* (1) New concepts that restate an established theme, or one another across the new sessions, bridge. */
    const fresh = () =>
      new Set(
        ranked()
          .filter(isFresh)
          .map((c) => c.id)
      )
    if (!modelDown && fresh().size > 0) {
      const groups = await ask('bridge', ranked(), Math.min(over(), fresh().size), fresh())
      if (groups.length > 0) {
        const folded = apply(groups, 'bridgeStageFolds')
        bump({ bridgeGroups: groups.length })
        logger.info(
          `conceptGraph: topic ${topicId} refinement bridged ${folded} new concept(s) into ${groups.length} group(s), ` +
            `now ${size()}/${CONCEPT_CAP}`
        )
      }
    }
    /* (2) The new concepts that remain fold among themselves down to what they earn. */
    const freshCount = fresh().size
    const free = Math.max(0, CONCEPT_CAP - established.size)
    if (!modelDown && over() > 0 && freshCount > 0) {
      const share = Math.ceil((CONCEPT_CAP * freshCount) / (freshCount + established.size))
      const earned = Math.min(
        freshCount,
        Math.max(free, Math.min(Math.max(NEW_EVENT_FLOOR, share), free + maxDisplacement()))
      )
      const need = Math.min(freshCount - earned, over())
      if (need > 0) {
        const groups = await ask('newcomer', ranked(), need, fresh())
        if (groups.length > 0) {
          const folded = apply(groups, 'tightenFolds')
          logger.info(
            `conceptGraph: topic ${topicId} refinement folded ${folded} new concept(s) among themselves, now ${size()}/${CONCEPT_CAP}`
          )
        }
      }
    }
    /* (3) New survivors beyond the free slots displace the least central established concepts. */
    if (!modelDown && over() > 0) {
      const need = Math.min(over(), maxDisplacement())
      const kept = ranked().filter((c) => established.has(c.id))
      const pool = new Set(kept.slice(0, Math.min(kept.length - 1, 2 * need)).map((c) => c.id))
      const groups = await ask('displace', kept, need, pool)
      if (groups.length > 0) {
        const folded = apply(groups, 'tightenFolds')
        bump({ displacedConcepts: folded })
        logger.info(
          `conceptGraph: topic ${topicId} refinement displaced ${folded} established concept(s) to make room, ` +
            `now ${size()}/${CONCEPT_CAP}`
        )
      }
    }
  } else if (sessionIds.length > 1 && over() > 0) {
    /* Stage 1: each session on its own, down to its budget. Only a session's own single-session
       concepts are offered, so this stage cannot group across sessions, and it never goes below
       the cap. Concepts several sessions share are no session's to fold here: they use slots first. */
    const soloOf = (id: string) => ranked().filter((c) => c.conversationIds?.length === 1 && c.conversationIds[0] === id)
    const unique = new Map(sessionIds.map((id) => [id, soloOf(id).length]))
    const soloTotal = [...unique.values()].reduce((a, b) => a + b, 0)
    const slots = Math.ceil(CONCEPT_CAP * stageHeadroom(sessionIds.length)) - (size() - soloTotal)
    const floor = Math.min(MIN_SESSION_BUDGET, Math.floor(Math.max(0, slots) / sessionIds.length))
    const budgets = sessionBudgets(unique, slots, floor)
    for (const id of sessionIds) {
      if (modelDown) break
      const solo = soloOf(id)
      const budget = budgets.get(id) ?? solo.length
      const need = Math.min(solo.length - budget, solo.length - 1, over())
      if (need <= 0) continue
      const groups = await ask('session', solo, need)
      if (groups.length > 0) {
        const folded = apply(groups, 'sessionStageFolds')
        logger.info(
          `conceptGraph: topic ${topicId} session stage folded ${folded} concept(s) within one session ` +
            `(budget ${budget}), now ${size()}/${CONCEPT_CAP}`
        )
      }
    }
  }

  /* Stage 2: bridging rounds over the combined survivors, cross-session groups only. (A refinement
     has already bridged its new concepts above.) */
  for (
    let round = 1;
    !refinement && sessionIds.length > 1 && !modelDown && over() > 0 && round <= BRIDGE_ROUNDS;
    round += 1
  ) {
    const groups = await ask('bridge', ranked(), over())
    if (groups.length === 0) break
    const folded = apply(groups, 'bridgeStageFolds')
    bump({ bridgeGroups: groups.length })
    logger.info(
      `conceptGraph: topic ${topicId} bridge round ${round} folded ${folded} concept(s) in ${groups.length} ` +
        `cross-session group(s), now ${size()}/${CONCEPT_CAP}`
    )
  }

  /* Stage 3: whatever is still over, any grouping, a bounded number of rounds. On a refinement only
     the new concepts and the least central established ones may fold. */
  for (let round = 1; !modelDown && over() > 0 && round <= MAX_FOLD_ROUNDS; round += 1) {
    let foldable: Set<string> | undefined
    if (refinement) {
      const leastCentral = ranked()
        .filter((c) => established.has(c.id))
        .slice(0, 2 * over())
      foldable = new Set([...ranked().filter(isFresh), ...leastCentral].map((c) => c.id))
    }
    const groups = await ask(scope === 'event' && !refinement ? 'event' : 'tighten', ranked(), over(), foldable)
    if (groups.length === 0) continue
    const folded = apply(groups, 'tightenFolds')
    logger.info(
      `conceptGraph: topic ${topicId} fold round ${round} folded ${folded} concept(s), now ${size()}/${CONCEPT_CAP}`
    )
  }

  if (over() > 0) {
    const before = size()
    const plan = deterministicPlan(current.payload, before - CONCEPT_CAP, refinement ? established : undefined)
    const dominated = logBalance(current.payload, plan, topicId)
    current = applyFolds(current, plan, safety, true)
    steps.push({ groups: plan, forced: true })
    bump({ dominatedGroups: dominated })
    logger.info(
      `conceptGraph: topic ${topicId} folded ${
        before - size()
      } concept(s) by the fallback rule, now ${size()}/${CONCEPT_CAP}`
    )
  }

  if (over() > 0) {
    throw new Error(
      `conceptGraph: topic ${topicId} still has ${size()} concepts after folding ` +
        `(cap ${CONCEPT_CAP}) — the fallback fold should always reach the cap`
    )
  }
  /* Repair: survivors that gathered members that do not belong give them up (see repair.ts). Skipped when the model
     is down, and fails open on any error, so the fold above stands either way. */
  if (!modelDown && current.payload.foldedConcepts?.length) {
    const before = current
    current = await repairFolds({ llm, base: { payload, report }, steps, current, extras, safety, scope, topicId })
    try {
      repairControlHook?.({ scope, topicId, before: before.payload, after: current.payload, report: current.report })
    } catch (error) {
      logger.warn(`conceptGraph: repair control hook failed: ${error instanceof Error ? error.message : error}`)
    }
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

export default {
  proposeConsolidations,
  foldToCap,
  deterministicPlan,
  rankConcepts,
  sessionBalance,
  trimGroups,
  sessionBudgets,
  stageHeadroom
}
