import { assembleGraph, ExtractionResult } from '../../../../src/services/conceptGraph/assemble.js'
import { payloadToExtraction } from '../../../../src/services/conceptGraph/topicGraph.js'
import { artifactKind } from '../../../../src/models/artifact.model/registry.js'
import { CONCEPT_GRAPH_ARTIFACT } from '../../../../src/models/artifact.model/conceptGraphArtifact.js'

const safety = { sourceTexts: [], knownIdentities: ['Rosa Klein', 'Bold Aardvark'] }

const result = (overrides: Partial<ExtractionResult> = {}): ExtractionResult => ({
  concepts: [{ label: 'Trust Registry' }, { label: 'Verifier' }],
  contributions: [{ kind: 'checked by', concepts: ['Trust Registry', 'Verifier'], statement: 'A registry needs checking.' }],
  originPrompts: [],
  ...overrides
})

describe('assembly', () => {
  it('assigns ids the model never saw and resolves references to them', () => {
    const { payload } = assembleGraph([result()], safety)

    expect(payload.concepts.map((c) => c.label)).toEqual(['Trust Registry', 'Verifier'])
    expect(payload.contributions[0].concepts).toEqual(payload.concepts.map((c) => c.id))
  })

  it('produces a payload the artifact validator accepts', () => {
    /* The point of assembling in code: the backend validator should be a backstop that
       never fires, not a live failure mode for the job. */
    const { payload } = assembleGraph([result()], safety)

    const { error } = artifactKind(CONCEPT_GRAPH_ARTIFACT)!.payloadSchema.validate(payload)

    expect(error).toBeUndefined()
  })

  it('drops a contribution naming a concept that did not survive, rather than reconnecting it', () => {
    const { payload, report } = assembleGraph(
      [result({ contributions: [{ kind: 'points at', concepts: ['Trust Registry', 'Never Mentioned'] }] })],
      safety
    )

    expect(payload.contributions).toHaveLength(0)
    expect(report.droppedContributions).toBe(1)
  })

  it('keeps a settled claim when a concept a relink pass added to it does not survive', () => {
    // Losing an added concept must not delete a claim because of something said sessions later.
    const { payload, report } = assembleGraph(
      [
        result({
          concepts: [{ label: 'Trust Registry' }, { label: 'Verifier' }, { label: 'Rosa Klein' }],
          contributions: [
            {
              kind: 'checked by',
              concepts: ['Trust Registry', 'Verifier', 'Rosa Klein'],
              extendedWith: ['Rosa Klein'],
              statement: 'A registry needs checking.'
            }
          ]
        })
      ],
      safety
    )

    expect(payload.contributions).toHaveLength(1)
    expect(payload.contributions[0].concepts).toEqual(payload.concepts.map((c) => c.id))
    expect(payload.concepts.map((c) => c.label)).toEqual(['Trust Registry', 'Verifier'])
    expect(report.droppedContributions).toBe(0)
  })

  it('still drops a claim when one of its original concepts does not survive', () => {
    const { payload } = assembleGraph(
      [
        result({
          concepts: [{ label: 'Rosa Klein' }, { label: 'Verifier' }, { label: 'Revocation' }],
          contributions: [
            { kind: 'checked by', concepts: ['Rosa Klein', 'Verifier', 'Revocation'], extendedWith: ['Revocation'] }
          ]
        })
      ],
      safety
    )

    expect(payload.contributions).toHaveLength(0)
  })

  it('keeps the id a stored claim was read back with, even once it has been extended', () => {
    const { payload } = assembleGraph(
      [
        result({
          concepts: [{ label: 'Trust Registry' }, { label: 'Verifier' }, { label: 'Revocation' }],
          contributions: [
            {
              id: 'k-checked-by-abc123',
              kind: 'checked by',
              concepts: ['Trust Registry', 'Verifier', 'Revocation'],
              extendedWith: ['Revocation']
            }
          ]
        })
      ],
      safety
    )

    expect(payload.contributions[0].id).toBe('k-checked-by-abc123')
    expect(payload.contributions[0].concepts).toHaveLength(3)
  })

  it('merges the same concept across chunks instead of drawing it twice', () => {
    const { payload, report } = assembleGraph(
      [
        result(),
        result({
          concepts: [{ label: 'trust registries' }, { label: 'Revocation' }],
          contributions: [{ kind: 'listed in', concepts: ['trust registries', 'Revocation'] }]
        })
      ],
      safety
    )

    expect(payload.concepts.filter((c) => /registr/i.test(c.label))).toHaveLength(1)
    expect(report.mergedConcepts).toBeGreaterThan(0)
  })

  it('keeps the first spelling as the display label when chunks disagree', () => {
    const { payload } = assembleGraph(
      [
        result(),
        result({
          concepts: [{ label: 'trust registries' }],
          contributions: [{ kind: 'checked by', concepts: ['trust registries', 'Verifier'] }]
        })
      ],
      safety
    )

    expect(payload.concepts.find((c) => /registr/i.test(c.label))!.label).toBe('Trust Registry')
  })

  it('collapses the same relationship reported by two chunks into one edge', () => {
    const { payload } = assembleGraph([result(), result()], safety)

    expect(payload.contributions).toHaveLength(1)
  })

  it('preserves a contribution joining three concepts', () => {
    const { payload } = assembleGraph(
      [
        result({
          concepts: [{ label: 'Issuer' }, { label: 'Verifier' }, { label: 'Trust Registry' }],
          contributions: [{ kind: 'co-governs', concepts: ['Issuer', 'Verifier', 'Trust Registry'] }]
        })
      ],
      safety
    )

    expect(payload.contributions[0].concepts).toHaveLength(3)
  })

  it('drops a concept nothing relates to', () => {
    const { payload } = assembleGraph(
      [result({ concepts: [{ label: 'Trust Registry' }, { label: 'Verifier' }, { label: 'Orphan' }] })],
      safety
    )

    expect(payload.concepts.map((c) => c.label)).not.toContain('Orphan')
  })

  it('keeps a poll-derived origin prompt even when nothing references it yet', () => {
    /* Unlike an organic origin prompt, which only means anything once a contribution says
       it came out of it, a poll names a real thing the room did — it survives on its own. */
    const pollRefs = new Map([['p1', 'poll-1']])

    const { payload, report } = assembleGraph(
      [result({ originPrompts: [{ text: 'Does the trust registry model scale?', sourceRefs: ['p1'] }] })],
      safety,
      { pollRefs }
    )

    expect(payload.originPrompts).toHaveLength(1)
    expect(report.droppedOriginPrompts).toBe(0)
  })

  it('dedupes a poll-seeded origin prompt against the model paraphrasing the same poll', () => {
    /* The seeded prompt (exact question text, processed first) and the model's own
       extraction of the same poll (a light paraphrase) canonicalize to different text, so
       only a pollId-based dedup catches the duplicate. */
    const pollRefs = new Map([['p1', 'poll-1']])

    const { payload, report } = assembleGraph(
      [
        result({
          originPrompts: [{ text: 'Does the trust registry model scale?', sourceRefs: ['p1'] }]
        }),
        result({
          originPrompts: [{ text: 'Will the trust registry model be able to scale up?', sourceRefs: ['p1'] }]
        })
      ],
      safety,
      { pollRefs }
    )

    expect(payload.originPrompts).toHaveLength(1)
    expect(payload.originPrompts[0].text).toBe('Does the trust registry model scale?')
    expect(report.droppedOriginPrompts).toBe(0)
  })

  it('dedupes a poll-seeded origin prompt carrying provenance directly, the backfill path', () => {
    const pollRefs = new Map([['p1', 'poll-1']])

    const { payload } = assembleGraph(
      [
        result({
          originPrompts: [{ text: 'Does the trust registry model scale?', provenance: { pollId: 'poll-1' } }]
        }),
        result({
          originPrompts: [{ text: 'Will the trust registry model be able to scale up?', sourceRefs: ['p1'] }]
        })
      ],
      safety,
      { pollRefs }
    )

    expect(payload.originPrompts).toHaveLength(1)
  })

  it('still drops an organic origin prompt nothing references', () => {
    const { payload, report } = assembleGraph(
      [result({ originPrompts: [{ text: 'What has to be trustworthy here?' }] })],
      safety
    )

    expect(payload.originPrompts).toHaveLength(0)
    expect(report.droppedOriginPrompts).toBe(1)
  })
})

describe('assembly enforces the attribution rule', () => {
  it('strips an unsafe statement but keeps the relationship it describes', () => {
    const { payload, report } = assembleGraph(
      [
        result({
          contributions: [
            {
              kind: 'checked by',
              concepts: ['Trust Registry', 'Verifier'],
              statement: 'Rosa Klein said registries are pointless.'
            }
          ]
        })
      ],
      safety
    )

    expect(payload.contributions).toHaveLength(1)
    expect(payload.contributions[0].statement).toBeUndefined()
    expect(report.droppedStatements).toBe(1)
  })

  it('drops a concept whose own label names someone, and everything touching it', () => {
    const { payload, report } = assembleGraph(
      [
        result({
          concepts: [{ label: 'Rosa Klein' }, { label: 'Verifier' }],
          contributions: [{ kind: 'proposed by', concepts: ['Rosa Klein', 'Verifier'] }]
        })
      ],
      safety
    )

    expect(payload.concepts).toHaveLength(0)
    expect(payload.contributions).toHaveLength(0)
    expect(report.droppedConcepts).toBeGreaterThan(0)
  })

  it('drops an origin prompt that names someone', () => {
    const { payload, report } = assembleGraph(
      [
        result({
          originPrompts: [{ text: 'What did Rosa Klein mean by that?' }],
          contributions: [
            {
              kind: 'checked by',
              concepts: ['Trust Registry', 'Verifier'],
              originPrompt: 'What did Rosa Klein mean by that?'
            }
          ]
        })
      ],
      safety
    )

    expect(payload.originPrompts).toHaveLength(0)
    expect(payload.contributions[0].origin).toBeUndefined()
    expect(report.droppedOriginPrompts).toBeGreaterThan(0)
  })

  it('drops a poll-derived origin prompt naming someone, the same as any other', () => {
    /* A poll built with allowNewChoices lets a participant type a novel choice — the one
       free-text risk in the whole poll data model. Nothing poll-specific has to catch it:
       a poll question flows in as ordinary origin-prompt text, so the existing screen
       already applies with no special-casing. */
    const { payload, report } = assembleGraph(
      [result({ originPrompts: [{ text: 'Should Rosa Klein chair the working group?', sourceRefs: ['p1'] }] })],
      safety
    )

    expect(payload.originPrompts).toHaveLength(0)
    expect(report.droppedOriginPrompts).toBeGreaterThan(0)
  })

  it('keeps a clean origin prompt and links it', () => {
    const { payload } = assembleGraph(
      [
        result({
          originPrompts: [{ text: 'What has to be trustworthy here?' }],
          contributions: [
            {
              kind: 'checked by',
              concepts: ['Trust Registry', 'Verifier'],
              originPrompt: 'What has to be trustworthy here?'
            }
          ]
        })
      ],
      safety
    )

    expect(payload.originPrompts).toHaveLength(1)
    expect(payload.contributions[0].origin).toBe(payload.originPrompts[0].id)
  })
})

describe('provenance', () => {
  it('resolves a cited tag to the message it names', () => {
    const refs = new Map([['m4', '6750a665664156091cdf5a31']])

    const { payload } = assembleGraph(
      [result({ contributions: [{ kind: 'checked by', concepts: ['Trust Registry', 'Verifier'], sourceRefs: ['m4'] }] })],
      safety,
      { conversationId: 'conv1', sourceRefs: refs }
    )

    expect(payload.contributions[0].provenance).toEqual({
      conversationId: 'conv1',
      messageId: '6750a665664156091cdf5a31'
    })
  })

  it('ignores a tag naming no real message rather than storing a dangling reference', () => {
    const { payload } = assembleGraph(
      [result({ contributions: [{ kind: 'checked by', concepts: ['Trust Registry', 'Verifier'], sourceRefs: ['m99'] }] })],
      safety,
      { conversationId: 'conv1', sourceRefs: new Map() }
    )

    expect(payload.contributions[0].provenance).toEqual({ conversationId: 'conv1' })
  })

  it('resolves a cited poll tag to pollId rather than messageId', () => {
    const pollRefs = new Map([['p1', '6750a665664156091cdf5a99']])

    const { payload } = assembleGraph(
      [result({ originPrompts: [{ text: 'Does the trust registry model scale?', sourceRefs: ['p1'] }] })],
      safety,
      { conversationId: 'conv1', pollRefs }
    )

    expect(payload.originPrompts[0].provenance).toEqual({
      conversationId: 'conv1',
      pollId: '6750a665664156091cdf5a99'
    })
  })

  it('records no pseudonym, since the graph is unattributed by construction', () => {
    const { payload } = assembleGraph([result()], safety, { conversationId: 'conv1' })

    for (const node of [...payload.concepts, ...payload.contributions]) {
      expect(node.provenance).not.toHaveProperty('pseudonym')
    }
  })
})

describe('gloss', () => {
  it('carries a concept’s gloss through, which used to be silently dropped', () => {
    const { payload } = assembleGraph(
      [result({ concepts: [{ label: 'Trust Registry', gloss: 'A registry participants check.' }, { label: 'Verifier' }] })],
      safety
    )

    expect(payload.concepts.find((c) => c.label === 'Trust Registry')?.gloss).toBe('A registry participants check.')
  })

  it('drops a gloss that names someone the conversation knows, keeping the concept', () => {
    const { payload, report } = assembleGraph(
      [
        result({
          concepts: [{ label: 'Trust Registry', gloss: 'An idea Rosa Klein raised.' }, { label: 'Verifier' }]
        })
      ],
      safety
    )

    const registry = payload.concepts.find((c) => c.label === 'Trust Registry')
    expect(registry?.gloss).toBeUndefined()
    expect(registry).toBeDefined()
    expect(report.droppedGlosses).toBe(1)
  })
})

describe('folding, for a graph that has outgrown CONCEPT_CAP', () => {
  const across = [
    result({
      concepts: [
        { label: 'Trust Registry', gloss: 'A registry participants check credentials against.' },
        { label: 'Verifier' }
      ],
      contributions: [{ kind: 'checked by', concepts: ['Trust Registry', 'Verifier'] }]
    }),
    result({
      concepts: [{ label: 'Revocation Latency', gloss: 'How quickly revocation takes effect.' }, { label: 'Verifier' }],
      contributions: [{ kind: 'slows', concepts: ['Revocation Latency', 'Verifier'] }]
    })
  ]

  it('folds a candidate into its survivor and re-points its contributions', () => {
    const { payload, report } = assembleGraph(across, safety, { foldedGroups: [['Trust Registry', 'Revocation Latency']] })

    expect(payload.concepts.map((c) => c.label).sort()).toEqual(['Trust Registry', 'Verifier'])
    expect(report.foldedConcepts).toBe(1)
    // 'Verifier' itself is repeated across both chunks — an ordinary merge, unrelated to the
    // fold, tallied separately from it on purpose (see AssemblyReport.foldedConcepts).
    expect(report.mergedConcepts).toBe(1)

    const registry = payload.concepts.find((c) => c.label === 'Trust Registry')!
    expect(payload.contributions.filter((k) => k.concepts.includes(registry.id))).toHaveLength(2)
  })

  it('records the folded label and appends its gloss, rather than discarding them', () => {
    const { payload } = assembleGraph(across, safety, { foldedGroups: [['Trust Registry', 'Revocation Latency']] })

    const registry = payload.concepts.find((c) => c.label === 'Trust Registry')!
    expect(registry.foldedFrom).toEqual(['Revocation Latency'])
    expect(registry.gloss).toBe('A registry participants check credentials against. How quickly revocation takes effect.')
  })

  it('gets the same result whichever of the pair the extraction list happens to list first', () => {
    /* payloadToExtraction hands assembleGraph one flattened list with no guaranteed order —
       the survivor's own gloss and provenance must win regardless of which entry this loop
       reaches first. */
    const reversed = [...across].reverse()
    const { payload } = assembleGraph(reversed, safety, { foldedGroups: [['Trust Registry', 'Revocation Latency']] })

    const registry = payload.concepts.find((c) => c.label === 'Trust Registry')!
    expect(registry.foldedFrom).toEqual(['Revocation Latency'])
    expect(registry.gloss).toBe('A registry participants check credentials against. How quickly revocation takes effect.')
  })

  it('collapses a contribution to nothing when folding leaves it with a single, self-joined concept', () => {
    // The two concepts a contribution already joined are exactly the ones a fold now unifies.
    const { payload, report } = assembleGraph(
      [
        result({
          concepts: [{ label: 'Trust Registry' }, { label: 'Registry Interop' }],
          contributions: [{ kind: 'relates to', concepts: ['Trust Registry', 'Registry Interop'] }]
        })
      ],
      safety,
      { foldedGroups: [['Trust Registry', 'Registry Interop']] }
    )

    // Kept as before: dropped, statement and all, but counted as a collapse so the loss shows.
    expect(payload.contributions).toHaveLength(0)
    expect(report.droppedContributions).toBe(1)
    expect(report.collapsedContributions).toBe(1)
  })

  it('counts a contribution a fold turns into a duplicate edge, and the statement it takes', () => {
    const { payload, report } = assembleGraph(
      [
        result({
          concepts: [{ label: 'Trust Registry' }, { label: 'Ledger' }, { label: 'Verifier' }],
          contributions: [
            { kind: 'checked by', concepts: ['Trust Registry', 'Verifier'], statement: 'One.' },
            { kind: 'checked by', concepts: ['Ledger', 'Verifier'], statement: 'Two.' }
          ]
        })
      ],
      safety,
      { foldedGroups: [['Trust Registry', 'Ledger']] }
    )

    expect(payload.contributions).toHaveLength(1)
    expect(report.duplicateContributions).toBe(1)
    expect(report.collapsedStatements).toBe(1)
    // The dropped contribution is not referenced by the record.
    expect(payload.foldedConcepts![0].contributions).toBeUndefined()
  })

  it('writes a record for each folded member, pointing at its survivor', () => {
    const { payload } = assembleGraph(across, safety, {
      conversationId: 'conv1',
      foldedGroups: [['Trust Registry', 'Revocation Latency']]
    })

    const registry = payload.concepts.find((c) => c.label === 'Trust Registry')!
    const slows = payload.contributions.find((k) => k.kind === 'slows')!
    expect(payload.foldedConcepts).toEqual([
      {
        id: 'c-revocation-latency',
        label: 'Revocation Latency',
        foldedInto: registry.id,
        gloss: 'How quickly revocation takes effect.',
        conversationIds: ['conv1'],
        contributions: [slows.id]
      }
    ])
    expect(artifactKind(CONCEPT_GRAPH_ARTIFACT)!.payloadSchema.validate(payload).error).toBeUndefined()
  })

  it('marks folds made with `forced` as the fallback’s', () => {
    const { payload, report } = assembleGraph(across, safety, {
      foldedGroups: [['Trust Registry', 'Revocation Latency']],
      forced: true
    })

    expect(payload.foldedConcepts![0].forced).toBe(true)
    expect(report.forcedFolds).toBe(1)
  })

  it('keeps nested fold history when a survivor is itself folded later', () => {
    // First version: Revocation Latency folded into Trust Registry.
    const first = assembleGraph(
      [
        result({
          concepts: [
            { label: 'Trust Registry', gloss: 'Registry meaning.' },
            { label: 'Revocation Latency', gloss: 'Latency meaning.' },
            { label: 'Governance', gloss: 'Governance meaning.' },
            { label: 'Verifier' }
          ],
          contributions: [
            { kind: 'checked by', concepts: ['Trust Registry', 'Verifier'] },
            { kind: 'slows', concepts: ['Revocation Latency', 'Verifier'] },
            { kind: 'oversees', concepts: ['Governance', 'Verifier'] }
          ]
        })
      ],
      safety,
      { foldedGroups: [['Trust Registry', 'Revocation Latency']] }
    ).payload

    // Second version: Trust Registry itself folded into Governance.
    const { payload } = assembleGraph([payloadToExtraction(first)], safety, {
      foldedGroups: [['Governance', 'Trust Registry']]
    })

    const governance = payload.concepts.find((c) => c.label === 'Governance')!
    expect(payload.concepts.map((c) => c.label).sort()).toEqual(['Governance', 'Verifier'])
    expect(governance.foldedFrom).toEqual(expect.arrayContaining(['Trust Registry', 'Revocation Latency']))
    // Flat: both records point straight at the surface concept.
    const records = Object.fromEntries(payload.foldedConcepts!.map((f) => [f.label, f]))
    expect(records['Trust Registry'].foldedInto).toBe(governance.id)
    expect(records['Revocation Latency'].foldedInto).toBe(governance.id)
    // Each keeps its own gloss and its own contributions, not the other's.
    expect(records['Trust Registry'].gloss).toBe('Registry meaning.')
    expect(records['Revocation Latency'].gloss).toBe('Latency meaning.')
    const slows = payload.contributions.find((k) => k.kind === 'slows')!
    const checked = payload.contributions.find((k) => k.kind === 'checked by')!
    expect(records['Revocation Latency'].contributions).toEqual([slows.id])
    expect(records['Trust Registry'].contributions).toEqual([checked.id])
    expect(artifactKind(CONCEPT_GRAPH_ARTIFACT)!.payloadSchema.validate(payload).error).toBeUndefined()
  })

  it('re-folds a concept a later event extracts again into its stored survivor, without counting a new fold', () => {
    const first = assembleGraph(across, safety, { foldedGroups: [['Trust Registry', 'Revocation Latency']] }).payload
    const later = result({
      concepts: [{ label: 'Revocation Latency', gloss: 'A new wording.' }, { label: 'Wallet' }],
      contributions: [{ kind: 'delays', concepts: ['Revocation Latency', 'Wallet'] }]
    })

    const { payload, report } = assembleGraph([payloadToExtraction(first), later], safety)

    const registry = payload.concepts.find((c) => c.label === 'Trust Registry')!
    expect(payload.concepts.map((c) => c.label)).not.toContain('Revocation Latency')
    expect(report.foldedConcepts).toBe(0)
    const record = payload.foldedConcepts!.find((f) => f.label === 'Revocation Latency')!
    expect(record.foldedInto).toBe(registry.id)
    // The stored record's gloss wins; the new contribution is listed against it.
    expect(record.gloss).toBe('How quickly revocation takes effect.')
    const delays = payload.contributions.find((k) => k.kind === 'delays')!
    expect(delays.concepts).toContain(registry.id)
    expect(record.contributions).toContain(delays.id)
  })

  it('re-folds against foldedFrom alone, for a version written before fold records existed', () => {
    const legacy = result({
      concepts: [{ label: 'Trust Registry', foldedFrom: ['Revocation Latency'] }, { label: 'Verifier' }]
    })
    const later = result({
      concepts: [{ label: 'Revocation Latency' }, { label: 'Wallet' }],
      contributions: [{ kind: 'delays', concepts: ['Revocation Latency', 'Wallet'] }]
    })

    const { payload, report } = assembleGraph([legacy, later], safety)

    expect(payload.concepts.map((c) => c.label)).not.toContain('Revocation Latency')
    expect(report.foldedConcepts).toBe(0)
    expect(payload.foldedConcepts!.map((f) => f.label)).toEqual(['Revocation Latency'])
  })

  it('keeps a folded-in concept’s gloss recorded across a later refinement that folds nothing new', () => {
    // Simulates a second refineTopicGraph run reading a payload that already carries a fold.
    const already = result({
      concepts: [
        { label: 'Trust Registry', gloss: 'Base meaning.', foldedFrom: ['Revocation Latency'] },
        { label: 'Verifier' }
      ]
    })
    const { payload } = assembleGraph([already], safety)

    const registry = payload.concepts.find((c) => c.label === 'Trust Registry')!
    expect(registry.foldedFrom).toEqual(['Revocation Latency'])
    expect(registry.gloss).toBe('Base meaning.')
  })

  it('carries a survivor’s own foldedFrom history onto the node even when a member’s placeholder claimed the slot first', () => {
    // Revocation Latency (a member) is processed before Trust Registry (the survivor), so a
    // placeholder exists by the time Trust Registry's own entry arrives to claim it. Its own
    // carried foldedFrom (from an earlier stored graph) must survive that claim, alongside
    // whatever this pass's own fold adds.
    const { payload } = assembleGraph(
      [
        result({
          concepts: [
            { label: 'Revocation Latency' },
            { label: 'Trust Registry', foldedFrom: ['Older Fold'] },
            { label: 'Verifier' }
          ],
          contributions: [{ kind: 'checked by', concepts: ['Trust Registry', 'Verifier'] }]
        })
      ],
      safety,
      { foldedGroups: [['Trust Registry', 'Revocation Latency']] }
    )

    const registry = payload.concepts.find((c) => c.label === 'Trust Registry')!
    expect(registry.foldedFrom).toEqual(expect.arrayContaining(['Older Fold', 'Revocation Latency']))
  })

  it(
    'drops an unsafe fold member instead of letting it reach the survivor once a ' +
      'placeholder for the slot already exists',
    () => {
      // Revocation Latency is folded away first and creates the placeholder; Rosa Klein is
      // folded away second, once that placeholder already exists. Before the fix, checkStatement
      // only ran while creating the placeholder, so the second member's unsafe label skipped the
      // check entirely and still ended up in foldedFrom. Verifier is kept separate from the fold
      // group so the contribution below has two genuinely distinct endpoints.
      const { payload, report } = assembleGraph(
        [
          result({
            concepts: [
              { label: 'Revocation Latency' },
              { label: 'Rosa Klein' },
              { label: 'Trust Registry' },
              { label: 'Verifier' }
            ],
            contributions: [{ kind: 'checked by', concepts: ['Trust Registry', 'Verifier'] }]
          })
        ],
        safety,
        { foldedGroups: [['Trust Registry', 'Revocation Latency', 'Rosa Klein']] }
      )

      const registry = payload.concepts.find((c) => c.label === 'Trust Registry')!
      expect(registry.foldedFrom ?? []).not.toContain('Rosa Klein')
      expect(report.droppedConcepts).toBeGreaterThan(0)
    }
  )

  it(
    'keeps the first fold group’s claim on a label two proposed groups both name, ' +
      'rather than letting the second silently override it',
    () => {
      const { payload } = assembleGraph(
        [
          result({
            concepts: [
              { label: 'Trust Registry' },
              { label: 'Ledger' },
              { label: 'Revocation Latency' },
              { label: 'Verifier' }
            ],
            contributions: [
              { kind: 'checked by', concepts: ['Trust Registry', 'Verifier'] },
              { kind: 'relates to', concepts: ['Ledger', 'Verifier'] }
            ]
          })
        ],
        safety,
        {
          foldedGroups: [
            ['Trust Registry', 'Revocation Latency'],
            ['Ledger', 'Revocation Latency']
          ]
        }
      )

      const registry = payload.concepts.find((c) => c.label === 'Trust Registry')
      const ledger = payload.concepts.find((c) => c.label === 'Ledger')
      expect(registry?.foldedFrom).toEqual(['Revocation Latency'])
      expect(ledger?.foldedFrom ?? []).not.toContain('Revocation Latency')
    }
  )
})

describe('contributions naming a single concept', () => {
  it('keeps a contribution that only ever named one concept, per the artifact schema', () => {
    const { payload, report } = assembleGraph(
      [
        result({ concepts: [{ label: 'Trust Registry' }], contributions: [{ kind: 'notes', concepts: ['Trust Registry'] }] })
      ],
      safety
    )

    expect(payload.contributions).toHaveLength(1)
    expect(payload.contributions[0].concepts).toEqual([payload.concepts[0].id])
    expect(report.droppedContributions).toBe(0)
  })
})

describe('sessions a concept came up in', () => {
  const concept = (label: string, conversationId?: string, extra = {}) => ({
    label,
    ...(conversationId && { provenance: { conversationId } }),
    ...extra
  })
  const one = (concepts: ExtractionResult['concepts'], contribConcepts = ['Trust Registry', 'Verifier']) =>
    result({ concepts, contributions: [{ kind: 'checked by', concepts: contribConcepts }] })
  const registryOf = (payload) => payload.concepts.find((c) => c.label === 'Trust Registry')

  it('seeds conversationIds from the session being assembled, and stamps every node kind', () => {
    const { payload } = assembleGraph(
      [
        result({
          originPrompts: [{ text: 'What matters?' }],
          contributions: [{ kind: 'k', concepts: ['Trust Registry', 'Verifier'], originPrompt: 'What matters?' }]
        })
      ],
      safety,
      { conversationId: 'conv2' }
    )

    expect(payload.concepts.every((c) => c.conversationIds?.join() === 'conv2')).toBe(true)
    expect(payload.concepts.every((c) => c.provenance?.conversationId === 'conv2')).toBe(true)
    expect(payload.contributions[0].provenance).toEqual({ conversationId: 'conv2' })
    expect(payload.originPrompts[0].provenance).toEqual({ conversationId: 'conv2' })
  })

  it('never overwrites carried provenance with the session being assembled', () => {
    const { payload } = assembleGraph(
      [
        one([concept('Trust Registry', 'conv1'), concept('Verifier', 'conv1')]),
        { concepts: [], contributions: [], originPrompts: [{ text: 'Old?', provenance: { conversationId: 'conv1' } }] }
      ],
      safety,
      { conversationId: 'conv2' }
    )

    expect(registryOf(payload).provenance).toEqual({ conversationId: 'conv1' })
    expect(registryOf(payload).conversationIds).toEqual(['conv1'])
  })

  it('unions the sessions of a same-label merge, keeping the first as the origin', () => {
    const { payload } = assembleGraph(
      [
        one([concept('Trust Registry', 'conv1'), concept('Verifier', 'conv1')]),
        one([concept('trust registries', 'conv2', {}), concept('Verifier', 'conv1')]),
        one([concept('Trust Registry', 'conv1', { conversationIds: ['conv3', 'conv1'] }), concept('Verifier', 'conv1')])
      ],
      safety
    )

    expect(registryOf(payload).provenance?.conversationId).toBe('conv1')
    expect(registryOf(payload).conversationIds).toEqual(['conv1', 'conv2', 'conv3'])
  })

  it('starts a stored concept with no conversationIds from its origin session', () => {
    const { payload } = assembleGraph([one([concept('Trust Registry', 'conv1'), concept('Verifier')])], safety)

    expect(registryOf(payload).conversationIds).toEqual(['conv1'])
  })

  it('leaves conversationIds off a concept with no session information at all', () => {
    const { payload } = assembleGraph([result()], safety)

    expect(payload.concepts[0].conversationIds).toBeUndefined()
  })

  it('has a fold survivor union the folded concept’s sessions, whichever is listed first', () => {
    const survivor = concept('Trust Registry', 'conv1')
    const member = concept('Revocation Latency', 'conv2')
    const verifier = concept('Verifier', 'conv1')
    for (const concepts of [
      [survivor, member, verifier],
      [member, survivor, verifier]
    ]) {
      const { payload } = assembleGraph(
        [
          one(concepts),
          { concepts: [], contributions: [{ kind: 'k', concepts: ['Revocation Latency', 'Verifier'] }], originPrompts: [] }
        ],
        safety,
        { foldedGroups: [['Trust Registry', 'Revocation Latency']] }
      )

      expect(payload.concepts.find((c) => c.label === 'Revocation Latency')).toBeUndefined()
      expect(registryOf(payload).provenance?.conversationId).toBe('conv1')
      expect(registryOf(payload).conversationIds).toEqual(['conv1', 'conv2'])
    }
  })

  it('produces a payload the artifact validator accepts', () => {
    const { payload } = assembleGraph([result()], safety, { conversationId: 'conv1' })

    expect(artifactKind(CONCEPT_GRAPH_ARTIFACT)!.payloadSchema.validate(payload).error).toBeUndefined()
  })
})
