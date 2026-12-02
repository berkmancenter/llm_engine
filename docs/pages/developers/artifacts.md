## Artifacts

An artifact is something a conversation produces that outlives it: a concept map of what an event discussed, or a document an organizer writes up afterwards. Messages are the record of what was said. An artifact is a shared object built from that record. Each artifact has a type, belongs to one topic or one conversation, and keeps every revision as a numbered version.

### The data model

An `Artifact` has:

| Field                  | Meaning                                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`                 | The kind of artifact. Today: `ConceptGraphArtifact` or `DocumentArtifact`. Clients pick a renderer from this value.                                                                         |
| `scope`                | `conversation` for a single event, `topic` for a whole series.                                                                                                                              |
| `topic`                | Always set, even for a conversation-scoped artifact, so a topic listing is one query.                                                                                                       |
| `conversation`         | Set only when `scope` is `conversation`.                                                                                                                                                    |
| `title`, `description` | What a client shows in a list.                                                                                                                                                              |
| `currentVersion`       | The version a plain read returns.                                                                                                                                                           |
| `currentVersionNumber` | The highest version number claimed so far. Starts at 0 and also acts as the allocator for the next number.                                                                                  |
| `locked`               | When true, no further versions can be appended. The artifact and its history stay readable.                                                                                                 |
| `createdBy`            | The user or agent that made it.                                                                                                                                                             |
| `generationStatus`     | `ready`, `pending`, or `failed`. Tracks a background generation run — see "Generating a concept graph" below. Absent on an artifact that predates this field, which is the same as `ready`. |
| `generationError`      | Set alongside `generationStatus: failed`, with a short reason. Cleared once a new generation starts or succeeds.                                                                            |

An `ArtifactVersion` holds one revision: the `payload`, a 1-based `versionNumber`, who wrote it, an optional `note`, and a creation time. Nothing ever edits a version. A new revision is always a new version, so an artifact's history is the full list of its versions.

The payload's shape depends on the type. `src/models/artifact.model/registry.ts` is the single place that lists every type and the Joi schema its payload must satisfy. Adding a new type means adding a discriminator model and one registry entry; the routes, controller, and service are generic and look the payload rule up by `type`.

A concept graph payload has three node arrays:

- `concepts`: ideas or entities, each with a stable `id` and a `label`.
- `contributions`: relationships between concepts, stored as nodes rather than edges so one contribution can join three or more concepts. Each has a `kind` (the short label a client renders) and an optional `statement` (the sentence behind it).
- `originPrompts`: the questions or prompts a concept or contribution came out of.

A series (topic) graph can also carry `sessions`, the conversations behind it (each may carry `artifactId`, the id of that event's own concept graph, see "Event graphs and the series passcode"). A series graph and an event graph can both carry `foldedConcepts`, the concepts folded away to keep the graph within its size cap (see "Folding to the size cap" below). Neither field is drawn as a node.

Ids must be unique across all the arrays, folded concepts included, and every reference (a contribution's `concepts`, a node's `origin`, a folded concept's `foldedInto` and `contributions`) must resolve. No label may be both a concept's and a folded concept's. The registry enforces all of this, because the payload is stored as a Mixed field and nothing else would.

Any node may carry `provenance`: a `conversationId`, `messageId`, or `pseudonym`. Clients must never render `messageId` or `pseudonym`. Graphs are built from events held under the Chatham House Rule, and either field re-identifies a participant to anyone holding the read passcode. `conversationId` is safe to draw and is what lets a series graph colour nodes by the session that raised them.

### Reading an artifact

Every read (list, current version, history, one version) passes the same guard. Three kinds of caller get through:

1. An administrator, meaning any user holding the `manageArtifacts` right.
2. The owner of the conversation or of its topic.
3. Anyone presenting the container's artifact passcode in the `artifactPasscode` query parameter.

The third path is how a client shows an artifact to a participant who may never have signed in: the passcode rides in a link. Participants hold the `getArtifact` and `listArtifacts` rights by default, so an authenticated participant with the passcode can read too.

Each topic and each conversation has its own artifact passcode. The server mints it the first time someone creates an artifact in that container. It is separate from a private topic's `passcode`, so handing someone the read key to a series' graph does not also let them into the topic. Until an artifact exists, a container has no passcode and refuses everyone except its owners and administrators.

A missing passcode, a wrong passcode, and an unknown artifact id all return the same 403 with the same message. A client therefore cannot tell whether an artifact exists, only that it may not read it, and should say "this needs a passcode" rather than "not found".

A topic listing returns the topic-scoped artifacts to a passcode holder. Only the topic owner and administrators also see the artifacts of the topic's individual conversations in that list, so a list never returns more than the single read would.

#### Event graphs and the series passcode

One deliberate exception lets a series viewer open the graphs of the series' own events. A requester who may read a topic's artifacts (its owner, an administrator, or anyone presenting the topic's `artifactPasscode`) may also read, **by artifact id**, an artifact that meets all of these:

- it is a `ConceptGraphArtifact` (never a document or any other type),
- it is conversation-scoped, and
- its conversation is in that same topic right now.

The series graph's `sessions[].artifactId` is how a client finds these ids, and it presents the same topic passcode: `GET /artifacts/{artifactId}?artifactPasscode=<topic passcode>`, and likewise `/versions` and `/versions/{n}`. Nothing else widens:

- A conversation's own passcode still opens everything in that conversation, as before; the topic passcode does not open its documents, or any other artifact type.
- A conversation that has left the topic is read with its new topic's key, not the old one.
- Listings are unchanged: `GET /artifacts?conversationId=` still needs that conversation's passcode, and a topic listing still returns only topic-scoped artifacts to a passcode holder.
- Writes never take a passcode.
- A missing or wrong passcode, an unknown id, and an artifact outside the rule return the same 403 as always.
- An event graph is built from readable (non-hidden) messages only, as before, and a re-run of the series after the hidden set changes rebuilds it.

Because the topic key reaches a wider audience than one event's key, an event graph read **only** through the topic key has `provenance.messageId` and `provenance.pseudonym` removed from every node (the series graph never carries them either). The event's own passcode, the owner and administrators still receive the stored payload. Version history is covered by the same rule: an earlier version of an event graph is as readable through the topic key as the current one, and is redacted the same way.

### Writing an artifact

A passcode never authorizes a write. Everyone who can see the artifact holds the read key, so accepting it for writes would let any reader rewrite what they were shown.

- A topic-scoped artifact needs an administrator.
- A conversation-scoped artifact needs the conversation owner, the topic owner, or an administrator.
- An agent may write to its own conversation and to that conversation's topic.

Creating an artifact always writes version 1 in the same call, so there is never an artifact with no content. Appending a version claims the next number with a single atomic increment on the artifact, then inserts the version, then moves `currentVersion` forward. Because the number is claimed rather than computed, two concurrent writers never share one. A claim whose insert fails leaves a gap, so treat version numbers as increasing rather than contiguous.

A locked artifact refuses the append with a 400.

### Live updates over the socket

When a version is appended to an artifact, the server emits `artifact:version` to its container's socket room — the conversation's room for a conversation-scoped artifact, the topic's room for a topic-scoped one (a series graph, or any future topic-scoped kind). The notice names the artifact and version, plus its container, so a client can tell which is which regardless of which room delivered it:

```json
{
  "artifactId": "<artifact id>",
  "versionNumber": 2,
  "scope": "conversation",
  "topicId": "<topic id>",
  "conversationId": "<conversation id>"
}
```

The notice carries no content on purpose. A client re-reads the artifact over REST, presenting its passcode as usual, so the socket never becomes a second path to the payload. A client joins the conversation room with `conversation:join` and an empty `channels` list, which needs no channel passcode, and leaves with `conversation:leave`; a client joins the topic room with `topic:join` and leaves with `topic:leave`. Joining either room proves nothing about read access; the REST read still applies the guard.

If a background generation run errors, or finds too little to map, the server emits `artifact:generationFailed` to the same room (conversation or topic, following the same rule as `artifact:version`). A first-ever run that fails is soft-deleted, so no empty "failed" artifact is left behind; an artifact that already has a version keeps it, and goes back to `ready` when the run only found too little to map (nothing new was written) or to `failed` on an error. The notice is sent in every case:

```json
{
  "artifactId": "<artifact id>",
  "reason": "Not enough of the record to map"
}
```

A client showing a pending state (`generationStatus: 'pending'` on the artifact) should treat either `artifact:version` or `artifact:generationFailed` as "stop waiting and refetch." Since either notice can still be missed (a client not in the room yet, a dropped connection), a client should also poll `GET /artifacts/{artifactId}` while an artifact is `pending`, so the status shown is eventually correct even with no live push at all — the socket only makes that happen sooner.

### Generating a concept graph

`src/services/conceptGraph` builds a `ConceptGraphArtifact` from an event that has finished. It runs from two places, both through the same service function so the two paths cannot drift:

- **Automatically**, when the Concept Cartographer agent (`src/agents/conceptCartographer`) receives the `conversationStopped` event for its conversation. No conversation type includes this agent by default; add `conceptCartographer` to a conversation's `agentTypes` to enable it. The agent posts nothing to the chat. Its only output is the artifact.
- **On demand**, from `POST /v1/artifacts/generate` with either a `conversationId` or a `topicId` in the body. This needs the `manageArtifacts` right. It is how an administrator re-runs a bad extraction, and how a series that predates the feature gets a graph.

The pipeline below runs in a background job, not inline in the request: `POST /v1/artifacts/generate` claims (or creates, `generationStatus: 'pending'`) the target artifact, enqueues the job, and responds `202` immediately with that artifact. A caller behind an HTTP request must never wait on the pipeline directly — it can run for several minutes on a large backfill, well past the load balancer's backend timeout. Watch for the artifact's `generationStatus` to move to `ready` (a new version landed — see "Live updates over the socket") or `failed` (`generationError` has the reason). A generation already in flight for an artifact is a no-op: a second `POST` while one is `pending` returns the same artifact rather than starting a duplicate run. A `pending` claim older than the job lock lifetime (15 minutes) is treated as abandoned and can be claimed again. If the job cannot be enqueued, the request fails and the artifact is marked `failed`, or soft-deleted if it has no version yet.

The steps for one conversation, run inside that job:

1. Load the messages on the `transcript` and `chat` channels, oldest first, skipping agent messages. These are the only channels the whole room saw, and the graph is published to everyone holding the passcode, so it must not draw on anything narrower. Fewer than 400 characters in total means nothing to map, and the run returns without writing.
2. Split the record into chunks of roughly 24,000 characters and ask the model named by `CORE_LLM_PLATFORM` and `CORE_LLM_MODEL` to extract concepts, contributions, and origin prompts from each. The event is offered the concept labels its series has already established, so a later event can link to a concept an earlier one raised. One failed chunk is logged and skipped; the graph is a summary, so a partial one still gets written.
3. Assemble the chunks into one graph, merging duplicate concepts and resolving each cited message tag to a real `messageId`.
4. Apply the Chatham House checks. `quoteSafety.ts` does the exact half: any verbatim span must be in quotation marks, a quoted span may carry no identifying detail, and no statement may name a pseudonym, presenter, moderator, or reserved real name the topic knows. `nameScreen.ts` does the judgment half with one batched model call over the surviving text, catching names and affiliations the system never recorded. The screen fails closed: if it errors, every candidate in the batch is dropped.
5. If the graph has more than `CONCEPT_CAP` concepts, fold it down to the cap ("Folding to the size cap", below), after the checks above. Then write the result. If the conversation already has a concept graph, the new payload becomes its next version. Otherwise an artifact is created with version 1.

Re-running is safe and is the intended way to redo an extraction. Both versions stay readable and comparable.

After a conversation's graph is written, the same extraction is folded into the topic's graph. The topic graph is refined rather than rebuilt: the existing payload is read back, merged with the new concepts and contributions, aliases between the two vocabularies are resolved, and the result is saved as the topic artifact's next version. Each event therefore leaves one version behind, and the version history of a series graph records how the series' understanding developed. When `POST /v1/artifacts/generate` is called with a `topicId` and no event has handed over an extraction, the service reads every conversation in the topic in order, carrying the vocabulary forward. That is the slow path and exists for backfilling.

#### Event graphs alongside the series graph

The series view is capped, and so is each event's own graph: an event graph is folded down to the same `CONCEPT_CAP` (24) with the same machinery as the series (see "Folding to the size cap"), and what was grouped stays readable in that event graph's own `foldedConcepts`. A series generate or reset (`POST /artifacts/generate` with a `topicId`, or the hidden-message rebuild) reads every conversation and already holds each event's extraction, so it writes each event's graph from it as well: the same assembly, identity screen, fold and quote checks as the event's own run, no further extraction call, and one more identity-screen call per event (plus grouping calls for an event over the cap). The result is appended as a new version of that conversation's concept graph artifact (created when it has none), so history is kept and the artifact id stays stable. An event with too little content (under 400 characters) or nothing that survives assembly keeps no artifact, as when it ends. A failure writing one event's graph is logged and costs only that event its link.

The series' `sessions[].artifactId` is looked up from the database whenever a series version is written, so it is carried forward by every refinement and appears for events whose graph exists; it is absent on versions written before this and for events with no graph. The normal flow (an event ends) is unchanged: it writes the event's graph and refines the series from the same extraction. The series is never derived from the folded event graph: it folds from the event's extraction before the event's own fold, so its result does not depend on how the event graph was grouped.

A series is not expected to exceed about 15 events, and nothing is built for more: the event graphs are written one after another, with no paging or batching.

The dev frozen-extraction file (`scripts/conceptGraphFrozen.ts`) optionally carries `eventSources`, what each event's graph is assembled against. A file without it, such as one captured earlier, regenerates its event graphs by reading those sources from the database again, with no model call.

#### Folding to the size cap

A series graph, and each event's own graph, holds at most `CONCEPT_CAP` (24, in `topicGraph.ts`) concepts in every version it writes. This is a hard limit. When a refinement assembles more than that, `foldToCap` in `consolidate.ts` folds concepts into related ones until it fits:

1. Up to `MAX_FOLD_ROUNDS` (3) times, the model is shown every concept, with its gloss, how connected it is and how many sessions it came up in, and told how many it must fold away. It may group any concepts together. Its answer is checked: labels it invented or paraphrased are dropped, and a concept can belong to one group only and cannot be both folded and a survivor. A round that proposes nothing usable moves on to the next.
2. If the model call fails, or the graph is still over the cap after the last round, a fixed rule makes the remaining folds: the least connected concepts are folded, each into the remaining concept it shares the most neighbours and words with. These folds are marked `forced`.
3. If the graph is somehow still over the cap after that, the job fails. That would be a bug in the fallback, not a property of the data.

A fold writes no new text. The survivor keeps its own label and provenance, gains the folded concept's label in `foldedFrom` and its sessions in `conversationIds`, and has the folded concept's gloss appended to its own. The folded concept gets a record in `foldedConcepts` with its own label, gloss and sessions, the ids of the contributions that named it before they were re-pointed at the survivor, and `forced` when the fallback made the fold. A record has no provenance, so it never carries a message id or pseudonym. Every record's `foldedInto` names a concept on the surface: when a survivor is itself folded later, its records move to the new survivor.

A contribution whose concepts a fold collapses onto one concept, or that becomes a duplicate of another contribution of the same kind over the same concepts, is dropped with its statement. The assembly report counts these (`collapsedContributions`, `duplicateContributions`, `collapsedStatements`), and the job logs them.

**Repair pass.** A fold that has to remove many concepts at once tends to dump the leftovers into the most central survivor. Once the fold has landed on the cap (series and event graphs alike, same code), `repairFolds` (`services/conceptGraph/repair.ts`) checks the survivors holding more than 4 members, plus any with a member that shares no word and no neighbour with it, by asking the model per member whether it belongs there. For each misfit it asks for the better home among the 5 best-ranked existing survivors that share a word or a neighbour with the member (a survivor with neither is never offered) or `stay`. Each proposed move is then confirmed in a separate ask, which must say both that the current home is a poor fit and that the proposed one is clearly better. It is a repair, not a refold: the survivors never change, no text is written, and nothing is marked `forced`. A move is applied by re-assembling the pre-fold graph with the fold steps adjusted, so gloss, sessions and contributions are unioned onto the new survivor exactly as for any fold. A multi-session member never goes into a single-session survivor, and a move never takes a survivor past 5 members. It runs at most 2 rounds and moves at most 8 members of a graph, series or event. Members a previous version had already placed are not reconsidered, so a repaired placement is sticky like any other. Any model error ends the repair and the fold stands. Counters: `repairChecked`, `repairMisfits`, `repairMoved`, `repairRounds`; the note gains "; regrouped K for fit" when K members moved.

Folds are sticky. Each refinement re-applies every fold the current version holds, from its `foldedConcepts` records (or, for a version written before those existed, from `foldedFrom`). A later event that extracts a folded concept again lands on its survivor, and that label is kept out of alias resolution. `reset` is the only way to undo a fold: it ignores the current version and recomputes every fold from the raw transcripts.

**Event graphs.** An event graph is folded by the same `foldToCap`, in `buildEventGraph` and in the same order as the series: assemble, identity screen, then fold (the fold writes no text, so nothing is screened again). An event is a single session, so the per-session and bridging stages are skipped and the grouping rounds use a single-session prompt; they ask for exactly the number to remove, with the same overshoot reject/trim, soft limit of 5 members per survivor, opposed-positions veto, deterministic fallback and `forced` marking. An event at or under the cap is not folded, makes no model call and is unchanged; one slightly over asks for exactly the excess. Its version note reads like the series': "Generated from N messages in the event record, ... grouped M concepts (K grouped automatically) into related themes to stay within 24; each is still listed under the theme it was grouped into", and has no such part when nothing was grouped.

Event folds are sticky on an ordinary re-run, as the series' are, with these semantics: an event's re-run (its own run again, or a series backfill that is not a reset) re-reads the event, so the new extraction is the content, and the previous version's `foldedConcepts` records only decide how it is grouped (a label folded before is folded into the same survivor again, no model call is needed for it). Concepts and contributions of the previous version are not merged in. A `reset` of the series, and a rebuild after the hidden set changed (the previous version could carry what was hidden since), start from scratch: the event is re-extracted and refolded with no memory, written as a new version, and the earlier versions stay in the history. The series is unaffected either way.

The version note says how many concepts were grouped, and how many of those the fallback made. It is shown to readers of the series, so it says "grouped" and "theme" where this page and the code say "folded" and "concept".

The per-session floor in stage 1 is 3 concepts, but with many events 3 each can exceed what the cap leaves (15 events x 3 = 45 against at most 36 slots, 1.5 x the cap), so it degrades to `floor(slots / events)` (2 at 15 events). The budgets never sum to more than the slots; later stages bring the graph down to the cap.

### REST endpoints

All under `/v1/artifacts`. The OpenAPI page at `/v1/docs` on a running server has the full request and response schemas.

| Method and path                                                  | Right             | Purpose                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /artifacts`                                                | `manageArtifacts` | Create an artifact with its first version. The response is the only one that carries the passcode.                                                                                                                                                                                                                |
| `GET /artifacts?topicId=<id>` or `?conversationId=<id>`          | `listArtifacts`   | List a container's artifacts, newest first, with the current version inlined.                                                                                                                                                                                                                                     |
| `POST /artifacts/generate`                                       | `manageArtifacts` | Claim or create a concept-graph artifact and enqueue a background job to build or refine it. Always returns 202 immediately with the artifact at `generationStatus: 'pending'` (or the already-in-flight artifact, unchanged, if one was already pending). Watch the artifact or the socket for `ready`/`failed`. |
| `GET /artifacts/passcode?topicId=<id>` or `?conversationId=<id>` | `manageArtifacts` | Read (and mint if needed) a container's artifact passcode. Authorized as a write, since it hands out read access.                                                                                                                                                                                                 |
| `GET /artifacts/{artifactId}`                                    | `getArtifact`     | One artifact at its current version.                                                                                                                                                                                                                                                                              |
| `POST /artifacts/{artifactId}/versions`                          | `manageArtifacts` | Append a version.                                                                                                                                                                                                                                                                                                 |
| `GET /artifacts/{artifactId}/versions`                           | `getArtifact`     | Paginated version history, newest first.                                                                                                                                                                                                                                                                          |
| `GET /artifacts/{artifactId}/versions/{n}`                       | `getArtifact`     | One numbered version.                                                                                                                                                                                                                                                                                             |

Every `GET` accepts `artifactPasscode` as a query parameter.

### Testing locally with a seeded event

A concept graph needs an ended event with a transcript, which normally means running a real Zoom session. `scripts/seedEvent.ts` skips that. It writes a topic, an ended conversation with `transcript` and `chat` channels, a set of participant users, and one transcript message per line straight into your local database. It does not create the artifact; you generate that from the web client afterwards, which is the part you are testing.

From the repository root, with MongoDB running:

```bash
NODE_ENV=development node --loader ts-node/esm scripts/seedEvent.ts --users 4 --owner <your-admin-username>
```

The script prints the new `topicId` and `conversationId` and the artifact page paths for each. Open the event's artifact page in the web client as an administrator and click Generate.

| Flag                   | Meaning                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--topic "<name>"`     | Topic (series) name. Default `Seeded series`.                                                                                                                |
| `--event "<name>"`     | Conversation (event) name. Default `Seeded event`.                                                                                                           |
| `--users N`            | Participant users to create. Speakers in the transcript are rotated over them. Default 4.                                                                    |
| `--transcript <path>`  | A `Speaker: text` file, one utterance per line. Default `scripts/transcripts/living-with-assistants.txt`.                                                    |
| `--generate "<brief>"` | Ask the model named by `CORE_LLM_PLATFORM` and `CORE_LLM_MODEL` to write the transcript instead of reading a file. This is the only path that calls a model. |
| `--owner <username>`   | An existing user to record as owner of the topic and event. Default: the first seeded user. Administrators can read and generate regardless of owner.        |
| `--allow-remote`       | Permit a `MONGODB_URL` that is not localhost. Without it the script refuses.                                                                                 |
| `--clean`              | Delete everything earlier seed runs created (topics, conversations, channels, messages, seeded users), then exit.                                            |

The script refuses to run with `NODE_ENV=production`. Seeded users have no password, so nobody can log in as them.

A full manual test of the flow, from seeding through generating, sharing a passcode link, and watching a regeneration arrive over the socket. Generation now runs in a background job (see "Generating a concept graph" above), so each Generate/Regenerate click returns a `pending` artifact right away; make sure a worker process is running the `generateConceptGraph` job (`yarn dev` runs both the API and its jobs) and expect a short delay before the graph itself appears, driven by the `artifact:version` socket event once the job finishes:

1. Start the API with `yarn dev` and seed an event as above.
2. Start the web client and log in as an administrator.
3. Open the event's artifact page. Expect an empty list and a Generate button, with no passcode prompt.
4. Click Generate. Expect a rendered concept graph, a version history showing version 1, and the button now offering to regenerate.
5. Copy the share link. Expect a URL carrying `artifactPasscode=`. Open it in a private browser window: the graph renders with no login and no administrator controls. Change the passcode to garbage and expect a passcode prompt, never a not-found message.
6. Keep the private window open and click Regenerate in the administrator window. Expect the private window to move to version 2 without a reload.
7. Open the topic's artifact page. Expect the event graph listed and an offer to generate a series graph. Generate it, copy its share link, and open that in the private window: only the series graph is listed there.
8. Run the script with `--clean` to remove the seeded records. Generated artifacts are left in place.
