import agentTypes from '../../src/agents/index.js'
import conversationTypes, { isFeatureEnabled } from '../../src/conversations/index.js'
import { FeatureConfig } from '../../src/types/index.types.js'

const VALID_CATEGORIES = ['assistant', 'group-chat', 'transcript', 'resources'] as const

const allFeatures: Array<{ typeName: string; feature: FeatureConfig }> = Object.values(conversationTypes).flatMap((ct) =>
  (ct.features ?? []).map((f) => ({ typeName: ct.name, feature: f }))
)

describe('ConversationType feature definitions', () => {
  test('at least one conversation type has features defined', () => {
    expect(allFeatures.length).toBeGreaterThan(0)
  })

  describe.each(allFeatures)('$typeName / $feature.name', ({ feature }) => {
    test('has a valid category', () => {
      expect(VALID_CATEGORIES).toContain(feature.category)
    })

    test('slashCommand is a non-empty string without a leading slash, if set', () => {
      if (feature.slashCommand !== undefined) {
        expect(typeof feature.slashCommand).toBe('string')
        expect(feature.slashCommand.length).toBeGreaterThan(0)
        expect(feature.slashCommand.startsWith('/')).toBe(false)
      }
    })

    test('prerequisite is a non-empty string if set', () => {
      if (feature.prerequisite !== undefined) {
        expect(typeof feature.prerequisite).toBe('string')
        expect(feature.prerequisite.length).toBeGreaterThan(0)
      }
    })

    test('has a boolean userControlled field', () => {
      expect(typeof feature.userControlled).toBe('boolean')
    })
  })
})

describe('eventAssistant unpacker feature', () => {
  const unpacker = conversationTypes.eventAssistant.features?.find((f) => f.name === 'unpacker')

  test('exists and starts on', () => {
    expect(unpacker).toBeDefined()
    expect(unpacker!.default).toBe(true)
  })

  test('is organizer-controlled, since the server reads only the event setting and participants have no switch', () => {
    expect(unpacker!.userControlled).toBe(false)
  })

  test('comes last, after Pregame Access, since clients list features in this order', () => {
    const names = conversationTypes.eventAssistant.features!.map((f) => f.name)
    expect(names.slice(-2)).toEqual(['pregame', 'unpacker'])
  })

  test('starts no agents and has no slash command, since participants trigger it with buttons', () => {
    expect(unpacker!.agents).toEqual([])
    expect(unpacker!.slashCommand).toBeUndefined()
  })
})

describe('eventAssistant has no jargon filter', () => {
  test('offers no jargon filter feature, since the Unpacker explains terms', () => {
    const names = conversationTypes.eventAssistant.features!.map((f) => f.name)
    expect(names).not.toContain('jargonFilter')
  })

  test('creates no jargon filter agent for new events', () => {
    const agentNames = conversationTypes.eventAssistant.agents!.map((a) => a.name)
    expect(agentNames).not.toContain('jargonFilterAgent')
    expect(Object.keys(agentTypes)).not.toContain('jargonFilterAgent')
  })
})

describe('isFeatureEnabled', () => {
  it.each([
    ['on', true],
    ['off', false]
  ])('follows a saved %s', (_label, enabled) => {
    const event = { conversationType: 'eventAssistant', features: [{ name: 'seriesHistory', enabled }] }

    expect(isFeatureEnabled(event, 'seriesHistory')).toBe(enabled)
  })

  it.each(['seriesHistory', 'unpacker'])('follows the type default for %s when the event has no saved value', (name) => {
    const featureDefault = conversationTypes.eventAssistant.features!.find((feature) => feature.name === name)!.default

    expect(isFeatureEnabled({ conversationType: 'eventAssistant', features: [] }, name)).toBe(featureDefault)
  })

  it('is off for a feature the conversation type does not have', () => {
    expect(isFeatureEnabled({ conversationType: 'communityRoom', features: [] }, 'unpacker')).toBe(false)
  })
})
