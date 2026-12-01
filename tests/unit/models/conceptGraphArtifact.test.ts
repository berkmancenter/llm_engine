import { artifactKind } from '../../../src/models/artifact.model/registry.js'
import { CONCEPT_GRAPH_ARTIFACT } from '../../../src/models/artifact.model/conceptGraphArtifact.js'

/* Pure schema tests: the payload validator is the only thing standing between a typo and a
   graph that renders wrong for every future reader of that version, since the version
   model stores the payload as Mixed. No Mongo needed. */
const validate = (payload) => artifactKind(CONCEPT_GRAPH_ARTIFACT)!.payloadSchema.validate(payload, { convert: true })

const graph = (overrides = {}) => ({
  concepts: [
    { id: 'c1', label: 'Verifiable Credential' },
    { id: 'c2', label: 'Issuer' },
    { id: 'c3', label: 'Trust Registry' }
  ],
  contributions: [{ id: 'k1', kind: 'issued by', concepts: ['c1', 'c2'] }],
  originPrompts: [],
  ...overrides
})

describe('concept graph payload', () => {
  it('accepts a graph of concepts joined through a contribution', () => {
    const { error } = validate(graph())

    expect(error).toBeUndefined()
  })

  it('accepts a contribution joining three concepts, which a plain edge could not express', () => {
    const { error, value } = validate(
      graph({ contributions: [{ id: 'k15', kind: 'co-governs', concepts: ['c1', 'c2', 'c3'] }] })
    )

    expect(error).toBeUndefined()
    expect(value.contributions[0].concepts).toHaveLength(3)
  })

  it('accepts an empty graph, so an artifact can be created before an event fills it in', () => {
    const { error, value } = validate({})

    expect(error).toBeUndefined()
    expect(value).toEqual({ concepts: [], contributions: [], originPrompts: [] })
  })

  it('keeps a concept id and its label separate, so a rename stays one edit', () => {
    const { error, value } = validate(graph({ concepts: [{ id: 'c1', label: 'Renamed' }], contributions: [] }))

    expect(error).toBeUndefined()
    expect(value.concepts[0]).toEqual({ id: 'c1', label: 'Renamed' })
  })
})

describe('concept graph referential integrity', () => {
  it('rejects a contribution naming a concept that is not in the payload', () => {
    const { error } = validate(graph({ contributions: [{ id: 'k1', kind: 'anchors', concepts: ['c1', 'ghost'] }] }))

    expect(error?.message).toContain('Contribution k1 references unknown concept: ghost')
  })

  it('rejects an origin naming no prompt', () => {
    const { error } = validate(
      graph({ concepts: [{ id: 'c1', label: 'Orphaned', origin: 'p-missing' }], contributions: [] })
    )

    expect(error?.message).toContain('Node c1 references unknown origin prompt: p-missing')
  })

  it('resolves an origin that does exist', () => {
    const { error } = validate(
      graph({
        concepts: [{ id: 'c1', label: 'Verifiable Credential', origin: 'p1' }],
        contributions: [],
        originPrompts: [{ id: 'p1', text: 'What has to be trustworthy here?' }]
      })
    )

    expect(error).toBeUndefined()
  })

  it('rejects a duplicate id within one array', () => {
    const { error } = validate(
      graph({
        concepts: [
          { id: 'c1', label: 'One' },
          { id: 'c1', label: 'Two' }
        ],
        contributions: []
      })
    )

    expect(error?.message).toContain('Duplicate node id in graph: c1')
  })

  it('rejects an id reused across arrays, which would collide in the client id map', () => {
    const { error } = validate(
      graph({
        concepts: [{ id: 'shared', label: 'A concept' }],
        contributions: [{ id: 'shared', kind: 'relates to', concepts: ['shared'] }],
        originPrompts: []
      })
    )

    expect(error?.message).toContain('Duplicate node id in graph: shared')
  })

  it('rejects an origin prompt colliding with a concept id', () => {
    const { error } = validate(
      graph({
        concepts: [{ id: 'x', label: 'A concept' }],
        contributions: [],
        originPrompts: [{ id: 'x', text: 'A prompt' }]
      })
    )

    expect(error?.message).toContain('Duplicate node id in graph: x')
  })
})

describe('concept graph node shape', () => {
  it('requires a label on a concept and a kind on a contribution', () => {
    expect(validate(graph({ concepts: [{ id: 'c1' }], contributions: [] })).error).toBeDefined()
    expect(validate(graph({ contributions: [{ id: 'k1', concepts: ['c1'] }] })).error).toBeDefined()
  })

  it('requires a contribution to join at least one concept', () => {
    const { error } = validate(graph({ contributions: [{ id: 'k1', kind: 'floats', concepts: [] }] }))

    expect(error).toBeDefined()
  })

  it('accepts a gloss and a foldedFrom list on a concept', () => {
    const { error, value } = validate(
      graph({
        concepts: [
          { id: 'c1', label: 'Trust Registry', gloss: 'A registry participants check.', foldedFrom: ['Registry Interop'] }
        ],
        contributions: []
      })
    )

    expect(error).toBeUndefined()
    expect(value.concepts[0].gloss).toBe('A registry participants check.')
    expect(value.concepts[0].foldedFrom).toEqual(['Registry Interop'])
  })

  it('accepts optional conversationIds on a concept and sessions on the payload, and omits both fine', () => {
    const base = { concepts: [{ id: 'c1', label: 'A' }], contributions: [] }
    expect(validate(graph(base)).error).toBeUndefined()

    const { error, value } = validate(
      graph({
        concepts: [{ id: 'c1', label: 'A', conversationIds: ['conv1', 'conv2'] }],
        contributions: [],
        sessions: [
          {
            conversationId: 'conv1',
            order: 1,
            title: 'Opening',
            date: '2026-01-01T10:00:00.000Z',
            artifactId: '6750a665664156091cdf5a31'
          },
          { conversationId: 'conv2', order: 2 }
        ]
      })
    )

    expect(error).toBeUndefined()
    expect(value.concepts[0].conversationIds).toEqual(['conv1', 'conv2'])
    expect(value.sessions).toHaveLength(2)
    expect(value.sessions[0].artifactId).toBe('6750a665664156091cdf5a31')
    expect(value.sessions[1].artifactId).toBeUndefined()
  })

  it('rejects a malformed session, and any identifying key on one', () => {
    const withSession = (session) => validate(graph({ concepts: [], contributions: [], sessions: [session] })).error
    expect(withSession({ order: 1 })).toBeDefined()
    expect(withSession({ conversationId: 'c', order: 0 })).toBeDefined()
    expect(withSession({ conversationId: 'c', order: 1, date: 'yesterday' })).toBeDefined()
    expect(withSession({ conversationId: 'c', order: 1, pseudonym: 'Bold Aardvark' })).toBeDefined()
    expect(withSession({ conversationId: 'c', order: 1, artifactId: 42 })).toBeDefined()
  })

  it('accepts optional provenance on any node kind', () => {
    const { error } = validate({
      concepts: [
        {
          id: 'c1',
          label: 'Trust Registry',
          provenance: {
            conversationId: '6733fe79ca20209f1fa02168',
            messageId: '6750a665664156091cdf5a31',
            pseudonym: 'Bold Aardvark'
          }
        }
      ],
      contributions: [{ id: 'k1', kind: 'raised in', concepts: ['c1'], provenance: { messageId: 'm2' } }],
      originPrompts: [{ id: 'p1', text: 'A prompt', provenance: { messageId: 'm3' } }]
    })

    expect(error).toBeUndefined()
  })

  it('rejects an unknown field, so a client typo is a 400 rather than dead data', () => {
    const { error } = validate(graph({ concepts: [{ id: 'c1', label: 'One', colour: 'blue' }], contributions: [] }))

    expect(error?.message).toContain('colour')
  })

  it('rejects a concept referencing another concept directly, which the model routes through a contribution', () => {
    const { error } = validate(graph({ concepts: [{ id: 'c1', label: 'One', concepts: ['c2'] }], contributions: [] }))

    expect(error).toBeDefined()
  })
})

describe('folded concepts on a concept graph payload', () => {
  const folded = (overrides = {}) => ({
    id: 'c-revocation',
    label: 'Revocation Latency',
    foldedInto: 'c1',
    gloss: 'How quickly revocation takes effect.',
    conversationIds: ['conv1'],
    contributions: ['k1'],
    ...overrides
  })

  it('accepts a payload without foldedConcepts, as every version written before them is', () => {
    const { error, value } = validate(graph())

    expect(error).toBeUndefined()
    expect(value).not.toHaveProperty('foldedConcepts')
  })

  it('accepts a folded concept record, with and without its optional fields', () => {
    expect(validate(graph({ foldedConcepts: [folded({ forced: true })] })).error).toBeUndefined()
    expect(validate(graph({ foldedConcepts: [{ id: 'c-x', label: 'X', foldedInto: 'c3' }] })).error).toBeUndefined()
  })

  it('has no size limit of its own: the cap belongs to the series refinement, not the schema', () => {
    const concepts = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, label: `Concept ${i}` }))
    const foldedConcepts = Array.from({ length: 40 }, (_, i) => ({ id: `f${i}`, label: `Folded ${i}`, foldedInto: 'c0' }))

    expect(validate({ concepts, contributions: [], originPrompts: [], foldedConcepts }).error).toBeUndefined()
  })

  it('rejects provenance, or any identifying key, on a folded concept', () => {
    for (const extra of [{ provenance: { messageId: 'm1' } }, { messageId: 'm1' }, { pseudonym: 'Bold Aardvark' }]) {
      expect(validate(graph({ foldedConcepts: [folded(extra)] })).error).toBeDefined()
    }
  })

  it('requires an id, a label and the concept it was folded into', () => {
    for (const key of ['id', 'label', 'foldedInto']) {
      const record = folded()
      delete record[key]
      expect(validate(graph({ foldedConcepts: [record] })).error).toBeDefined()
    }
  })

  it('rejects a folded concept id that collides with any other node', () => {
    for (const id of ['c2', 'k1', 'c-revocation']) {
      const foldedConcepts = id === 'c-revocation' ? [folded(), folded({ label: 'Other' })] : [folded({ id })]
      const { error } = validate(graph({ foldedConcepts }))
      expect(error?.message).toMatch(/Duplicate node id/)
    }
  })

  it('rejects a fold into a concept that is not on the surface', () => {
    const { error } = validate(graph({ foldedConcepts: [folded({ foldedInto: 'c-missing' })] }))

    expect(error?.message).toMatch(/folded into unknown concept/)
  })

  it('rejects a folded concept listing a contribution that does not exist', () => {
    const { error } = validate(graph({ foldedConcepts: [folded({ contributions: ['k-missing'] })] }))

    expect(error?.message).toMatch(/unknown contribution/)
  })

  it('rejects a label that is both drawn and folded', () => {
    const { error } = validate(graph({ foldedConcepts: [folded({ label: 'trust registry' })] }))

    expect(error?.message).toMatch(/same label as a concept/)
  })
})
