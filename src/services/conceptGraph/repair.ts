import { z } from 'zod'
import { traceable } from 'langsmith/traceable'
import logger from '../../config/logger.js'
import { getChatPromptResponse } from '../../agents/helpers/llmChain.js'
import { ConceptGraphPayload } from '../../types/index.types.js'
import { addReports, assembleGraph, AssemblyReport, emptyAssemblyReport } from './assemble.js'
import { StatementCheckInput } from './quoteSafety.js'
import { overlap, tokens } from './tokens.js'
import { payloadToExtraction, SOFT_MEMBER_CAP } from './topicGraph.js'

/*
 * The repair pass that follows a fold which has landed on the cap.
 *
 * A fold that has to remove many concepts at once tends to dump the leftovers into the most
 * central survivor, so some survivors end up holding members that have nothing to do with them.
 * This pass asks the model, survivor by survivor, which of its members do not belong, and for
 * each of those which other EXISTING survivor (from a short candidate list, or "stay") it fits
 * better. It is a repair, not a refold:
 *
 *  - the set of survivors never changes, so the cap holds exactly as the fold left it;
 *  - nothing is written: the model only copies labels, and every gloss is one that already exists;
 *  - a move is applied by re-assembling the PRE-fold payload with the fold steps adjusted (the
 *    same assembleGraph path the folds use), never by editing a payload, so gloss, sessions and
 *    contributions are unioned onto the new survivor exactly as for any fold, collapsed
 *    contributions are counted, and the integrity checks stay right;
 *  - the opposed-positions veto is in the prompt, the multi-session rule (a multi-session concept
 *    never goes into a single-session survivor) and the soft member cap are enforced here;
 *  - a move needs both a model confirmation that the CURRENT home is a poor fit and that the new one is clearly
 *    better, and a destination that shares a word or a contribution neighbour with the member (no hub moves);
 *  - it is bounded (REPAIR_MAX_ROUNDS rounds, REPAIR_MAX_MOVES moves) and deterministic in
 *    everything but the model's answers;
 *  - it fails open: any model error ends the repair and the fold stands as it was.
 *
 * Moves are model decisions, so nothing is marked `forced`. Members a previous version of the graph
 * had already folded (sticky folds) are not reconsidered: a placement, once made, stays.
 */

/* Survivors holding more than this many members are always checked; smaller ones only when a member looks loose. */
export const REPAIR_MEMBER_THRESHOLD = 4
export const REPAIR_MAX_ROUNDS = 2
/* Most members moved in one graph: a series, and one event on its own. */
export const REPAIR_MAX_MOVES = { series: 8, event: 8 } as const
/* How many alternative survivors the model is shown for one misfit. */
export const REPAIR_CANDIDATES = 5

/* One application of fold groups to the graph: the groups, and whether the fallback made them. */
export interface FoldStep {
  groups: string[][]
  forced: boolean
}

type Folding = { payload: ConceptGraphPayload; report: AssemblyReport }

const COHESION_SCHEMA = z.object({
  verdicts: z
    .array(
      z.object({
        concept: z.string().describe('A grouped concept, copied exactly from the list.'),
        belongs: z.boolean().describe('Whether a reader would expect to find it under the theme.')
      })
    )
    .describe('One verdict for each grouped concept.')
})

const PLACEMENT_SCHEMA = z.object({
  placements: z
    .array(
      z.object({
        concept: z.string().describe('A concept from the list, copied exactly.'),
        theme: z.string().describe('The theme it belongs under, copied exactly from its numbered list, or "stay".')
      })
    )
    .describe('One entry for each concept.')
})

const CONFIRM_SCHEMA = z.object({
  verdicts: z
    .array(
      z.object({
        concept: z.string().describe('A concept from the list, copied exactly.'),
        currentPoor: z.boolean().describe('Whether the concept is a poor fit under its current theme.'),
        better: z.boolean().describe('Whether the proposed theme is clearly a better home than the current one.')
      })
    )
    .describe('One verdict for each concept.')
})

const CONFIRM_PROMPT = `
You are checking proposed changes to a grouping on a concept map. Each concept below sits under a
current theme, and a change was proposed that would put it under another theme instead.

For each concept, give two answers. First, whether the concept is a poor fit under its current
theme: a reader looking under the current theme would be surprised to find it there. A concept that
is defensible where it is, even if another theme is slightly closer, is not a poor fit. Second,
whether the proposed theme is clearly a better home than the current one: a reader would expect to
find the concept there, and more naturally than under the current theme. A change between two poor
homes is not an improvement; when it is a close call, or the two are about as good, answer false.
Never approve a theme that takes an opposed position to the concept.

Copy each concept exactly as listed and give every concept one verdict.
`.trim()

const COHESION_PROMPT = `
You are checking a grouping on a concept map that was built across discussion sessions. Under each
theme sit concepts that were grouped into it to keep the map small. You are given one theme, with
its own short description, and the concepts grouped under it, each with a short description.

For each grouped concept, decide whether a reader looking under this theme would reasonably expect
to find it there: as a narrower case, an instance, a restatement, or a clearly related aspect of the
same idea. A concept that only shares a broad subject area or a word with the theme, or that was
put there for want of anywhere better, does not belong. Judge by meaning, not by wording.

The theme's name may be short, so judge against what it evidently stands for, given its description and
the other concepts grouped under it. Flag only clear misfits: when it is a close call, the concept belongs. Give every grouped concept
exactly one verdict and copy each label exactly as it is listed.
`.trim()

const PLACEMENT_PROMPT = `
You are repairing a grouping on a concept map. Each concept below was judged not to belong under
the theme it was grouped into. For each, you are given a short numbered list of other themes that
exist on the map.

Choose the one theme under which a reader would expect to find the concept, as a narrower case, an
instance, a restatement or a clearly related aspect of the same idea, but only when it is clearly
better than where the concept is now. If none is a genuine fit, answer "stay": leaving a concept
where it is is always acceptable, and a poor new home is worse than none. Never choose a theme that
takes an opposed position to the concept, or one whose view the concept would seem to endorse when
it did not.

Copy the concept exactly as listed, and the theme exactly as it is listed in that concept's own
numbered list (not its number), or the single word "stay".
`.trim()

const labelKey = (label: string) => label.toLowerCase().trim()

const placementOf = (payload: ConceptGraphPayload): Map<string, string> => {
  const labelById = new Map(payload.concepts.map((c) => [c.id, c.label]))
  return new Map(
    (payload.foldedConcepts ?? [])
      .filter((f) => labelById.has(f.foldedInto))
      .map((f) => [f.label, labelById.get(f.foldedInto)!] as [string, string])
  )
}

/* Applies one step of fold groups. The first step of a replay may carry an edited extraction. */
const applyStep = (
  { payload, report }: Folding,
  step: FoldStep,
  safety: StatementCheckInput,
  extraction = payloadToExtraction(payload)
): Folding => {
  const folded = assembleGraph([extraction], safety, { foldedGroups: step.groups, forced: step.forced })
  return {
    payload: { ...folded.payload, ...(payload.sessions && { sessions: payload.sessions }) },
    report: addReports(report, folded.report)
  }
}

/* parent label -> labels folded directly or indirectly under it, from every source that can say so. */
const buildChildren = (base: Folding, steps: FoldStep[]) => {
  const children = new Map<string, Set<string>>()
  const add = (parent: string, child: string) => {
    if (parent === child) return
    children.set(parent, (children.get(parent) ?? new Set()).add(child))
  }
  for (const step of steps) for (const [into, ...members] of step.groups) members.forEach((m) => add(into, m))
  for (const c of base.payload.concepts) (c.foldedFrom ?? []).forEach((m) => add(c.label, m))
  const labelById = new Map(base.payload.concepts.map((c) => [c.id, c.label]))
  for (const f of base.payload.foldedConcepts ?? []) {
    const parent = labelById.get(f.foldedInto)
    if (parent) add(parent, f.label)
  }
  return children
}

const lineageOf = (children: Map<string, Set<string>>, roots: Iterable<string>): Set<string> => {
  const seen = new Set<string>(roots)
  const queue = [...seen]
  const out = new Set<string>()
  for (let x = queue.pop(); x !== undefined; x = queue.pop()) {
    for (const child of children.get(x) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      out.add(child)
      queue.push(child)
    }
  }
  return out
}

/*
 * Re-assembles the pre-fold payload with the same fold steps, except that every label in `moves`
 * (member -> new survivor) is folded into its new survivor instead. A moved label's own members stay
 * where they were (the tree is flat), so they are pinned to their current survivor explicitly.
 * Returns the resulting graph with the report of the assembly passes only.
 */
const replay = (
  base: Folding,
  steps: FoldStep[],
  children: Map<string, Set<string>>,
  placement: Map<string, string>,
  moves: Map<string, string>,
  safety: StatementCheckInput
): Folding => {
  const dest = new Map(moves)
  const moved = new Set(moves.keys())
  for (const label of lineageOf(children, moves.keys())) {
    if (moved.has(label)) continue
    moved.add(label)
    const home = placement.get(label)
    if (home) dest.set(label, home)
  }
  const adjusted: FoldStep[] = steps.map((step) => ({
    forced: step.forced,
    groups: step.groups
      .filter(([into]) => !moved.has(into))
      .map(([into, ...members]) => [into, ...members.filter((m) => !moved.has(m))])
      .filter((g) => g.length > 1)
  }))
  const byDest = new Map<string, string[]>()
  for (const label of moved) {
    const d = dest.get(label)
    if (d) byDest.set(d, [...(byDest.get(d) ?? []), label])
  }
  adjusted.push({ forced: false, groups: [...byDest].map(([into, members]) => [into, ...members]) })

  const extraction = payloadToExtraction(base.payload)
  extraction.concepts = extraction.concepts.map((c) => ({
    ...c,
    foldedFrom: moved.has(c.label) ? undefined : c.foldedFrom?.filter((l) => !moved.has(l))
  }))
  if (extraction.foldedConcepts) {
    extraction.foldedConcepts = extraction.foldedConcepts.map((r) =>
      moved.has(r.label) && dest.has(r.label) ? { ...r, foldedInto: dest.get(r.label)! } : r
    )
  }
  let folding: Folding = base
  adjusted.forEach((step, i) => {
    folding = applyStep(folding, step, safety, i === 0 ? extraction : undefined)
  })
  return folding
}

const askModel = async <S extends z.ZodTypeAny>(
  llm,
  system: string,
  human: string,
  vars: Record<string, string>,
  schema: S,
  topicId?: string
): Promise<z.infer<S>> =>
  (await traceable(async () => getChatPromptResponse(llm, system, human, vars, undefined, schema), {
    name: 'conceptGraphRepair',
    metadata: { topicId, costPhase: 'postEvent' as const }
  })()) as z.infer<S>

export interface RepairInput {
  llm
  /* The payload and report foldToCap was handed, before any fold of its own. */
  base: Folding
  /* Every application of fold groups foldToCap made, in order. */
  steps: FoldStep[]
  /* The folded graph, at the cap. */
  current: Folding
  /* Counters foldToCap added to the report outside assembly (stage counts, balance), carried over a replay. */
  extras: Partial<Record<keyof AssemblyReport, number>>
  safety: StatementCheckInput
  scope: 'series' | 'event'
  topicId?: string
}

const withCounters = (report: AssemblyReport, counters: Partial<AssemblyReport>): AssemblyReport => ({
  ...report,
  ...counters
})

/**
 * @returns The graph after the repair (the input graph itself when nothing moved), its report
 *   carrying repairChecked (survivors checked), repairMisfits (members the model said did not belong),
 *   repairMoved (members that changed survivor) and repairRounds.
 */
export const repairFolds = async (input: RepairInput): Promise<Folding> => {
  const { llm, base, steps, extras, safety, scope, topicId } = input
  let { current } = input
  const children = buildChildren(base, steps)
  const baseGloss = new Map(base.payload.concepts.map((c) => [c.label, c.gloss ?? '']))
  const carried = new Set([
    ...(base.payload.foldedConcepts ?? []).map((f) => f.label),
    ...base.payload.concepts.flatMap((c) => c.foldedFrom ?? [])
  ])
  const labelOfId = new Map(base.payload.concepts.map((c) => [c.id, c.label]))
  const neighbours = new Map<string, Set<string>>()
  for (const k of base.payload.contributions) {
    const labels = k.concepts.map((id) => labelOfId.get(id)).filter((l): l is string => !!l)
    for (const a of labels) {
      const set = neighbours.get(a) ?? new Set<string>()
      for (const b of labels) if (b !== a) set.add(b)
      neighbours.set(a, set)
    }
  }

  let placement = placementOf(current.payload)
  const moves = new Map<string, string>()
  const judged = new Set<string>()
  let unresolved = new Map<string, string[]>()
  let budget = REPAIR_MAX_MOVES[scope]
  let rounds = 0
  let checked = 0
  let misfitCount = 0

  const survivorsOf = (payload: ConceptGraphPayload, place: Map<string, string>) => {
    const members = new Map<string, string[]>(payload.concepts.map((c) => [c.label, []]))
    for (const [member, survivor] of place) members.get(survivor)?.push(member)
    return members
  }
  const recordOf = (label: string) => (current.payload.foldedConcepts ?? []).find((f) => f.label === label)

  const home = (label: string, place: Map<string, string>) => place.get(label) ?? label

  const ownText = (survivor: string) => `${survivor} ${baseGloss.get(survivor) ?? ''}`
  /* A member with nothing in common with its survivor: no shared word, and no concept it was ever connected to under it. */
  const isLoose = (member: string, survivor: string, place: Map<string, string>) => {
    const record = recordOf(member)
    const memberWords = tokens(`${member} ${record?.gloss ?? ''}`)
    if (overlap(memberWords, tokens(ownText(survivor))) > 0) return false
    return ![...(neighbours.get(member) ?? [])].some((n) => home(n, place) === survivor)
  }

  const candidatesFor = (
    member: string,
    from: string,
    members: Map<string, string[]>,
    counts: Map<string, number>,
    place: Map<string, string>
  ) => {
    const record = recordOf(member)
    const memberWords = tokens(`${member} ${record?.gloss ?? ''}`)
    const weight = 1 + lineageOf(children, [member]).size
    const multi = (record?.conversationIds?.length ?? 0) > 1
    const sessionsOf = new Map(current.payload.concepts.map((c) => [c.label, c.conversationIds?.length ?? 0]))
    const mine = [...(neighbours.get(member) ?? [])].map((n) => home(n, place))
    return (
      [...members.keys()]
        .filter((t) => {
          if (t === from) return false
          if (multi && (sessionsOf.get(t) ?? 0) <= 1) return false
          const n = counts.get(t) ?? 0
          return n + weight <= SOFT_MEMBER_CAP || (n > SOFT_MEMBER_CAP && n < (counts.get(from) ?? 0))
        })
        .map((t) => {
          const words = tokens([ownText(t), ...(members.get(t) ?? [])].join(' '))
          const n = counts.get(t) ?? 0
          return {
            label: t,
            over: n + weight > SOFT_MEMBER_CAP,
            score: mine.filter((h) => h === t).length + overlap(memberWords, words),
            n
          }
        })
        /* A destination must share a word or a contribution neighbour with the member: a hub it has nothing in common with is no home. */
        .filter((c) => c.score > 0)
        .sort((a, b) => Number(a.over) - Number(b.over) || b.score - a.score || a.n - b.n || a.label.localeCompare(b.label))
        .slice(0, REPAIR_CANDIDATES)
        .map((c) => c.label)
    )
  }

  const describeOf = (label: string, gloss?: string) => `- "${label}"${gloss ? `: ${gloss}` : ''}`

  try {
    for (let round = 1; round <= REPAIR_MAX_ROUNDS && budget > 0; round += 1) {
      const members = survivorsOf(current.payload, placement)
      const counts = new Map([...members].map(([s, m]) => [s, m.length]))
      const place = new Map(placement)
      const pending = new Map<string, string>()
      const misfitsLeft = new Map<string, string[]>()
      const roundJudged = new Set<string>()
      let roundChecked = 0
      let roundMisfits = 0
      let called = false

      const retry = unresolved
      const order = [...members.keys()]
        .filter((s) => (round === 1 ? true : retry.has(s)))
        .sort((a, b) => (members.get(b)?.length ?? 0) - (members.get(a)?.length ?? 0) || a.localeCompare(b))

      for (const survivor of order) {
        if (budget - pending.size <= 0) break
        const all = members.get(survivor) ?? []
        const movable =
          round === 1
            ? all.filter((m) => !carried.has(m) && !judged.has(m) && !pending.has(m))
            : unresolved.get(survivor) ?? []
        if (movable.length === 0) continue
        const flagged = round > 1 || all.length > REPAIR_MEMBER_THRESHOLD || movable.some((m) => isLoose(m, survivor, place))
        if (!flagged) continue

        let misfits: string[]
        if (round > 1) {
          misfits = movable
        } else {
          called = true
          roundChecked += 1
          const offered = new Map(movable.map((m) => [labelKey(m), m]))
          const result = await askModel(
            llm,
            COHESION_PROMPT,
            'Theme: "{theme}"{themeGloss}\n\nGrouped concepts:\n\n{concepts}',
            {
              theme: survivor,
              themeGloss: baseGloss.get(survivor) ? `: ${baseGloss.get(survivor)}` : '',
              concepts: movable.map((m) => describeOf(m, recordOf(m)?.gloss)).join('\n')
            },
            COHESION_SCHEMA,
            topicId
          )
          const flaggedSet = new Set<string>()
          for (const v of result?.verdicts ?? []) {
            const label = offered.get(labelKey(v?.concept ?? ''))
            if (label && v.belongs === false) flaggedSet.add(label)
          }
          misfits = movable.filter((m) => flaggedSet.has(m))
          movable.forEach((m) => roundJudged.add(m))
        }
        roundMisfits += round === 1 ? misfits.length : 0
        if (misfits.length === 0) continue

        const candidates = new Map(misfits.map((m) => [m, candidatesFor(m, survivor, members, counts, place)]))
        const askable = misfits.filter((m) => (candidates.get(m)?.length ?? 0) > 0)
        if (askable.length === 0) continue
        called = true
        const result = await askModel(
          llm,
          PLACEMENT_PROMPT,
          'Currently under the theme "{theme}"{themeGloss}.\n\nConcepts:\n\n{concepts}',
          {
            theme: survivor,
            themeGloss: baseGloss.get(survivor) ? `, described as: ${baseGloss.get(survivor)}` : '',
            concepts: askable
              .map(
                (m) =>
                  `${describeOf(m, recordOf(m)?.gloss)}\n  Themes:\n${(candidates.get(m) ?? [])
                    .map((t, i) => `  ${i + 1}. "${t}"${baseGloss.get(t) ? `: ${baseGloss.get(t)}` : ''}`)
                    .join('\n')}`
              )
              .join('\n')
          },
          PLACEMENT_SCHEMA,
          topicId
        )
        const chosen = new Map<string, string>()
        for (const p of result?.placements ?? []) {
          const member = askable.find((m) => labelKey(m) === labelKey(p?.concept ?? ''))
          const to = (candidates.get(member ?? '') ?? []).find((t) => labelKey(t) === labelKey(p?.theme ?? ''))
          if (member && to && !chosen.has(member)) chosen.set(member, to)
        }
        /* A second, separate look at each proposed change: the placement ask has to choose among poor options, this one
           only has to say whether the change is an improvement. */
        if (chosen.size > 0) {
          const proposed = askable.filter((m) => chosen.has(m))
          const confirmation = await askModel(
            llm,
            CONFIRM_PROMPT,
            'Concepts and proposed changes:\n\n{concepts}',
            {
              concepts: proposed
                .map(
                  (m) =>
                    `${describeOf(m, recordOf(m)?.gloss)}\n  Current theme: "${survivor}"${
                      baseGloss.get(survivor) ? `: ${baseGloss.get(survivor)}` : ''
                    }\n  Proposed theme: "${chosen.get(m)}"${
                      baseGloss.get(chosen.get(m)!) ? `: ${baseGloss.get(chosen.get(m)!)}` : ''
                    }`
                )
                .join('\n')
            },
            CONFIRM_SCHEMA,
            topicId
          )
          const approved = new Set<string>()
          for (const v of confirmation?.verdicts ?? []) {
            const member = proposed.find((m) => labelKey(m) === labelKey(v?.concept ?? ''))
            if (member && v.currentPoor === true && v.better === true) approved.add(member)
          }
          for (const member of proposed) if (!approved.has(member)) chosen.delete(member)
        }
        for (const member of askable) {
          const to = chosen.get(member)
          if (!to) continue
          /* Re-checked against what earlier moves of this round did to the counts. */
          const weight = 1 + lineageOf(children, [member]).size
          const n = counts.get(to) ?? 0
          const fits = n + weight <= SOFT_MEMBER_CAP || (n > SOFT_MEMBER_CAP && n < (counts.get(survivor) ?? 0))
          if (budget - pending.size <= 0 || !fits) {
            misfitsLeft.set(survivor, [...(misfitsLeft.get(survivor) ?? []), member])
            continue
          }
          pending.set(member, to)
          counts.set(survivor, (counts.get(survivor) ?? 0) - weight)
          counts.set(to, n + weight)
          place.set(member, to)
          members.get(to)?.push(member)
          members.set(
            survivor,
            (members.get(survivor) ?? []).filter((m) => m !== member)
          )
        }
      }

      if (called) rounds += 1
      checked += roundChecked
      misfitCount += roundMisfits
      roundJudged.forEach((m) => judged.add(m))
      unresolved = misfitsLeft
      /* Nothing moved, so nothing changed for a second look to see differently. */
      if (pending.size === 0) break

      /* The replay must reproduce exactly the placement that was meant: the same survivors, every member where it
         was put. Anything else (a survivor that lost its last connection and was dropped, a label the assembly
         resolved differently) means that move is not applied. Moves are tried together first, then one by one. */
      let failure = ''
      const placed = placement
      const folded = current
      const attempt = (candidate: Map<string, string>) => {
        const replayed = replay(base, steps, children, placed, candidate, safety)
        const expected = new Map(placed)
        for (const [m, to] of candidate) expected.set(m, to)
        const got = placementOf(replayed.payload)
        const sameSurvivors =
          replayed.payload.concepts.length === folded.payload.concepts.length &&
          replayed.payload.concepts.every((c) => folded.payload.concepts.some((o) => o.id === c.id))
        const samePlacement = got.size === expected.size && [...expected].every(([m, s]) => got.get(m) === s)
        if (!sameSurvivors || !samePlacement) {
          const off = [...expected].filter(([m, s]) => got.get(m) !== s).map(([m, s]) => `${m} -> ${s} (got ${got.get(m)})`)
          failure = `${sameSurvivors ? 'same survivors' : 'survivors differ'}, ${got.size}/${expected.size} placed ${off
            .slice(0, 3)
            .join('; ')}`
          return undefined
        }
        return { replayed, got }
      }
      let accepted = new Map<string, string>(pending)
      let outcome = attempt(new Map([...moves, ...accepted]))
      if (!outcome && pending.size > 1) {
        accepted = new Map()
        for (const [m, to] of pending) {
          const next = attempt(new Map([...moves, ...accepted, [m, to]]))
          if (next) {
            accepted.set(m, to)
            outcome = next
          }
        }
      }
      if (!outcome || accepted.size === 0) {
        logger.warn(
          `conceptGraph: topic ${topicId} repair would not re-assemble as planned (${failure}); keeping the fold as it was`
        )
        break
      }
      for (const [m, to] of accepted) {
        logger.info(`conceptGraph: topic ${topicId} repair moves "${m}" from "${placement.get(m)}" to "${to}"`)
        moves.set(m, to)
      }
      placement = outcome.got
      budget -= accepted.size
      current = {
        payload: outcome.replayed.payload,
        report: addReports(outcome.replayed.report, { ...emptyAssemblyReport(), ...extras })
      }
      logger.info(
        `conceptGraph: topic ${topicId} repair round ${round} moved ${accepted.size} member(s) to a better-fitting survivor`
      )
    }
  } catch (error) {
    logger.warn(`conceptGraph: repair for topic ${topicId} skipped after a model error, the fold stands: ${error}`)
  }

  const lost = (key: keyof AssemblyReport) => current.report[key] - input.current.report[key]
  logger.info(
    `conceptGraph: topic ${topicId} repair cost: ${lost('collapsedContributions')} contribution(s) and ` +
      `${lost('collapsedStatements')} statement(s) collapsed, ${lost('droppedConcepts')} concept(s) and ` +
      `${lost('droppedFoldedConcepts')} fold record(s) dropped, beyond what the fold had`
  )
  const counters = { repairChecked: checked, repairMisfits: misfitCount, repairMoved: moves.size, repairRounds: rounds }
  logger.info(
    `conceptGraph: topic ${topicId} repair checked ${checked} survivor(s), ${misfitCount} misfit(s), moved ${moves.size}, ` +
      `${rounds} round(s)`
  )
  return { payload: current.payload, report: withCounters(current.report, counters) }
}
