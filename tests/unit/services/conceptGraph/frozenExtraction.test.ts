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
      sessions: 2
    })
  })

  it.each([
    ['not json', 'nope', /not valid JSON/],
    ['a wrong version', JSON.stringify({ ...sample(), version: 2 }), /unsupported version/],
    ['no results', JSON.stringify({ ...sample(), results: [] }), /no results/],
    ['a malformed result', JSON.stringify({ ...sample(), results: [{ concepts: [] }] }), /without concepts/],
    ['non-string texts', JSON.stringify({ ...sample(), texts: [1] }), /texts/],
    ['missing sourceMessages', JSON.stringify({ ...sample(), sourceMessages: undefined }), /sourceMessages/],
    ['malformed aliases', JSON.stringify({ ...sample(), aliases: [[1]] }), /aliases/]
  ])('rejects %s', (_name, raw, message) => {
    expect(() => parseFrozenExtraction(raw as string)).toThrow(message as RegExp)
  })
})
