import { jest } from '@jest/globals'
import httpStatus from 'http-status'
import resolveConversationType, { resolveDynamicProperties } from '../../src/conversations/resolver.js'
import { ConversationType, Direction } from '../../src/types/index.types.js'
import config from '../../src/config/config.js'
import brkMnUrlShortener from '../../src/services/urlShorteners/brkMnUrlShortener.service.js'

// Minimal conversation type used across most tests
const baseType: ConversationType = {
  name: 'test',
  description: 'test type',
  platforms: [{ name: 'zoom' }, { name: 'web' }],
  properties: [
    { name: 'requiredProp', required: true, type: 'string' },
    { name: 'optionalProp', required: false, type: 'string', default: 'default-value' },
    { name: 'noDefault', required: false, type: 'string' }
  ]
}

describe('resolveConversationType', () => {
  describe('property validation', () => {
    test('throws BAD_REQUEST when a required property is missing', async () => {
      await expect(resolveConversationType({ properties: {} }, baseType)).rejects.toThrow(
        expect.objectContaining({
          statusCode: httpStatus.BAD_REQUEST,
          message: "Required property 'requiredProp' is missing"
        })
      )
    })

    test('throws BAD_REQUEST for an invalid enum value', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [
          {
            name: 'model',
            required: false,
            type: 'enum',
            options: [
              { llmPlatform: 'openai', llmModel: 'gpt-4' },
              { llmPlatform: 'openai', llmModel: 'gpt-3.5-turbo' }
            ],
            validationKeys: ['llmPlatform', 'llmModel']
          }
        ]
      }
      await expect(
        resolveConversationType({ properties: { model: { llmPlatform: 'openai', llmModel: 'not-a-model' } } }, type)
      ).rejects.toThrow(expect.objectContaining({ statusCode: httpStatus.BAD_REQUEST }))
    })

    test('accepts a valid enum value', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [
          {
            name: 'model',
            required: false,
            type: 'enum',
            options: [{ llmPlatform: 'openai', llmModel: 'gpt-4' }],
            validationKeys: ['llmPlatform', 'llmModel']
          }
        ]
      }
      await resolveConversationType({ properties: { model: { llmPlatform: 'openai', llmModel: 'gpt-4' } } }, type)
    })

    test('throws BAD_REQUEST for an invalid object key', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [
          {
            name: 'categories',
            required: false,
            type: 'object',
            schema: [{ name: 'tech' }, { name: 'science' }]
          }
        ]
      }
      await expect(resolveConversationType({ properties: { categories: { tech: {}, unknown: {} } } }, type)).rejects.toThrow(
        expect.objectContaining({ statusCode: httpStatus.BAD_REQUEST })
      )
    })

    test('throws BAD_REQUEST when an object property is not an object', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [{ name: 'categories', required: false, type: 'object', schema: [{ name: 'tech' }] }]
      }
      await expect(resolveConversationType({ properties: { categories: 'not-an-object' } }, type)).rejects.toThrow(
        expect.objectContaining({ statusCode: httpStatus.BAD_REQUEST })
      )
    })

    test('throws BAD_REQUEST when a value fails its declared format', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [{ name: 'meetingLink', required: false, type: 'string', format: 'zoomUrl' }]
      }
      await expect(resolveConversationType({ properties: { meetingLink: 'https://evil.com/j/1' } }, type)).rejects.toThrow(
        expect.objectContaining({ statusCode: httpStatus.BAD_REQUEST })
      )
    })

    test('accepts a value that satisfies its declared format', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [{ name: 'meetingLink', required: false, type: 'string', format: 'zoomUrl' }]
      }
      await resolveConversationType({ properties: { meetingLink: 'https://zoom.us/j/1' } }, type)
    })

    test('does not throw for a missing required property when allowDraft is set', async () => {
      await resolveConversationType({ properties: {} }, baseType, true)
    })

    test('does not throw for an invalid format when allowDraft is set', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [{ name: 'meetingLink', required: false, type: 'string', format: 'zoomUrl' }]
      }
      await resolveConversationType({ properties: { meetingLink: 'https://evil.com/j/1' } }, type, true)
    })

    test('still throws for an invalid enum even when allowDraft is set', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [
          {
            name: 'model',
            required: false,
            type: 'enum',
            options: [{ llmPlatform: 'openai', llmModel: 'gpt-4' }],
            validationKeys: ['llmPlatform', 'llmModel']
          }
        ]
      }
      await expect(
        resolveConversationType({ properties: { model: { llmPlatform: 'openai', llmModel: 'not-a-model' } } }, type, true)
      ).rejects.toThrow(expect.objectContaining({ statusCode: httpStatus.BAD_REQUEST }))
    })
  })

  describe('dynamic property resolution', () => {
    const originalApiUrl = config.brkMnUrlShortener.apiUrl
    const originalApiToken = config.brkMnUrlShortener.apiToken
    const type: ConversationType = {
      ...baseType,
      properties: [{ name: 'requiredProp', required: true, type: 'string', resolve: 'shortLink' }]
    }

    beforeEach(() => {
      config.brkMnUrlShortener.apiUrl = 'https://brkmn.example.org'
      config.brkMnUrlShortener.apiToken = 'test-token'
    })

    afterEach(() => {
      jest.restoreAllMocks()
      config.brkMnUrlShortener.apiUrl = originalApiUrl
      config.brkMnUrlShortener.apiToken = originalApiToken
    })

    test('resolves a `resolve`-declaring property before validating or templating it', async () => {
      jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue('https://zoom.us/j/123456789')

      const result = await resolveConversationType(
        { properties: { requiredProp: 'https://brkmn.example.org/spring-report' } },
        type
      )

      expect(result.properties.requiredProp).toBe('https://zoom.us/j/123456789')
    })

    test('propagates a resolution failure as a BAD_REQUEST rejection', async () => {
      jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue(null)

      await expect(
        resolveConversationType({ properties: { requiredProp: 'https://brkmn.example.org/spring-report' } }, type)
      ).rejects.toMatchObject({ statusCode: httpStatus.BAD_REQUEST })
    })

    test('leaves the value as submitted, rather than throwing, when a resolution failure happens under allowDraft', async () => {
      jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue(null)

      const result = await resolveConversationType(
        { properties: { requiredProp: 'https://brkmn.example.org/spring-report' } },
        type,
        true
      )

      expect(result.properties.requiredProp).toBe('https://brkmn.example.org/spring-report')
    })

    test('still resolves successfully under allowDraft when resolution succeeds', async () => {
      jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue('https://zoom.us/j/123456789')

      const result = await resolveConversationType(
        { properties: { requiredProp: 'https://brkmn.example.org/spring-report' } },
        type,
        true
      )

      expect(result.properties.requiredProp).toBe('https://zoom.us/j/123456789')
    })
  })

  describe('property defaults', () => {
    test('applies simple default for missing optional property', async () => {
      const result = await resolveConversationType({ properties: { requiredProp: 'val' } }, baseType)
      expect(result.properties.optionalProp).toBe('default-value')
    })

    test('does not overwrite a provided value with a default', async () => {
      const result = await resolveConversationType({ properties: { requiredProp: 'val', optionalProp: 'custom' } }, baseType)
      expect(result.properties.optionalProp).toBe('custom')
    })

    test('leaves property absent when no default is defined', async () => {
      const result = await resolveConversationType({ properties: { requiredProp: 'val' } }, baseType)
      expect('noDefault' in result.properties).toBe(false)
    })

    test('builds object default from schema defaultX fields', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [
          {
            name: 'categories',
            required: false,
            type: 'object',
            schema: [
              { name: 'tech', defaultEnabled: true, defaultWeight: 2 },
              { name: 'science', defaultEnabled: false, defaultWeight: 1 }
            ]
          }
        ]
      }
      const result = await resolveConversationType({ properties: {} }, type)
      expect(result.properties.categories).toEqual({
        tech: { enabled: true, weight: 2 },
        science: { enabled: false, weight: 1 }
      })
    })
  })

  describe('features', () => {
    const typeWithFeature: ConversationType = {
      ...baseType,
      properties: [],
      features: [
        {
          name: 'myFeature',
          label: 'My Feature',
          category: 'assistant',
          userControlled: false,
          default: true,
          agents: [{ name: 'featureAgent' }],
          properties: [{ name: 'interval', required: false, type: 'number', default: 5 }]
        },
        {
          name: 'simpleFeature',
          label: 'Simple Feature',
          category: 'group-chat',
          userControlled: false,
          default: false,
          agents: [{ name: 'simpleAgent' }]
        }
      ]
    }

    test('feature is stored as disabled when not requested', async () => {
      const result = await resolveConversationType({ features: [] }, typeWithFeature)
      expect(result.features).toContainEqual({ name: 'myFeature', enabled: false })
    })

    test('enables feature with defaults when requested without config', async () => {
      const result = await resolveConversationType({ features: [{ name: 'myFeature' }] }, typeWithFeature)
      expect(result.features).toContainEqual({ name: 'myFeature', enabled: true, config: { interval: 5 } })
    })

    test('enables feature and merges provided config over defaults', async () => {
      const result = await resolveConversationType(
        { features: [{ name: 'myFeature', config: { interval: 10 } }] },
        typeWithFeature
      )
      expect(result.features).toContainEqual({ name: 'myFeature', enabled: true, config: { interval: 10 } })
    })

    test('omits config when feature has no properties and none provided', async () => {
      const result = await resolveConversationType({ features: [{ name: 'simpleFeature' }] }, typeWithFeature)
      expect(result.features).toContainEqual({ name: 'simpleFeature', enabled: true })
      expect(result.features.find((f) => f.name === 'simpleFeature')).not.toHaveProperty('config')
    })

    test('includes feature agents in agentTypes when feature is enabled', async () => {
      const result = await resolveConversationType({ features: [{ name: 'myFeature' }] }, typeWithFeature)
      expect(result.agentTypes.some((a) => a.name === 'featureAgent')).toBe(true)
    })

    test('excludes feature agents from agentTypes when feature is disabled', async () => {
      const result = await resolveConversationType({ features: [] }, typeWithFeature)
      expect(result.agentTypes.some((a) => a.name === 'featureAgent')).toBe(false)
    })
  })

  describe('agent resolution', () => {
    test('includes base agents', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        agents: [{ name: 'baseAgent' }]
      }
      const result = await resolveConversationType({}, type)
      expect(result.agentTypes).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'baseAgent' })]))
    })

    test('resolves agent properties via $ref into resolved properties', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [
          { name: 'llmModel', required: false, type: 'object', default: { llmModel: 'gpt-4', llmPlatform: 'openai' } }
        ],
        agents: [
          {
            name: 'myAgent',
            properties: [{ $ref: 'llmModel.llmModel' }, { $ref: 'llmModel.llmPlatform' }]
          }
        ]
      }
      const result = await resolveConversationType({ properties: {} }, type)
      const agent = result.agentTypes.find((a) => a.name === 'myAgent')
      expect(agent?.properties).toEqual({ llmModel: 'gpt-4', llmPlatform: 'openai' })
    })

    test('resolves agent properties via $ref with custom as key', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [{ name: 'myProp', required: false, type: 'string', default: 'hello' }],
        agents: [{ name: 'myAgent', properties: [{ $ref: 'myProp', as: 'agentConfig.greeting' }] }]
      }
      const result = await resolveConversationType({ properties: {} }, type)
      const agent = result.agentTypes.find((a) => a.name === 'myAgent')
      expect(agent?.properties).toEqual({ agentConfig: { greeting: 'hello' } })
    })

    test('resolves a feature toggle into agentConfig as a boolean (seriesHistory pattern)', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        features: [
          {
            name: 'seriesHistory',
            label: 'Series History',
            default: false,
            category: 'assistant',
            userControlled: false,
            agents: [],
            properties: []
          }
        ],
        agents: [{ name: 'myAgent', properties: [{ $ref: 'seriesHistory', as: 'agentConfig.seriesHistory' }] }]
      }

      // Disabled (default OFF) when not requested
      const offResult = await resolveConversationType({ properties: {}, features: [] }, type)
      expect(offResult.agentTypes.find((a) => a.name === 'myAgent')?.properties).toEqual({
        agentConfig: { seriesHistory: false }
      })

      // Enabled when requested
      const onResult = await resolveConversationType({ properties: {}, features: [{ name: 'seriesHistory' }] }, type)
      expect(onResult.agentTypes.find((a) => a.name === 'myAgent')?.properties).toEqual({
        agentConfig: { seriesHistory: true }
      })
    })

    test('resolves agent properties via ConfigProperty name/default', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        agents: [
          {
            name: 'myAgent',
            properties: [{ name: 'botName', required: false, type: 'string', default: 'Bot', as: 'agentConfig.botName' }]
          }
        ]
      }
      const result = await resolveConversationType({ properties: {} }, type)
      const agent = result.agentTypes.find((a) => a.name === 'myAgent')
      expect(agent?.properties).toEqual({ agentConfig: { botName: 'Bot' } })
    })
  })

  describe('conversationFields', () => {
    test('resolves a top-level property via $ref onto conversationFields', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [{ name: 'myProp', required: false, type: 'string', default: 'hello' }],
        propertyBindings: [{ $ref: 'myProp' }]
      }
      const result = await resolveConversationType({ properties: {} }, type)
      expect(result.conversationFields).toEqual({ myProp: 'hello' })
    })

    test('supports a custom destination key via as', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [{ name: 'myProp', required: false, type: 'string', default: 'hello' }],
        propertyBindings: [{ $ref: 'myProp', as: 'renamedProp' }]
      }
      const result = await resolveConversationType({ properties: {} }, type)
      expect(result.conversationFields).toEqual({ renamedProp: 'hello' })
    })

    test('resolves a feature-nested property via $ref onto conversationFields (preEventMinutes pattern)', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        features: [
          {
            name: 'pregame',
            label: 'Pregame',
            category: 'assistant',
            userControlled: false,
            default: false,
            agents: [],
            properties: [{ name: 'preEventMinutes', required: false, type: 'number', default: 15 }]
          }
        ],
        propertyBindings: [{ $ref: 'pregame.preEventMinutes' }]
      }
      const result = await resolveConversationType({ features: [{ name: 'pregame' }] }, type)
      expect(result.conversationFields).toEqual({ preEventMinutes: 15 })
    })

    test('omits the field when the referenced feature is disabled', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        features: [
          {
            name: 'pregame',
            label: 'Pregame',
            category: 'assistant',
            userControlled: false,
            default: false,
            agents: [],
            properties: [{ name: 'preEventMinutes', required: false, type: 'number', default: 15 }]
          }
        ],
        propertyBindings: [{ $ref: 'pregame.preEventMinutes' }]
      }
      const result = await resolveConversationType({ features: [] }, type)
      expect(result.conversationFields).toEqual({})
    })

    test('returns an empty object when the conversation type declares no propertyBindings', async () => {
      const result = await resolveConversationType({ properties: { requiredProp: 'val' } }, baseType)
      expect(result.conversationFields).toEqual({})
    })
  })

  describe('adapter resolution', () => {
    const typeWithAdapters: ConversationType = {
      ...baseType,
      properties: [{ name: 'meetingUrl', required: false, type: 'string', default: 'https://zoom.us/j/123' }],
      adapters: {
        zoom: {
          type: 'zoom',
          config: { meetingUrl: '{{{properties.meetingUrl}}}' },
          audioChannels: [{ name: 'transcript', direction: Direction.INCOMING }]
        },
        default: {
          type: 'web',
          config: { endpoint: 'ws://localhost' }
        }
      }
    }

    test('matches adapter by platform name', async () => {
      const result = await resolveConversationType({ platforms: ['zoom'], properties: {} }, typeWithAdapters)
      expect(result.adapters).toHaveLength(1)
      expect(result.adapters[0]).toMatchObject({ type: 'zoom' })
    })

    test('falls back to default adapter when no platform matched', async () => {
      const result = await resolveConversationType({ platforms: ['web'], properties: {} }, typeWithAdapters)
      expect(result.adapters).toHaveLength(1)
      expect(result.adapters[0]).toMatchObject({ type: 'web' })
    })

    test('uses default adapter when no platforms provided', async () => {
      const result = await resolveConversationType({ properties: {} }, typeWithAdapters)
      expect(result.adapters).toHaveLength(1)
      expect(result.adapters[0]).toMatchObject({ type: 'web' })
    })

    test('resolves handlebars property references in adapter config', async () => {
      const result = await resolveConversationType(
        { platforms: ['zoom'], properties: { meetingUrl: 'https://zoom.us/j/456' } },
        typeWithAdapters
      )
      expect(result.adapters[0]).toMatchObject({ config: { meetingUrl: 'https://zoom.us/j/456' } })
    })

    // The 'eq' helper (registered once, module-level, in resolver.ts itself — not borrowed
    // from report.service.ts's own 'eq', which is registered inside a function and so isn't
    // reliably available this early) is what lets adapter config templates do equality
    // comparisons, which plain {{#if}} truthy checks can't express. See eventAssistant.ts's
    // 'nextspace,zoom' block for the real usage this backs (botMediaMode keyed off
    // voiceOutput's own voiceDestination sub-property).
    describe('the eq helper', () => {
      const typeWithEq: ConversationType = {
        ...baseType,
        properties: [{ name: 'mode', required: false, type: 'string', default: 'a' }],
        adapters: {
          zoom: {
            type: 'zoom',
            config: { matched: "{{#if (eq properties.mode 'a')}}yes{{else}}no{{/if}}" }
          }
        }
      }

      test('resolves the #if branch when the compared values are equal', async () => {
        const result = await resolveConversationType({ platforms: ['zoom'], properties: { mode: 'a' } }, typeWithEq)
        expect(result.adapters[0]).toMatchObject({ config: { matched: 'yes' } })
      })

      test('resolves the {{else}} branch when the compared values differ', async () => {
        const result = await resolveConversationType({ platforms: ['zoom'], properties: { mode: 'b' } }, typeWithEq)
        expect(result.adapters[0]).toMatchObject({ config: { matched: 'no' } })
      })

      test("works against a nested property path, e.g. a feature's own sub-property", async () => {
        const typeWithFeatureAndEq: ConversationType = {
          ...baseType,
          properties: [],
          features: [
            {
              name: 'myFeature',
              label: 'My Feature',
              category: 'assistant',
              userControlled: false,
              default: false,
              agents: [],
              properties: [{ name: 'interval', required: false, type: 'number', default: 5 }]
            }
          ],
          adapters: {
            zoom: {
              type: 'zoom',
              config: { fast: '{{#if (eq properties.myFeature.interval 1)}}yes{{else}}no{{/if}}' }
            }
          }
        }

        const fast = await resolveConversationType(
          { platforms: ['zoom'], features: [{ name: 'myFeature', config: { interval: 1 } }] },
          typeWithFeatureAndEq
        )
        expect(fast.adapters[0]).toMatchObject({ config: { fast: 'yes' } })

        const slow = await resolveConversationType(
          { platforms: ['zoom'], features: [{ name: 'myFeature', config: { interval: 5 } }] },
          typeWithFeatureAndEq
        )
        expect(slow.adapters[0]).toMatchObject({ config: { fast: 'no' } })

        // The feature disabled entirely: properties.myFeature is false, so .interval is simply
        // undefined — never equal to 1 — same safety property voiceOutput/voiceDestination
        // relies on (can't accidentally match a comparison value via an absent feature).
        const disabled = await resolveConversationType(
          { platforms: ['zoom'], features: [{ name: 'myFeature', enabled: false }] },
          typeWithFeatureAndEq
        )
        expect(disabled.adapters[0]).toMatchObject({ config: { fast: 'no' } })
      })
    })

    test('returns empty adapters when no match and no default', async () => {
      const type: ConversationType = { ...baseType, properties: [], adapters: { zoom: { type: 'zoom' } } }
      const result = await resolveConversationType({ platforms: ['web'] }, type)
      expect(result.adapters).toHaveLength(0)
    })

    test('matches composite platform key over individual keys', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        adapters: {
          zoom: { type: 'zoom', config: { variant: 'zoom-only' } },
          'nextspace,zoom': { type: 'zoom', config: { variant: 'hybrid' } },
          default: { type: 'web' }
        }
      }
      const result = await resolveConversationType({ platforms: ['zoom', 'nextspace'] }, type)
      expect(result.adapters).toHaveLength(1)
      expect(result.adapters[0]).toMatchObject({ config: { variant: 'hybrid' } })
    })

    test('composite key matches regardless of platform order', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        adapters: {
          'nextspace,zoom': { type: 'zoom', config: { variant: 'hybrid' } },
          default: { type: 'web' }
        }
      }
      const result = await resolveConversationType({ platforms: ['nextspace', 'zoom'] }, type)
      expect(result.adapters).toHaveLength(1)
      expect(result.adapters[0]).toMatchObject({ config: { variant: 'hybrid' } })
    })

    test('falls back to per-platform adapters when no composite key matches', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        adapters: {
          zoom: { type: 'zoom' },
          'nextspace,zoom': { type: 'zoom', config: { variant: 'hybrid' } }
        }
      }
      // Only zoom platform — matches single 'zoom' key, not composite
      const result = await resolveConversationType({ platforms: ['zoom'] }, type)
      expect(result.adapters).toHaveLength(1)
      expect(result.adapters[0]).toMatchObject({ type: 'zoom' })
      expect((result.adapters[0] as { config?: { variant?: string } }).config?.variant).toBeUndefined()
    })
  })

  describe('goals and behaviorPolicy derivation', () => {
    const typeWithGroupChatFeatures: ConversationType = {
      ...baseType,
      properties: [],
      features: [
        {
          name: 'collectiveVoice',
          label: 'Collective Voice',
          category: 'group-chat',
          userControlled: false,
          default: true,
          agents: []
        },
        {
          name: 'catalyst',
          label: 'Catalyst',
          category: 'group-chat',
          userControlled: false,
          default: true,
          agents: []
        }
      ]
    }

    test('includes only DM goals when no features are enabled', async () => {
      const result = await resolveConversationType({ features: [] }, typeWithGroupChatFeatures)
      expect(result.goals).toEqual([
        'private_reassure',
        'private_not_alone',
        'private_transcript_hook',
        'private_interest_bridge'
      ])
    })

    test('includes facilitative goals when collectiveVoice is enabled', async () => {
      const result = await resolveConversationType({ features: [{ name: 'collectiveVoice' }] }, typeWithGroupChatFeatures)
      expect(result.goals).toEqual(
        expect.arrayContaining([
          'synthesize_discussion',
          'bridge_topics',
          'invite_quieter_voices',
          'clarify_confusion',
          'surface_signal',
          'structure_conversation'
        ])
      )
      expect(result.goals).not.toContain('provoke_participation')
      expect(result.goals).not.toContain('socratic_probe')
    })

    test('includes challenge goals when catalyst is enabled', async () => {
      const result = await resolveConversationType({ features: [{ name: 'catalyst' }] }, typeWithGroupChatFeatures)
      expect(result.goals).toEqual(
        expect.arrayContaining(['provoke_participation', 'play_commentary', 'poll_reveal', 'socratic_probe'])
      )
      expect(result.goals).not.toContain('synthesize_discussion')
    })

    test('includes all goals when both collectiveVoice and catalyst are enabled', async () => {
      const result = await resolveConversationType(
        { features: [{ name: 'collectiveVoice' }, { name: 'catalyst' }] },
        typeWithGroupChatFeatures
      )
      expect(result.goals).toEqual(
        expect.arrayContaining(['private_reassure', 'synthesize_discussion', 'provoke_participation'])
      )
    })

    test('sets neutral behaviorPolicy baseline regardless of features', async () => {
      const result = await resolveConversationType({ features: [] }, typeWithGroupChatFeatures)
      expect(result.behaviorPolicy.globalPolicy).toMatchObject({
        tone: 'warmSupportive',
        verbosity: 'brief',
        formality: 'semiFormal',
        safetyPosture: 'strict'
      })
      expect(result.behaviorPolicy.channels?.dm?.proactivePolicy).toMatchObject({
        initiativeLevel: 'lightlyProactive',
        minContributionMinutes: 10
      })
    })
  })

  describe('passthrough fields', () => {
    test('returns channels from conversation type', async () => {
      const type: ConversationType = {
        ...baseType,
        properties: [],
        channels: [{ name: 'main' }, { name: 'moderator' }]
      }
      const result = await resolveConversationType({}, type)
      expect(result.channels).toEqual([{ name: 'main' }, { name: 'moderator' }])
    })

    test('returns empty array when no channels defined', async () => {
      const type: ConversationType = { ...baseType, properties: [] }
      const result = await resolveConversationType({}, type)
      expect(result.channels).toEqual([])
    })

    test('returns enableDMs from conversation type', async () => {
      const type: ConversationType = { ...baseType, properties: [], enableDMs: ['agents'] }
      const result = await resolveConversationType({}, type)
      expect(result.enableDMs).toEqual(['agents'])
    })
  })
})

describe('resolveDynamicProperties', () => {
  const originalApiUrl = config.brkMnUrlShortener.apiUrl
  const originalApiToken = config.brkMnUrlShortener.apiToken
  const propDefs: ConversationType['properties'] = [
    { name: 'zoomMeetingUrl', required: true, type: 'string', resolve: 'shortLink' },
    { name: 'botName', required: false, type: 'string' }
  ]

  beforeEach(() => {
    config.brkMnUrlShortener.apiUrl = 'https://brkmn.example.org'
    config.brkMnUrlShortener.apiToken = 'test-token'
  })

  afterEach(() => {
    jest.restoreAllMocks()
    config.brkMnUrlShortener.apiUrl = originalApiUrl
    config.brkMnUrlShortener.apiToken = originalApiToken
  })

  test('is a no-op when properties is undefined', async () => {
    await expect(resolveDynamicProperties(undefined, propDefs)).resolves.toBeUndefined()
  })

  test('rewrites, in place, only the property declaring a resolver', async () => {
    jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue('https://zoom.us/j/123456789')
    const properties: Record<string, unknown> = {
      zoomMeetingUrl: 'https://brkmn.example.org/spring-report',
      botName: 'My Bot'
    }

    await resolveDynamicProperties(properties, propDefs)

    expect(properties.zoomMeetingUrl).toBe('https://zoom.us/j/123456789')
    expect(properties.botName).toBe('My Bot')
  })

  test('skips a property declaring a resolver when it is absent from the input', async () => {
    const resolveSpy = jest.spyOn(brkMnUrlShortener, 'resolveShortLink')
    const properties: Record<string, unknown> = { botName: 'My Bot' }

    await resolveDynamicProperties(properties, propDefs)

    expect(resolveSpy).not.toHaveBeenCalled()
    expect(properties).toEqual({ botName: 'My Bot' })
  })

  test('propagates a rejection from the resolver', async () => {
    jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue(null)
    const properties: Record<string, unknown> = { zoomMeetingUrl: 'https://brkmn.example.org/spring-report' }

    await expect(resolveDynamicProperties(properties, propDefs)).rejects.toMatchObject({
      statusCode: httpStatus.BAD_REQUEST
    })
  })

  test('swallows a resolution failure and leaves the value as submitted when allowDraft is true', async () => {
    jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue(null)
    const properties: Record<string, unknown> = { zoomMeetingUrl: 'https://brkmn.example.org/spring-report' }

    await resolveDynamicProperties(properties, propDefs, true)

    expect(properties.zoomMeetingUrl).toBe('https://brkmn.example.org/spring-report')
  })
})
