import slugify from 'slugify'
import logger from '../../config/logger.js'
import {
  ConceptGraphPayload,
  GraphConcept,
  GraphContribution,
  GraphFoldedConcept,
  GraphNodeProvenance,
  GraphOriginPrompt
} from '../../types/index.types.js'
import { checkStatement, StatementCheckInput } from './quoteSafety.js'

/*
 * Turns what the model returned — possibly several chunks of it — into a payload the
 * artifact validator will accept, and strips anything that fails the attribution and
 * quoting rules on the way.
 *
 * Everything structural happens here in code rather than in the prompt. The model works in
 * labels; this assigns the ids, resolves every reference, and drops what does not resolve.
 * That is what makes referential integrity a property of the assembly step instead of
 * something the model has to get right across a long generation — and it means the
 * backend's payload validator is a backstop that should never actually fire, rather than a
 * live failure mode for the job.
 *
 * The safety filter removes the smallest thing that carries the risk. An unsafe statement
 * costs its sentence, not its edge: the relationship is structural information the graph
 * still wants, while the prose is the only part that can leak a name. A concept whose own
 * label names a person is different — there is nothing safe left once the label goes, so it
 * and everything referencing it are dropped.
 */

/* What the model returns, before ids exist. Mirrors EXTRACTION_SCHEMA in prompt.ts. */
export interface ExtractionResult {
  concepts: {
    label: string
    gloss?: string
    // Carried over from a stored graph so a concept folded in an earlier version stays
    // folded — the model never produces this, the same way it never produces a contribution's
    // carried `id` below.
    foldedFrom?: string[]
    // Carried over from a stored graph, like foldedFrom: the conversations the concept has
    // already been seen in. Assembly unions it with the entry's own provenance.conversationId.
    conversationIds?: string[]
    sourceRefs?: string[]
    provenance?: GraphNodeProvenance
  }[]
  contributions: {
    // Carried over from a stored graph so a surviving claim keeps its id.
    id?: string
    kind: string
    concepts: string[]
    /* Concepts a relink pass added after the claim was made. Losing one of these keeps the
       claim; losing an original concept drops it. */
    extendedWith?: string[]
    statement?: string
    originPrompt?: string
    sourceRefs?: string[]
    provenance?: GraphNodeProvenance
  }[]
  originPrompts: { text: string; sourceRefs?: string[]; provenance?: GraphNodeProvenance }[]
  /* Carried over from a stored graph's GraphFoldedConcept records, with `foldedInto` read back
     as the survivor's label. The model never produces these. Each one is re-folded into its
     survivor (or wherever that survivor is folded now) on the way through, so a fold made in an
     earlier version stays made. */
  foldedConcepts?: {
    label: string
    foldedInto: string
    gloss?: string
    conversationIds?: string[]
    /* Contribution ids, not labels: carried ids survive assembly unless they collide. */
    contributions?: string[]
    forced?: boolean
  }[]
}

/* Maps the [m#] tags the record was labelled with back to real message ids, so a node can
   carry the message it came from. The record is tagged rather than handed raw message ids
   because a 24-character ObjectId repeated through a long generation is exactly the kind of
   token a model corrupts, while "m12" survives. */
export type SourceRefMap = Map<string, string>

/* The [p#] counterpart, mapping a poll tag back to the poll it came from. Kept as its own
   map rather than folded into SourceRefMap because the two resolve to different provenance
   fields (messageId vs pollId) — see provenanceFor below. */
export type PollRefMap = Map<string, string>

export interface AssemblyReport {
  droppedConcepts: number
  droppedContributions: number
  droppedStatements: number
  droppedOriginPrompts: number
  /* A gloss that failed the quoting/attribution check, costing that sentence rather than the
     concept it describes — the same "drop the smallest thing" rule statements already get. */
  droppedGlosses: number
  mergedConcepts: number
  /* Distinct from mergedConcepts: a merge means two labels always named the same idea: the
     duplicate carries nothing an id vanishing doesn't already say. A fold means a genuinely
     distinct idea was consolidated into a related one because the graph outgrew CONCEPT_CAP
     (see topicGraph.ts) — a reader needs to be able to tell "recognised as identical" apart
     from "consolidated for space," which is what this counts and GraphConcept.foldedFrom
     records. */
  foldedConcepts: number
  /* Folded by the deterministic fallback rather than the model (see consolidate.ts' foldToCap). */
  forcedFolds: number
  /* Fold records lost because the concept they were folded into was dropped, or because the
     record's own label failed the attribution check on carry-forward. */
  droppedFoldedConcepts: number
  /* Both counted in droppedContributions too, broken out because a fold is what usually causes
     them: a contribution whose concepts a merge or fold collapsed onto one, and a second
     contribution of the same kind over the same concepts. Each takes its statement with it,
     counted in collapsedStatements. */
  collapsedContributions: number
  duplicateContributions: number
  collapsedStatements: number
  /* Extraction chunks that were retried once after a failed or empty answer, and those still
     failing after the retry, which were skipped (fail-open: the rest of the graph is kept). */
  extractionRetries: number
  skippedChunks: number
  /* Fold groups the session-balance post-check found dominated by one session (see
     consolidate.ts' sessionBalance). Logged, never a failure. */
  dominatedGroups: number
  /* Survivors holding more than SOFT_MEMBER_CAP folded concepts in the final graph. Logged only. */
  oversizedSurvivors: number
  /* Per-stage fold counts of the cap fold (consolidate.ts' foldToCap), concepts removed by the
     within-session stage, the cross-session bridging rounds and the any-grouping rounds, and how
     many cross-session groups the bridging rounds made. forcedFolds counts the fallback. */
  sessionStageFolds: number
  bridgeStageFolds: number
  bridgeGroups: number
  tightenFolds: number
  /* Proposals that removed too many concepts and were asked for again, and proposals trimmed
     back to exactly what was needed. */
  overshootRejections: number
  overshootTrims: number
  /* Earlier survivors folded away to make room for concepts a newly added event brought (consolidate.ts' displacement rule). */
  displacedConcepts: number
  /* The repair pass after the cap fold (repair.ts): survivors checked for members that do not belong, members the
     model said did not, members moved to a better-fitting survivor, and rounds run. Moves are model decisions, so
     they never count toward forcedFolds. */
  repairChecked: number
  repairMisfits: number
  repairMoved: number
  repairRounds: number
}

export const emptyAssemblyReport = (): AssemblyReport => ({
  droppedConcepts: 0,
  droppedContributions: 0,
  droppedStatements: 0,
  droppedOriginPrompts: 0,
  droppedGlosses: 0,
  mergedConcepts: 0,
  foldedConcepts: 0,
  forcedFolds: 0,
  droppedFoldedConcepts: 0,
  collapsedContributions: 0,
  duplicateContributions: 0,
  collapsedStatements: 0,
  extractionRetries: 0,
  skippedChunks: 0,
  dominatedGroups: 0,
  oversizedSurvivors: 0,
  sessionStageFolds: 0,
  bridgeStageFolds: 0,
  bridgeGroups: 0,
  tightenFolds: 0,
  overshootRejections: 0,
  overshootTrims: 0,
  displacedConcepts: 0,
  repairChecked: 0,
  repairMisfits: 0,
  repairMoved: 0,
  repairRounds: 0
})

/* Field-by-field sum, for a payload that has been through more than one assembly pass. */
export const addReports = (a: AssemblyReport, b: AssemblyReport): AssemblyReport =>
  Object.fromEntries(Object.keys(a).map((key) => [key, a[key] + (b[key] ?? 0)])) as unknown as AssemblyReport

/* Case and punctuation folded away, so "Trust Registry", "trust registry" and "trust
   registries" collapse toward one concept instead of drawing three nodes for one idea. */
const canonical = (label: string) =>
  label
    .toLowerCase()
    .trim()
    .replace(/[^\w\s]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/(?:ies)$/, 'y')
    .replace(/(?<=[^s])s$/, '')

/*
 * Ids are derived from a node's canonical content, not from the order it happened to be
 * generated in, which is what makes them stable across versions.
 *
 * That matters because a topic graph is refined incrementally: a concept that survives from
 * one session to the next keeps the same id, so two versions can be diffed, and a client can
 * animate a node moving rather than watching it vanish and a stranger appear in its place.
 * Deriving from the *canonical* form rather than the display label means a change of casing
 * or plural does not rename the node either.
 *
 * The suffix on a collision is deterministic for the same input set, since assembly always
 * walks the nodes in the same order.
 */
const idFor = (prefix: string, key: string, taken: Set<string>) => {
  const base = `${prefix}-${slugify(key, { lower: true, strict: true }) || 'node'}`.slice(0, 60)
  let id = base
  let n = 2
  while (taken.has(id)) {
    id = `${base}-${n}`
    n += 1
  }
  taken.add(id)
  return id
}

/* Short, stable digest of a relation's endpoints, so the same relationship over the same
   concepts keeps its id however many sessions later it recurs. */
const digest = (input: string) => {
  /* Modulo a large prime rather than the usual bitwise fold: this only needs to be stable
     and well spread, not fast or cryptographic, and the intermediate stays far inside the
     safe integer range. */
  let hash = 0
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) % 2147483647
  }
  return hash.toString(36).slice(0, 6)
}

/* Keeps a stored id so a version diff shows a claim changing, not one claim vanishing and
   another appearing. Falls back to a derived id on collision. */
const carriedId = (id: string | undefined, taken: Set<string>) => {
  if (!id || taken.has(id)) return undefined
  taken.add(id)
  return id
}

/*
 * Options beyond the extraction itself.
 *
 * `aliases` carries the cross-session merges that canonical folding cannot see: two sessions
 * calling the same idea "trust registry" and "credential registry" fold to different keys,
 * and only a reader who understands both can say they are one concept. Each group's first
 * entry is the label the merged node keeps.
 *
 * `foldedGroups` is shaped the same way — each group's first entry is the label the surviving
 * node keeps — but means something different: a fold is proposed by consolidate.ts when the
 * graph has grown past CONCEPT_CAP, and its members are genuinely distinct ideas, not
 * synonyms. Unlike an alias, a fold is applied order-independently regardless of which member
 * of the group this call happens to encounter first in `results`: the survivor's own entry is
 * always what the merged node's gloss and provenance come from, and every other member's
 * label and gloss are recorded onto it (GraphConcept.foldedFrom / an appended gloss) rather
 * than silently discarded the way an ordinary alias's losing spelling is, and each member gets
 * a GraphFoldedConcept record in the payload's `foldedConcepts`.
 *
 * Folds already in the input are re-applied without being asked for: every carried
 * `foldedConcepts` record, and every carried concept's `foldedFrom` (all a version written before
 * the records existed has), seeds a group ahead of `foldedGroups`. That is what keeps a folded
 * concept folded when a later event extracts it again. Chains resolve to their end, so a
 * survivor folded in this call takes its own members along with it.
 *
 * `forced` marks every fold this call newly makes as the deterministic fallback's.
 */
export interface AssemblyOptions {
  conversationId?: string
  sourceRefs?: SourceRefMap
  pollRefs?: PollRefMap
  aliases?: string[][]
  foldedGroups?: string[][]
  forced?: boolean
}

/**
 * The key a label folds onto once alias groups are applied — the same folding assembly does
 * internally, exposed so callers can ask "is this concept genuinely new?" and get an answer
 * that agrees with what assembly will actually do.
 */
export const aliasedKey = (label: string, aliases: string[][] = []): string => {
  const key = canonical(label)
  for (const group of aliases) {
    const keys = group.map(canonical).filter(Boolean)
    if (keys.includes(key)) return keys[0]
  }
  return key
}

/**
 * Assembles one payload from one or more extraction results.
 *
 * @param results One per transcript chunk, in order. Concepts repeated across chunks merge.
 * @param safety Source texts and known identities for the attribution and quoting checks.
 * @param conversationId Stamped on every node's provenance.
 */
export const assembleGraph = (
  results: ExtractionResult[],
  safety: StatementCheckInput,
  {
    conversationId,
    sourceRefs = new Map(),
    pollRefs = new Map(),
    aliases = [],
    foldedGroups = [],
    forced = false
  }: AssemblyOptions = {}
): { payload: ConceptGraphPayload; report: AssemblyReport } => {
  const report = emptyAssemblyReport()
  const takenIds = new Set<string>()

  /* Folds every alias in a group onto the group's first entry, so the rest of assembly can
     keep treating one canonical key as one concept. */
  const aliasTo = new Map<string, string>()
  /* The leader's own spelling wins for the merged node, overriding the usual first-seen
     rule. The leader is whichever label was judged clearest for the shared idea, whereas
     first-seen is just whichever session happened to run first — and across a series, the
     later, better wording is often the one worth keeping. */
  const leaderLabel = new Map<string, string>()
  for (const group of aliases) {
    const display = group.find((label) => canonical(label))
    if (!display) continue
    const leader = canonical(display)
    leaderLabel.set(leader, display)
    for (const alias of group.map(canonical).filter(Boolean)) {
      if (alias !== leader) aliasTo.set(alias, leader)
    }
  }
  /* An alias key: what canonical folding plus alias resolution alone would call this label,
     before any fold is applied. Folds are proposed over already-alias-resolved labels, so
     this is the space `foldedGroups` groups its members in. */
  const aliasKeyFor = (label: string) => {
    const key = canonical(label)
    return aliasTo.get(key) ?? key
  }

  /* Same shape as aliasTo/leaderLabel, kept separate rather than merged into them: `foldTo`
     answers a different question ("was this label folded away for space?") that the concepts
     loop below needs to ask independently of ordinary alias resolution — see foldedLabel. */
  const foldTo = new Map<string, string>()
  const foldLeaderLabel = new Map<string, string>()
  /* Folds a stored graph already made, ahead of this call's own so they win any conflict. */
  const carriedRecords = results.flatMap((r) => r.foldedConcepts ?? [])
  const carriedGroups = [
    ...carriedRecords.map((record) => [record.foldedInto, record.label]),
    ...results.flatMap((r) => (r.concepts ?? []).filter((c) => c.foldedFrom?.length)).map((c) => [c.label, ...c.foldedFrom!])
  ]
  /* Members already folded before this call; folding one again is not a new fold. */
  const carriedMemberKeys = new Set(carriedGroups.flatMap((group) => group.slice(1).map(aliasKeyFor)))
  for (const group of [...carriedGroups, ...foldedGroups]) {
    const display = group.find((label) => aliasKeyFor(label))
    if (!display) continue
    const leader = aliasKeyFor(display)
    foldLeaderLabel.set(leader, display)
    for (const member of group.map(aliasKeyFor).filter(Boolean)) {
      if (member === leader) continue
      const existing = foldTo.get(member)
      if (existing && existing !== leader) {
        /* Two different fold groups both claim this label — first group wins, matching the
           "first entry / first seen" convention used elsewhere in this file, rather than
           letting the later group silently overwrite the mapping. */
        logger.warn(
          `conceptGraph: fold conflict for "${member}" — already folding into "${existing}", ` +
            `ignoring the later group's claim to fold it into "${leader}"`
        )
        continue
      }
      foldTo.set(member, leader)
    }
  }
  /* Every member points straight at the end of its chain: X into Y from a stored graph, then Y
     into Z here, makes X a member of Z. A cycle can only come from inconsistent input; the
     link that closes it is dropped. */
  for (const member of [...foldTo.keys()]) {
    const seen = new Set([member])
    let root = foldTo.get(member)!
    while (foldTo.has(root) && !seen.has(root)) {
      seen.add(root)
      root = foldTo.get(root)!
    }
    if (seen.has(root)) {
      logger.warn(`conceptGraph: fold cycle through "${member}", leaving it unfolded`)
      foldTo.delete(member)
    } else {
      foldTo.set(member, root)
    }
  }
  const keyFor = (label: string) => {
    const aliasKey = aliasKeyFor(label)
    return foldTo.get(aliasKey) ?? aliasKey
  }
  /* Whether this label's alias-resolved key is itself being folded away — i.e. this entry is
     a fold's member, never its survivor, regardless of which one the concepts loop happens to
     reach first. */
  const isFoldedAway = (label: string) => foldTo.has(aliasKeyFor(label))

  /* Provenance is the conversation plus, where the model cited one, the message. Only the
     first citation is kept: the field holds one message, and the first is the one the node
     originated in rather than the ones that echoed it. A tag naming no real message is
     dropped rather than passed through, since a dangling reference is worse than none.

     FUTURE CONSIDERATION — messageId is in tension with the Chatham House Rule this graph
     is otherwise built to honour. Every other precaution here works to make a node
     unattributable: no pseudonym is ever stored, the model is shown the record with the
     speaker labels stripped, and both safety layers drop anything naming a participant.
     messageId undoes that for anyone who can read messages, because the message it points
     at has an owner. It is deliberate — it buys the jump-to-the-moment affordance a reader
     of the graph actually wants — but it means the graph is only as anonymous as the
     narrowest audience allowed to resolve a message id.

     So the artifact passcode, which is one shared key per conversation, is a weaker
     boundary than it looks: hand it to a participant and they hold every node's pointer
     back into the transcript. Worth revisiting as either (a) omitting messageId when the
     conversation ran under stricter terms, (b) storing it privately so only organizers see
     it, or (c) graded artifact visibility, which was scoped out of the original API and is
     what would let the pointer exist for organizers and not for everyone else. */
  const provenanceFor = (refs?: string[], carried?: GraphNodeProvenance) => {
    /* A node carried in from an earlier version of this graph keeps the provenance it was
       written with. Re-deriving it would stamp every surviving node with whichever session
       happened to trigger the latest refinement, quietly rewriting where the idea came
       from — the opposite of what provenance is for. */
    if (carried) return { provenance: carried }
    const cleaned = (refs ?? []).map((ref) => ref.replace(/[[\]]/g, '').trim())
    const messageId = cleaned.map((ref) => sourceRefs.get(ref)).find(Boolean)
    const pollId = cleaned.map((ref) => pollRefs.get(ref)).find(Boolean)
    if (!conversationId && !messageId && !pollId) return {}
    return {
      provenance: { ...(conversationId && { conversationId }), ...(messageId && { messageId }), ...(pollId && { pollId }) }
    }
  }

  /* Every conversation a concept entry stands for: whatever a stored graph already recorded
     plus the one this entry is stamped with (carried provenance, else the session being
     assembled). Seeds GraphConcept.conversationIds, so a stored concept written before that
     field existed still starts from its origin session. */
  const sessionsOf = (concept: ExtractionResult['concepts'][number]): string[] => {
    const stamped = provenanceFor(concept.sourceRefs, concept.provenance).provenance?.conversationId
    return [...new Set([...(concept.conversationIds ?? []), ...(stamped ? [stamped] : [])])]
  }
  /* Order-preserving, de-duplicated union onto a node: the node's own sessions stay first, so
     the first entry is still the one it originated in. */
  const addSessions = (node: GraphConcept, ids: string[]) => {
    const union = [...new Set([...(node.conversationIds ?? []), ...ids])]
    // eslint-disable-next-line no-param-reassign
    if (union.length > 0) node.conversationIds = union
  }

  /* Origin prompts first: contributions reference them, and one may be dropped for naming
     someone, in which case the references have to fall away with it. */
  const promptIdByText = new Map<string, string>()
  /* A poll's own seeded prompt (exact question text) is processed first and claims that
     pollId; the model's own extraction of the same poll, which may lightly paraphrase the
     question, canonicalizes to different text and would otherwise survive as a duplicate
     node. Deduping on the resolved pollId as well as the text catches that. */
  const promptIdByPollId = new Map<string, string>()
  const originPrompts: GraphOriginPrompt[] = []
  for (const prompt of results.flatMap((r) => r.originPrompts ?? [])) {
    const text = prompt.text?.trim()
    if (!text) continue
    const cleaned = (prompt.sourceRefs ?? []).map((ref) => ref.replace(/[[\]]/g, '').trim())
    const pollId = prompt.provenance?.pollId ?? cleaned.map((ref) => pollRefs.get(ref)).find(Boolean)
    if (pollId && promptIdByPollId.has(pollId)) continue
    if (promptIdByText.has(canonical(text))) continue
    if (checkStatement(text, safety).length > 0) {
      report.droppedOriginPrompts += 1
      continue
    }
    const id = idFor('p', canonical(text).slice(0, 40), takenIds)
    promptIdByText.set(canonical(text), id)
    if (pollId) promptIdByPollId.set(pollId, id)
    originPrompts.push({ id, text, ...provenanceFor(prompt.sourceRefs, prompt.provenance) })
  }

  /* Concepts, merged by canonical label. The first spelling seen wins as the display
     label, so an early chunk's phrasing stays stable as later chunks repeat the idea.

     A folded-away member is the exception: it never claims a slot's identity even if it is
     the first entry this loop reaches for its key, because "first seen wins" is the wrong
     rule for it specifically — the survivor's own gloss and provenance must win regardless of
     processing order, since `results` here can be a single flattened extraction (see
     payloadToExtraction) with no guarantee the survivor's own entry precedes its members'.
     Every folded-away entry is queued in `foldRecords` instead, and applied once the whole
     loop has run and every slot's real survivor is known to exist. */
  const conceptIdByLabel = new Map<string, string>()
  const concepts: GraphConcept[] = []
  const conceptById = new Map<string, GraphConcept>()
  /* One per folded-away member, keyed by its own alias key: what becomes its GraphFoldedConcept
     record, and what gets applied onto its survivor. `foldedFrom` is the member's own fold
     history, moved onto the survivor with it. `previousKey` is where a carried record was folded
     before, so a member that has itself just been folded can hand back what was its members'. */
  const foldRecords = new Map<
    string,
    {
      label: string
      survivorKey: string
      gloss?: string
      conversationIds: string[]
      foldedFrom: string[]
      contributions: string[]
      forced: boolean
      previousKey?: string
    }
  >()
  const recordFold = (
    label: string,
    entry: { gloss?: string; conversationIds: string[]; foldedFrom?: string[]; contributions?: string[]; forced?: boolean },
    previousKey?: string
  ) => {
    const memberKey = aliasKeyFor(label)
    const existing = foldRecords.get(memberKey)
    if (!existing) {
      foldRecords.set(memberKey, {
        label,
        survivorKey: keyFor(label),
        gloss: entry.gloss,
        conversationIds: [...entry.conversationIds],
        foldedFrom: [...(entry.foldedFrom ?? [])],
        contributions: [...(entry.contributions ?? [])],
        forced: entry.forced ?? (forced && !carriedMemberKeys.has(memberKey)),
        previousKey
      })
      return true
    }
    existing.gloss = existing.gloss ?? entry.gloss
    existing.conversationIds = [...new Set([...existing.conversationIds, ...entry.conversationIds])]
    existing.foldedFrom = [...new Set([...existing.foldedFrom, ...(entry.foldedFrom ?? [])])]
    existing.contributions = [...new Set([...existing.contributions, ...(entry.contributions ?? [])])]
    existing.previousKey = existing.previousKey ?? previousKey
    return false
  }
  /* Carried records first, so a member a later event extracted again keeps its record's gloss
     and fold flag rather than taking the new entry's. Its label is re-checked like any carried
     text; one that no longer passes takes the record with it. */
  for (const record of carriedRecords) {
    const label = record.label?.trim()
    if (!label) continue
    if (!isFoldedAway(label) || checkStatement(label, safety).length > 0) {
      report.droppedFoldedConcepts += 1
      continue
    }
    recordFold(
      label,
      {
        gloss: record.gloss,
        conversationIds: record.conversationIds ?? [],
        contributions: record.contributions,
        forced: !!record.forced
      },
      aliasKeyFor(record.foldedInto)
    )
  }
  /* Keys whose node so far exists only as a placeholder created by a folded-away member that
     happened to be processed before its own survivor — see isFoldedAway below. Removed the
     moment the survivor's real entry arrives and claims it. */
  const placeholderKeys = new Set<string>()

  const safeGloss = (gloss: string | undefined): string | undefined => {
    const trimmed = gloss?.trim()
    if (!trimmed) return undefined
    if (checkStatement(trimmed, safety).length > 0) {
      report.droppedGlosses += 1
      return undefined
    }
    return trimmed
  }

  for (const concept of results.flatMap((r) => r.concepts ?? [])) {
    const label = concept.label?.trim()
    if (!label) continue
    const key = keyFor(label)
    if (!key) continue

    if (isFoldedAway(label)) {
      /* A label naming a person cannot be made safe by trimming part of it, the same rule the
         ordinary concept path below applies. This has to run once per member, before anything
         is queued into pendingFolds, regardless of whether this member happens to be the one
         creating the placeholder — otherwise an unsafe label skips the check entirely whenever
         a placeholder already exists (the survivor already resolved, or an earlier member
         already created one), and still ends up applied to survivor.foldedFrom below. */
      if (checkStatement(label, safety).length > 0) {
        report.droppedConcepts += 1
        continue
      }
      const isNew = recordFold(label, {
        gloss: concept.gloss,
        conversationIds: sessionsOf(concept),
        foldedFrom: concept.foldedFrom
      })
      if (isNew && !carriedMemberKeys.has(aliasKeyFor(label))) {
        report.foldedConcepts += 1
        if (forced) report.forcedFolds += 1
      }
      if (!conceptIdByLabel.has(key)) {
        /* No survivor slot yet — create a placeholder so contributions can still resolve
           against it. In the ordinary case the survivor's own entry appears somewhere else in
           `results` and fills this in properly below; if it never does (the survivor was
           itself dropped, or this call was never handed it), this placeholder — labelled with
           the fold's own designated survivor label — is what's left, which is a reasonable
           fallback rather than a dangling reference. */
        const id = idFor('c', key, takenIds)
        conceptIdByLabel.set(key, id)
        placeholderKeys.add(key)
        const node: GraphConcept = {
          id,
          label: foldLeaderLabel.get(key) ?? leaderLabel.get(key) ?? label,
          ...provenanceFor(concept.sourceRefs, concept.provenance)
        }
        addSessions(node, sessionsOf(concept))
        concepts.push(node)
        conceptById.set(id, node)
      }
      continue
    }

    if (conceptIdByLabel.has(key)) {
      if (placeholderKeys.has(key)) {
        /* This is the survivor's own entry, arriving after a member folded into it was
           already processed and left a placeholder — claim the slot properly rather than
           treating this as a discardable duplicate, which would silently drop the survivor's
           own gloss and provenance in favour of whichever member happened to come first. */
        placeholderKeys.delete(key)
        const node = conceptById.get(conceptIdByLabel.get(key)!)!
        const gloss = safeGloss(concept.gloss)
        if (gloss) node.gloss = gloss
        Object.assign(node, provenanceFor(concept.sourceRefs, concept.provenance))
        /* The survivor's own sessions lead, ahead of the placeholder's (a folded member's). */
        const memberSessions = node.conversationIds
        delete node.conversationIds
        addSessions(node, sessionsOf(concept))
        addSessions(node, memberSessions ?? [])
        /* Carry the survivor's own fold history (from an earlier version of this graph) onto
           the node too — lost otherwise, since only gloss/provenance were copied above. Merge
           rather than overwrite, in case anything has already been recorded onto it. */
        if (concept.foldedFrom?.length) {
          node.foldedFrom = node.foldedFrom ?? []
          for (const foldedLabel of concept.foldedFrom)
            if (!node.foldedFrom.includes(foldedLabel)) node.foldedFrom.push(foldedLabel)
        }
        continue
      }
      report.mergedConcepts += 1
      /* The duplicate's spelling and provenance lose, but the session it came up in does not. */
      addSessions(conceptById.get(conceptIdByLabel.get(key)!)!, sessionsOf(concept))
      continue
    }
    /* A label naming a person cannot be made safe by trimming part of it, so the concept
       goes and every contribution touching it goes with it, below. */
    if (checkStatement(label, safety).length > 0) {
      report.droppedConcepts += 1
      continue
    }
    const id = idFor('c', key, takenIds)
    conceptIdByLabel.set(key, id)
    const gloss = safeGloss(concept.gloss)
    const node: GraphConcept = {
      id,
      label: leaderLabel.get(key) ?? label,
      ...(gloss && { gloss }),
      ...(concept.foldedFrom?.length && { foldedFrom: [...concept.foldedFrom] }),
      ...provenanceFor(concept.sourceRefs, concept.provenance)
    }
    addSessions(node, sessionsOf(concept))
    concepts.push(node)
    conceptById.set(id, node)
  }

  /* Apply every deferred fold onto whatever node actually ended up at each key — see the loop
     above for why this has to wait until here.

     A member's own fold history moves with it, so folding a survivor keeps everything that had
     been folded into it. A gloss the survivor already contains is not appended again: a carried
     record is re-applied on every refinement, onto a gloss that already holds it. */
  const recordIds = new Map<string, string>()
  for (const [memberKey, member] of foldRecords) {
    const id = conceptIdByLabel.get(member.survivorKey)
    const survivor = id ? conceptById.get(id) : undefined
    if (!survivor) continue
    recordIds.set(memberKey, idFor('c', memberKey, takenIds))
    addSessions(survivor, member.conversationIds)
    survivor.foldedFrom = survivor.foldedFrom ?? []
    for (const label of [member.label, ...member.foldedFrom]) {
      if (!survivor.foldedFrom.includes(label)) survivor.foldedFrom.push(label)
    }
    member.gloss = safeGloss(member.gloss)
    if (member.gloss && !survivor.gloss?.includes(member.gloss)) {
      survivor.gloss = survivor.gloss ? `${survivor.gloss} ${member.gloss}` : member.gloss
    }
  }

  /* Contributions last, once every id they could reference exists. */
  const contributions: GraphContribution[] = []
  const seenRelations = new Set<string>()
  for (const contribution of results.flatMap((r) => r.contributions ?? [])) {
    const kind = contribution.kind?.trim()
    if (!kind) {
      report.droppedContributions += 1
      continue
    }

    /* A claim missing one of its original concepts is a different claim, so it is dropped.
       A concept a relink pass added later is different: losing it returns the claim to what
       it was. */
    const extended = new Set((contribution.extendedWith ?? []).map((label) => keyFor(label ?? '')))
    const originalLabels = (contribution.concepts ?? []).filter((label) => !extended.has(keyFor(label ?? '')))
    const originalIds = originalLabels
      .map((label) => conceptIdByLabel.get(keyFor(label ?? '')))
      .filter((id): id is string => !!id)
    if (originalIds.length === 0 || originalIds.length !== originalLabels.length) {
      report.droppedContributions += 1
      continue
    }
    const addedIds = [...extended]
      .map((key) => conceptIdByLabel.get(key))
      .filter((id): id is string => !!id && !originalIds.includes(id))
    /* Deduped: two of this contribution's own labels can resolve to the same id once a fold
       (or, in principle, an alias) collapses them onto one concept — most plausibly when the
       contribution already joined the very two concepts a fold pass just decided belong
       together. A contribution that only ever named one concept is a meaningful intermediate
       state (see the CONTRIBUTION schema's `concepts` comment in artifact.model/registry.ts)
       and is kept; it is only a fold collapsing what were originally two-or-more distinct
       endpoints down to one that is genuinely degenerate — a claim about nothing but
       itself — and dropped below, statement and all. */
    const rawIds = [...originalIds, ...addedIds]
    const conceptIds = [...new Set(rawIds)]
    if (conceptIds.length === 0 || (rawIds.length > 1 && conceptIds.length < 2)) {
      report.droppedContributions += 1
      if (conceptIds.length > 0) {
        report.collapsedContributions += 1
        if (contribution.statement) report.collapsedStatements += 1
      }
      continue
    }

    /* One relationship of the same kind over the same set of concepts is one edge, however
       many chunks mentioned it. */
    const relationKey = `${canonical(kind)}::${[...conceptIds].sort().join('+')}`
    if (seenRelations.has(relationKey)) {
      report.droppedContributions += 1
      report.duplicateContributions += 1
      if (contribution.statement) report.collapsedStatements += 1
      continue
    }
    seenRelations.add(relationKey)

    let { statement } = contribution
    if (statement && checkStatement(statement, safety).length > 0) {
      statement = undefined
      report.droppedStatements += 1
    }

    const originId = contribution.originPrompt ? promptIdByText.get(canonical(contribution.originPrompt)) : undefined

    const id = carriedId(contribution.id, takenIds) ?? idFor('k', `${canonical(kind)}-${digest(relationKey)}`, takenIds)
    contributions.push({
      id,
      kind,
      concepts: conceptIds,
      ...(statement && { statement }),
      ...(originId && { origin: originId }),
      ...provenanceFor(contribution.sourceRefs, contribution.provenance)
    })
    /* A label that resolved through a fold: the contribution belonged to that member before it
       was re-pointed at the survivor, and its record lists it. Only contributions kept here are
       listed, so a record never points at one the fold collapsed. */
    for (const label of [...(contribution.concepts ?? []), ...(contribution.extendedWith ?? [])]) {
      const member = foldRecords.get(aliasKeyFor(label ?? ''))
      if (member && !member.contributions.includes(id)) member.contributions.push(id)
    }
  }

  /* A concept nothing relates to is a dead node in a graph whose whole point is the
     relationships, and the model tends to over-produce them. Origin-prompt nodes are kept
     regardless: they are context, not endpoints. */
  const connected = new Set(contributions.flatMap((c) => c.concepts))
  const keptConcepts = concepts.filter((c) => connected.has(c.id))
  report.droppedConcepts += concepts.length - keptConcepts.length

  /* Likewise a prompt nothing points at — except a poll's, which is exempt: it names a real
     thing the room did whether or not the discussion happened to attach a contribution to
     it, unlike an organically-posed question, which only means anything once something is
     said to have come out of it. */
  const referencedPrompts = new Set([...keptConcepts, ...contributions].map((c) => c.origin).filter(Boolean))
  const keptPrompts = originPrompts.filter((p) => referencedPrompts.has(p.id) || !!p.provenance?.pollId)
  report.droppedOriginPrompts += originPrompts.length - keptPrompts.length

  /* A member that was itself a survivor until this call was named by its own members'
     contributions too (they had been re-pointed at it) and carries their glosses appended to
     its own. Both go back to the records they came from, which now sit beside it. */
  for (const member of foldRecords.values()) {
    const previous = member.previousKey ? foldRecords.get(member.previousKey) : undefined
    if (!previous || previous === member) continue
    previous.contributions = previous.contributions.filter((id) => !member.contributions.includes(id))
    if (previous.gloss && member.gloss) previous.gloss = previous.gloss.split(` ${member.gloss}`).join('')
  }

  /* Records last, once it is known which survivors and contributions were kept. A record whose
     survivor was dropped has nowhere left to hang. */
  const keptConceptIds = new Set(keptConcepts.map((c) => c.id))
  const keptContributionIds = new Set(contributions.map((k) => k.id))
  const foldedConcepts: GraphFoldedConcept[] = []
  for (const [memberKey, member] of foldRecords) {
    const id = recordIds.get(memberKey)
    const foldedInto = conceptIdByLabel.get(member.survivorKey)
    if (!id || !foldedInto || !keptConceptIds.has(foldedInto)) {
      report.droppedFoldedConcepts += 1
      continue
    }
    const memberContributions = member.contributions.filter((k) => keptContributionIds.has(k))
    foldedConcepts.push({
      id,
      label: member.label,
      foldedInto,
      ...(member.gloss && { gloss: member.gloss }),
      ...(member.conversationIds.length > 0 && { conversationIds: member.conversationIds }),
      ...(memberContributions.length > 0 && { contributions: memberContributions }),
      ...(member.forced && { forced: true })
    })
  }

  return {
    payload: {
      concepts: keptConcepts,
      contributions,
      originPrompts: keptPrompts,
      ...(foldedConcepts.length > 0 && { foldedConcepts })
    },
    report
  }
}

export default { assembleGraph }
