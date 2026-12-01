import path from 'path'
import type { FrozenExtraction } from '../../../../src/services/conceptGraph/index.js'

/* index.ts is type-only here; the helpers under test import nothing at runtime. */
const { parseFrozenExtraction, describeFrozenExtraction, serializeFrozenExtraction } = await import(
  path.resolve(process.cwd(), 'src/services/conceptGraph/frozenExtraction.ts')
)

const sample = (): FrozenExtraction => ({
  version: 1,
  results: [
    {
      concepts: [
        { label: 'Fake A', provenance: { conversationId: 'c1' } },
        { label: 'Fake B', provenance: { conversationId: 'c2' } }
      ],
      contributions: [
        { kind: 'relates', concepts: ['Fake A', 'Fake B'], statement: 'fake', provenance: { conversationId: 'c1' } }
      ],
      originPrompts: []
    }
  ],
  texts: ['fake text'],
  sourceMessages: [{ _id: 'm1' }],
  aliases: [['Fake A', 'Fake A2']]
})

describe('frozen extraction files', () => {
  it('round-trips through serialize and parse', () => {
    expect(parseFrozenExtraction(serializeFrozenExtraction(sample()))).toEqual(sample())
  })

  it('describes a frozen extraction with counts only', () => {
    expect(describeFrozenExtraction(sample())).toEqual({
      results: 1,
      concepts: 2,
      contributions: 1,
      aliasGroups: 1,
      eventSources: 0,
      sessions: 2
    })
  })

  it('keeps per-event sources when present, and accepts a file without them (frozen-prefold-1.json shape)', () => {
    expect(parseFrozenExtraction(serializeFrozenExtraction(sample())).eventSources).toBeUndefined()
    const withSources: FrozenExtraction = {
      ...sample(),
      eventSources: [
        {
          conversationId: 'c1',
          texts: ['fake'],
          messages: [{ _id: 'm1' }],
          sourceRefs: [['m1', 'm1'] as [string, string]],
          pollRefs: []
        }
      ]
    }
    expect(parseFrozenExtraction(serializeFrozenExtraction(withSources))).toEqual(withSources)
    expect(describeFrozenExtraction(withSources).eventSources).toBe(1)
  })

  it.each([
    ['not json', 'nope', /not valid JSON/],
    ['a wrong version', JSON.stringify({ ...sample(), version: 2 }), /unsupported version/],
    ['no results', JSON.stringify({ ...sample(), results: [] }), /no results/],
    ['a malformed result', JSON.stringify({ ...sample(), results: [{ concepts: [] }] }), /without concepts/],
    ['non-string texts', JSON.stringify({ ...sample(), texts: [1] }), /texts/],
    ['missing sourceMessages', JSON.stringify({ ...sample(), sourceMessages: undefined }), /sourceMessages/],
    ['malformed aliases', JSON.stringify({ ...sample(), aliases: [[1]] }), /aliases/],
    ['malformed eventSources', JSON.stringify({ ...sample(), eventSources: [{ conversationId: 'c1' }] }), /eventSources/],
    [
      'malformed tag maps',
      JSON.stringify({
        ...sample(),
        eventSources: [{ conversationId: 'c1', texts: [], messages: [], sourceRefs: [['m1']], pollRefs: [] }]
      }),
      /eventSources/
    ]
  ])('rejects %s', (_name, raw, message) => {
    expect(() => parseFrozenExtraction(raw as string)).toThrow(message as RegExp)
  })
})
