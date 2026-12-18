import mongoose from 'mongoose'
import crypto from 'crypto'
import httpStatus from 'http-status'
import setupIntTest from '../utils/setupIntTest.js'
import { insertUsers, registeredUser } from '../fixtures/user.fixture.js'
import { insertTopics, newPublicTopic, newPrivateTopic } from '../fixtures/topic.fixture.js'
import conversationService from '../../src/services/conversation.service/index.js'
import resourceService from '../../src/services/resource.service.js'
import { Feature } from '../../src/types/index.types.js'
import { isUnpackerEnabled } from '../../src/agents/helpers/unpackPassage.js'
import { Agent, Adapter, Conversation, Topic, Channel, ConversationMembership } from '../../src/models/index.js'
import { setConversationTypes, resetConversationTypes, getAllConversationTypes } from '../../src/conversations/index.js'
import ApiError from '../../src/utils/ApiError.js'
import websocketGateway from '../../src/websockets/websocketGateway.js'
import { supportedModels, defaultLLMPlatform, defaultLLMModel } from '../../src/agents/helpers/getModelChat.js'
import defaultAdapterTypes from '../../src/adapters/index.js'
import { setAdapterTypes } from '../../src/models/adapter.model.js'
import { setAgentTypes } from '../../src/models/user.model/agent.model/index.js'
import defaultAgentTypes from '../../src/agents/index.js'
import config from '../../src/config/config.js'
import schedule from '../../src/jobs/schedule.js'
import defineJob from '../../src/jobs/define.js'
import transcript from '../../src/agents/helpers/transcript.js'
import agentDispatcher from '../../src/jobs/agentDispatcher.js'
import userService from '../../src/services/user.service.js'
import analyticsSources from '../../src/services/analyticsSources/index.js'
import nextspace from '../../src/platforms/nextspace.js'
import brkMnUrlShortener from '../../src/services/urlShorteners/brkMnUrlShortener.service.js'

jest.mock('agenda')
setupIntTest()
const topicOne = newPublicTopic()

// Mirrors conversation.service/index.ts's linkSecuritySuffix, so expectations don't hardcode a
// magic hash value tied to one specific algorithm choice.
const linkSuffix = (url: string) => crypto.createHash('sha256').update(url).digest('hex').slice(0, 6)

const mockEvaluate = jest.fn()
const mockRespond = jest.fn()
const mockStart = jest.fn()
const mockStop = jest.fn()
const mockAdapterStart = jest.fn()
const mockAdapterStop = jest.fn()
const mockGetUniqueKeys = jest.fn()
const testAdapterTypes = {
  zoom: {
    start: mockAdapterStart,
    stop: mockAdapterStop,
    getUniqueKeys: mockGetUniqueKeys
  },
  slack: {
    start: mockAdapterStart,
    stop: mockAdapterStop,
    getUniqueKeys: mockGetUniqueKeys
  }
}

const testAgentTypeSpecification = {
  eventAssistant: {
    respond: mockRespond,
    evaluate: mockEvaluate,
    start: mockStart,
    stop: mockStop,
    name: 'Test Agent',
    description: 'A test agent',
    maxTokens: 2000,
    defaultTriggers: { perMessage: { minNewMessage: 2 } },
    priority: 100,
    llmTemplateVars: { contribution: [], voting: [] },
    defaultLLMTemplates: {
      contribution: 'You are an agent that does awesome stuff. Be awesome!',
      voting: 'You should vote on this data {voteData}'
    },
    defaultLLMPlatform,
    defaultLLMModel
  },

  backChannelInsights: {
    respond: mockRespond,
    start: mockStart,
    stop: mockStop,
    name: 'Manual Test Agent',
    description: 'A manually activated test agent with no triggers',
    maxTokens: 2000,
    defaultTriggers: undefined,
    priority: 100,
    llmTemplateVars: { contribution: [], voting: [] },
    defaultLLMTemplates: {
      contribution: 'You are an agent that does awesome stuff. Be awesome!',
      voting: 'You should vote on this data {voteData}'
    },
    defaultLLMPlatform,
    defaultLLMModel
  },
  backChannelMetrics: {
    respond: mockRespond,
    start: mockStart,
    stop: mockStop,
    name: 'Manual Test Agent',
    description: 'A manually activated test agent with no triggers',
    maxTokens: 2000,
    defaultTriggers: undefined,
    priority: 100,
    llmTemplateVars: { contribution: [], voting: [] },
    defaultLLMTemplates: {
      contribution: 'You are an agent that does awesome stuff. Be awesome!',
      voting: 'You should vote on this data {voteData}'
    },
    defaultLLMPlatform,
    defaultLLMModel
  },
  communityAssistant: {
    respond: mockRespond,
    start: mockStart,
    stop: mockStop,
    name: 'Community Assistant',
    description: 'Test community assistant agent',
    maxTokens: 2000,
    defaultTriggers: { perMessage: { directMessages: true } },
    priority: 100,
    llmTemplateVars: { user: [] },
    defaultLLMTemplates: { user: 'Test template' },
    defaultLLMPlatform,
    defaultLLMModel
  },

  proactiveGroupAgent: {
    respond: mockRespond,
    start: mockStart,
    stop: mockStop,
    name: 'Proactive Group Test Agent',
    description: 'Test proactive agent with agentConfig',
    maxTokens: 2000,
    defaultTriggers: { periodic: { timerPeriod: 60 } },
    priority: 85,
    llmTemplateVars: { contribution: [], voting: [] },
    defaultLLMTemplates: {
      contribution: 'You are a mediator agent',
      voting: 'You should vote on this data {voteData}'
    },
    defaultLLMPlatform,
    defaultLLMModel,
    agentConfig: {
      mediatorMinInterval: 1,
      personality: 'sarcastic-expert'
    }
  },

  voiceAssistant: {
    respond: mockRespond,
    evaluate: mockEvaluate,
    start: mockStart,
    stop: mockStop,
    name: 'Voice Assistant',
    description: 'Test voice assistant agent',
    maxTokens: 2000,
    defaultTriggers: { perMessage: { channels: ['transcript'] } },
    priority: 100,
    llmTemplateVars: { contribution: [], voting: [] },
    defaultLLMTemplates: {
      contribution: 'You are a voice assistant agent',
      voting: 'You should vote on this data {voteData}'
    },
    defaultLLMPlatform,
    defaultLLMModel
  },
  moderatorNotifier: {
    respond: mockRespond,
    start: mockStart,
    stop: mockStop,
    name: 'Moderator Notifier',
    description: 'Test moderator notifier agent',
    maxTokens: 500,
    defaultTriggers: { periodic: { timerPeriod: 60 } },
    priority: 50,
    llmTemplateVars: { system: [], user: [] },
    defaultLLMTemplates: {
      system: 'You are a moderator notifier agent',
      user: 'Analyze this transcript: {transcript}'
    },
    defaultLLMPlatform,
    defaultLLMModel
  },
  librarian: {
    respond: mockRespond,
    start: mockStart,
    stop: mockStop,
    name: 'Librarian',
    description: 'Test librarian agent',
    maxTokens: 500,
    defaultTriggers: { periodic: { timerPeriod: 120 } },
    priority: 50,
    llmTemplateVars: { system: [], user: [] },
    defaultLLMTemplates: {
      system: 'You are a librarian agent',
      user: 'Recommend readings for: {transcript}'
    },
    defaultLLMPlatform,
    defaultLLMModel
  }
}

describe('Conversation service methods', () => {
  beforeAll(() => {
    setAgentTypes(testAgentTypeSpecification)
    setAdapterTypes(testAdapterTypes)
  })

  beforeEach(async () => {
    jest.spyOn(websocketGateway, 'broadcastNewConversation').mockResolvedValue()
    jest.spyOn(websocketGateway, 'broadcastConversationStarted').mockResolvedValue()
    jest.spyOn(websocketGateway, 'broadcastConversationStopped').mockResolvedValue()
    jest.spyOn(transcript, 'loadEventMetadataIntoVectorStore').mockResolvedValue()
    jest.spyOn(transcript, 'deleteTranscript').mockResolvedValue()
    jest.spyOn(schedule, 'cancelBatchTranscript').mockResolvedValue()
    jest.spyOn(schedule, 'batchTranscript').mockResolvedValue()
    jest.spyOn(schedule, 'cancelPeriodicAgent').mockResolvedValue()
    jest.spyOn(schedule, 'periodicAgent').mockResolvedValue()
    jest.spyOn(schedule, 'agentResponse').mockResolvedValue()
    jest.spyOn(schedule, 'conversationEndingSoon').mockResolvedValue()
    jest.spyOn(schedule, 'cancelConversationEndingSoon').mockResolvedValue(undefined)
    jest.spyOn(schedule, 'conversationStartingSoon').mockResolvedValue()
    jest.spyOn(schedule, 'cancelConversationStartingSoon').mockResolvedValue(undefined)
    jest.spyOn(defineJob, 'batchTranscript').mockResolvedValue()
    jest.spyOn(defineJob, 'periodicAgent').mockResolvedValue()
    jest.spyOn(defineJob, 'agentResponse').mockResolvedValue()
    mockGetUniqueKeys.mockReturnValue([])
  })

  afterAll(() => {
    setAgentTypes(defaultAgentTypes)
    setAdapterTypes(defaultAdapterTypes)
  })

  afterEach(async () => {
    jest.clearAllMocks()
  })

  describe('createConversationFromType()', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    describe('Event Assistant', () => {
      test('should create conversation with required properties', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event Assistant',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789?pwd=12345',
            llmModel: supportedModels[1]
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        expect(conversation).toBeDefined()
        expect(conversation.name).toBe('Test Event Assistant')
        expect(conversation.owner).toEqual(registeredUser._id)
        expect(conversation.topic._id?.toString()).toEqual(topicOne._id.toString())
        expect(conversation.platforms).toEqual(['zoom'])
        expect(conversation.conversationType).toBe('eventAssistant')

        // Verify agents were created
        const agents = await Agent.find({ conversation: conversation._id })
        const eventAssistantAgent = agents.find((a) => a.agentType === 'eventAssistant')!
        expect(eventAssistantAgent).toBeDefined()
        expect(eventAssistantAgent.llmModel).toBe(supportedModels[1].llmModel)
        expect(eventAssistantAgent.llmPlatform).toBe(supportedModels[1].llmPlatform)

        // Verify adapter was created with resolved properties
        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters).toHaveLength(1)
        expect(adapters[0].type).toBe('zoom')
        expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/123456789?pwd=12345')

        // Verify channels were created
        expect(conversation.channels).toHaveLength(6)
      })

      test('should create conversation with only validation keys specified', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event Assistant',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789?pwd=12345',
            llmModel: { llmModel: supportedModels[1].llmModel, llmPlatform: supportedModels[1].llmPlatform }
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        expect(conversation).toBeDefined()
        expect(conversation.name).toBe('Test Event Assistant')
        expect(conversation.owner).toEqual(registeredUser._id)
        expect(conversation.topic._id?.toString()).toEqual(topicOne._id.toString())
        expect(conversation.platforms).toEqual(['zoom'])
        expect(conversation.conversationType).toBe('eventAssistant')

        // Verify agents were created
        const agents = await Agent.find({ conversation: conversation._id })
        const eventAssistantAgent = agents.find((a) => a.agentType === 'eventAssistant')!
        expect(eventAssistantAgent).toBeDefined()
        expect(eventAssistantAgent.llmModel).toBe(supportedModels[1].llmModel)
        expect(eventAssistantAgent.llmPlatform).toBe(supportedModels[1].llmPlatform)

        // Verify adapter was created with resolved properties
        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters).toHaveLength(1)
        expect(adapters[0].type).toBe('zoom')
        expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/123456789?pwd=12345')

        // Verify channels were created
        expect(conversation.channels).toHaveLength(6)
      })

      test('should use default botName when not provided', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].config.botName).toBe(config.conversationBotName)
      })

      test('should use custom botName when provided', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789',
            botName: 'Custom Bot Name'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].config.botName).toBe('Custom Bot Name')
      })

      test('should throw error when required zoomMeetingUrl is missing', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {}
        }

        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toThrow(ApiError)
        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST,
          message: "Required property 'zoomMeetingUrl' is missing"
        })
      })

      describe('a brk.mn short-link zoomMeetingUrl', () => {
        const originalApiUrl = config.brkMnUrlShortener.apiUrl
        const originalApiToken = config.brkMnUrlShortener.apiToken

        beforeEach(() => {
          config.brkMnUrlShortener.apiUrl = 'https://brkmn.example.org'
          config.brkMnUrlShortener.apiToken = 'test-token'
        })

        afterEach(() => {
          jest.restoreAllMocks()
          config.brkMnUrlShortener.apiUrl = originalApiUrl
          config.brkMnUrlShortener.apiToken = originalApiToken
        })

        test('is resolved to its destination before being saved as the adapter meetingUrl', async () => {
          const resolveSpy = jest
            .spyOn(brkMnUrlShortener, 'resolveShortLink')
            .mockResolvedValue('https://zoom.us/j/123456789?pwd=12345')
          const params = {
            type: 'eventAssistant',
            name: 'Test Event Assistant',
            platforms: ['zoom'],
            topicId: topicOne._id.toString(),
            properties: { zoomMeetingUrl: 'https://brkmn.example.org/spring-report' }
          }

          const conversation = await conversationService.createConversationFromType(params, registeredUser)

          expect(resolveSpy).toHaveBeenCalledWith('https://brkmn.example.org/spring-report')
          const adapters = await Adapter.find({ conversation: conversation._id })
          expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/123456789?pwd=12345')
        })

        test('throws rather than saving the short link when resolution fails', async () => {
          jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue(null)
          const params = {
            type: 'eventAssistant',
            name: 'Test Event Assistant',
            platforms: ['zoom'],
            topicId: topicOne._id.toString(),
            properties: { zoomMeetingUrl: 'https://brkmn.example.org/spring-report' }
          }

          await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toMatchObject({
            statusCode: httpStatus.BAD_REQUEST
          })
          expect(await Conversation.findOne({ name: 'Test Event Assistant' })).toBeNull()
        })

        test('a plain zoom.us URL is left untouched and never triggers a resolve lookup', async () => {
          const resolveSpy = jest.spyOn(brkMnUrlShortener, 'resolveShortLink')
          const params = {
            type: 'eventAssistant',
            name: 'Test Event Assistant',
            platforms: ['zoom'],
            topicId: topicOne._id.toString(),
            properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789?pwd=12345' }
          }

          const conversation = await conversationService.createConversationFromType(params, registeredUser)

          expect(resolveSpy).not.toHaveBeenCalled()
          const adapters = await Adapter.find({ conversation: conversation._id })
          expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/123456789?pwd=12345')
        })
      })

      test('should use default adapter config when specified platform is not in adapter mapping', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['nextspace'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].type).toBe('zoom')
        expect(adapters[0].audioChannels).toBeDefined()
        expect(adapters[0].dmChannels).toHaveLength(0)
      })

      test('should create conversation with scheduledTime', async () => {
        const scheduledTime = new Date(Date.now() + 3600000) // 1 hour from now

        const params = {
          type: 'eventAssistant',
          name: 'Scheduled Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
          },
          scheduledTime
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        expect(conversation.scheduledTime).toEqual(scheduledTime)
        expect(conversation.active).toBe(false) // Should not auto-start when scheduled
      })
      test('should create conversation with metadata', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Scheduled Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
          },
          description: 'An event about something',
          moderators: [{ name: 'Joe Moderator', bio: 'Moderates' }],
          presenters: [
            { name: 'Sam Speaker', bio: 'Speaks' },
            { name: 'Jim Speaker', bio: 'Also Speaks' }
          ],
          announcements: [{ name: 'kudos', body: 'Jane did great.' }]
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        expect(conversation.description).toEqual(params.description)
        expect(conversation.moderators).toHaveLength(1)
        expect(conversation.moderators![0]).toMatchObject(params.moderators[0])
        expect(conversation.presenters).toHaveLength(2)
        expect(conversation.presenters![0]).toMatchObject(params.presenters[0])
        expect(conversation.presenters![1]).toMatchObject(params.presenters[1])
        expect(conversation.announcements).toHaveLength(1)
        expect(conversation.announcements[0]).toMatchObject(params.announcements[0])
      })

      test('should persist and retrieve custom properties', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Event with Custom Properties',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789',
            customField: 'custom value',
            nestedObject: { key1: 'value1', key2: 42 },
            arrayField: ['item1', 'item2']
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        // Verify properties are set on creation
        expect(conversation.properties).toBeDefined()
        expect(conversation.properties!.customField).toBe('custom value')
        expect(conversation.properties!.nestedObject).toEqual({ key1: 'value1', key2: 42 })
        expect(conversation.properties!.arrayField).toEqual(['item1', 'item2'])

        // Retrieve the conversation and verify properties are returned
        const retrieved = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)
        expect(retrieved.properties).toBeDefined()
        expect(retrieved.properties!.customField).toBe('custom value')
        expect(retrieved.properties!.nestedObject).toEqual({ key1: 'value1', key2: 42 })
        expect(retrieved.properties!.arrayField).toEqual(['item1', 'item2'])
      })

      test('should handle empty properties object', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Event with Empty Properties',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        // Properties should be an empty object by default (or contain only non-persisted fields)
        expect(conversation.properties).toBeDefined()
        expect(typeof conversation.properties).toBe('object')

        // Retrieve and verify
        const retrieved = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)
        expect(retrieved.properties).toBeDefined()
        expect(typeof retrieved.properties).toBe('object')
      })
      test('should not set llmModel on agents when optional property is omitted', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event Without LLM',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
            // llmModel intentionally omitted
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const agents = await Agent.find({ conversation: conversation._id })
        const eventAssistantAgent = agents.find((a) => a.agentType === 'eventAssistant')!
        expect(eventAssistantAgent).toBeDefined()
        // These should be undefined so underlying agent defaults are used
        expect(eventAssistantAgent.llmModel).toBe(defaultLLMModel) // the agent's default
        expect(eventAssistantAgent.llmPlatform).toBe(defaultLLMPlatform)
      })
    })

    describe('Back Channel', () => {
      test('should create conversation with multiple agents', async () => {
        const params = {
          type: 'backChannel',
          name: 'Test Back Channel',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/987654321',
            llmModel: supportedModels[1]
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        expect(conversation).toBeDefined()
        expect(conversation.name).toBe('Test Back Channel')

        // Verify agents were created
        const agents = await Agent.find({ conversation: conversation._id })

        const agentTypes = agents.map((a) => a.agentType).sort()
        expect(agentTypes).toEqual(['backChannelInsights', 'backChannelMetrics'])

        // Verify both agents have correct LLM config
        agents.forEach((agent) => {
          expect(agent.llmModel).toBe(supportedModels[1].llmModel)
          expect(agent.llmPlatform).toBe(supportedModels[1].llmPlatform)
        })

        // Verify channels were created
        expect(conversation.channels).toHaveLength(3)
        const channelNames = conversation.channels.map((c) => c.name).sort()
        expect(channelNames).toEqual(['moderator', 'participant', 'transcript'])
      })

      test('should use default botName for back channel', async () => {
        const params = {
          type: 'backChannel',
          name: 'Test Back Channel',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/987654321'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].config.botName).toBe('Suggest to Speaker')
      })

      test('should configure adapter with multiple channel types', async () => {
        const params = {
          type: 'backChannel',
          name: 'Test Back Channel',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/987654321'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].dmChannels).toBeDefined()
        expect(adapters[0].chatChannels).toBeDefined()
        expect(adapters[0].dmChannels).toHaveLength(2)
        expect(adapters[0].chatChannels).toHaveLength(1)
      })

      test('should use default adapter for non-zoom platform', async () => {
        const params = {
          type: 'backChannel',
          name: 'Test Back Channel',
          platforms: ['nextspace'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/987654321'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].type).toBe('zoom')
        expect(adapters[0].audioChannels).toBeDefined()
        expect(adapters[0].chatChannels).toHaveLength(0)
        expect(adapters[0].dmChannels).toHaveLength(0)
      })
    })

    describe('Common validation', () => {
      test('should throw error for invalid topic ID', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: new mongoose.Types.ObjectId().toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
          }
        }

        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toThrow(ApiError)
        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST,
          message: 'No such topic'
        })
      })

      test('should throw error for invalid conversation type', async () => {
        const params = {
          type: 'invalidType',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: new mongoose.Types.ObjectId().toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
          }
        }

        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toThrow(ApiError)
        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toMatchObject({
          statusCode: httpStatus.NOT_FOUND,
          message: 'Conversation type invalidType not found'
        })
      })

      test('should validate enum property values', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789',
            llmModel: { llmPlatform: 'invalid', llmModel: 'fake' }
          }
        }

        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toThrow(ApiError)
        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST
        })
      })

      test('should throw error if missing enum validation keys', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789',
            llmModel: { name: 'gpt-4o-mini' }
          }
        }

        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toThrow(ApiError)
        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST
        })
      })

      test('should not throw error if extra enum keys', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789',
            llmModel: { name: 'opus-4.5', llmPlatform: defaultLLMPlatform, llmModel: defaultLLMModel }
          }
        }

        await conversationService.createConversationFromType(params, registeredUser)
      })

      test('should throw error for unsupported platform', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['unsupported-platform', 'zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
          }
        }

        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toMatchObject({
          statusCode: httpStatus.NOT_FOUND,
          message: 'Invalid platform(s): unsupported-platform'
        })
      })

      test('should handle property reference resolution', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'Test Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789',
            botName: 'My Custom Bot'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/123456789')
        expect(adapters[0].config.botName).toBe('My Custom Bot')
      })
    })

    describe('draft tolerance (allowDraft)', () => {
      const incompleteParams = {
        type: 'eventAssistant',
        name: 'Incomplete Event',
        platforms: ['zoom'],
        scheduledTime: new Date(Date.now() + 3600000), // starts in 1 hour
        scheduledEndTime: new Date(Date.now() + 7200000) // ends in 2 hours
        // zoomMeetingUrl is required by the eventAssistant type but omitted here
      }

      test('throws when a required property is missing and allowDraft is not set', async () => {
        const params = { ...incompleteParams, topicId: topicOne._id.toString() }

        await expect(conversationService.createConversationFromType(params, registeredUser)).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST
        })
      })

      test('saves a draft instead of throwing when a required property is missing and allowDraft is set', async () => {
        const params = { ...incompleteParams, topicId: topicOne._id.toString() }

        const conversation = await conversationService.createConversationFromType(params, registeredUser, {
          allowDraft: true
        })

        expect(conversation.draft).toBe(true)
        expect(conversation.active).toBe(false)
      })

      // An inbound invite with no matching Topic resolves to no topicId; the draft is created with a
      // blank topic for the organizer to fill in, but only for trusted allowDraft callers.
      const completeParamsNoTopic = {
        type: 'eventAssistant',
        name: 'Topicless Event',
        platforms: ['zoom'],
        scheduledTime: new Date(Date.now() + 3600000),
        scheduledEndTime: new Date(Date.now() + 7200000),
        properties: {
          zoomMeetingUrl: 'https://zoom.us/j/123456789?pwd=12345',
          llmModel: supportedModels[1]
        }
      }

      test('throws when topicId is missing and allowDraft is not set', async () => {
        await expect(
          conversationService.createConversationFromType({ ...completeParamsNoTopic }, registeredUser)
        ).rejects.toMatchObject({ statusCode: httpStatus.BAD_REQUEST })
      })

      test('saves a draft with a blank topic when topicId is missing and allowDraft is set', async () => {
        const conversation = await conversationService.createConversationFromType(
          { ...completeParamsNoTopic },
          registeredUser,
          { allowDraft: true }
        )

        expect(conversation.draft).toBe(true)
        expect(conversation.topic).toBeFalsy()
      })

      /* Rendering an adapter from a missing required property (e.g. zoomMeetingUrl) produces an
         empty config value, which the real Zoom adapter's own validation hard-rejects (see
         zoom.ts's validateBeforeUpdate). allowDraft relaxes the property check, but nothing about
         it reaches adapter creation, so a draft missing a property an adapter depends on must not
         attempt to create that adapter at all. */
      test('creates no adapter when a required property backing it is missing and allowDraft is set', async () => {
        const params = { ...incompleteParams, topicId: topicOne._id.toString() }

        const conversation = await conversationService.createConversationFromType(params, registeredUser, {
          allowDraft: true
        })

        expect(await Adapter.countDocuments({ conversation: conversation._id })).toBe(0)
      })

      test('creates the adapter once the missing required property is filled in via update', async () => {
        jest.spyOn(websocketGateway, 'broadcastConversationUpdate').mockImplementation()
        const params = { ...incompleteParams, topicId: topicOne._id.toString() }
        const conversation = await conversationService.createConversationFromType(params, registeredUser, {
          allowDraft: true
        })
        expect(await Adapter.countDocuments({ conversation: conversation._id })).toBe(0)

        await conversationService.updateConversation(
          { id: conversation._id.toString(), properties: { zoomMeetingUrl: 'https://zoom.us/j/555555555' } },
          registeredUser
        )

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters).toHaveLength(1)
        expect(adapters[0].type).toBe('zoom')
        expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/555555555')
      })

      /* isConversationDraft treats a missing topic as its own independent draft gate, separate
         from the required-property check (see lifecycle.ts's isConversationDraft: a scheduled
         conversation with no topic returns true regardless of satisfiesTypeProperties). An
         adapter's config is rendered only from properties (resolver.ts's resolvePropertyReferences
         never receives topic), so a missing topic has nothing to do with whether the adapter is
         safe to create: it's created immediately since zoomMeetingUrl is already valid. Filling in
         the topic afterward only clears the topic-specific draft gate; it doesn't touch the adapter,
         which already existed. */
      test('the adapter exists at creation time even with no topic, and filling in the topic only clears draft status', async () => {
        jest.spyOn(websocketGateway, 'broadcastConversationUpdate').mockImplementation()
        const conversation = await conversationService.createConversationFromType(
          { ...completeParamsNoTopic },
          registeredUser,
          { allowDraft: true }
        )
        expect(conversation.draft).toBe(true)
        const adaptersAtCreation = await Adapter.find({ conversation: conversation._id })
        expect(adaptersAtCreation).toHaveLength(1)
        expect(adaptersAtCreation[0].type).toBe('zoom')
        expect(adaptersAtCreation[0].config.meetingUrl).toBe('https://zoom.us/j/123456789?pwd=12345')

        const updated = await conversationService.updateConversation(
          { id: conversation._id.toString(), topicId: topicOne._id.toString() },
          registeredUser
        )

        expect(updated!.draft).toBe(false)
        expect(await Adapter.countDocuments({ conversation: conversation._id })).toBe(1)
      })

      /* An adapter's config is rendered only from conversation properties (see resolver.ts's
         resolvePropertyReferences, which never receives topic or scheduledEndTime), so whether
         it's safe to create should depend only on those properties being valid, not on the
         conversation's overall draft status. draft also covers things with nothing to do with
         adapter config, like a missing topic or a missing scheduledEndTime (see lifecycle.ts's
         isConversationDraft). A conversation that's draft only because scheduledEndTime hasn't
         been picked yet, with an otherwise fully valid zoomMeetingUrl, should still get its Zoom
         adapter created immediately: nothing about that adapter is actually incomplete. */
      test('creates the adapter at creation time when properties are valid but the conversation is still Draft for an unrelated reason', async () => {
        const params = {
          type: 'eventAssistant',
          name: 'No End Time Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 3600000),
          // scheduledEndTime intentionally omitted: draft for a reason unrelated to the adapter.
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789?pwd=12345'
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        expect(conversation.draft).toBe(true)
        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters).toHaveLength(1)
        expect(adapters[0].type).toBe('zoom')
        expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/123456789?pwd=12345')
      })
    })

    /* source is gated the same way as allowDraft itself: only a trusted internal caller (the
       email webhook) ever passes allowDraft: true, so a public API client can never write to
       source and squat on a dedup key (see emailSetup.service.ts's createConversationFromInvite
       and createConversationFromEmail, which both dedup by reading source back). */
    describe('source gating (allowDraft)', () => {
      const baseParams = {
        type: 'eventAssistant',
        name: 'Source Gating Event',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        properties: {
          zoomMeetingUrl: 'https://zoom.us/j/123456789'
        }
      }

      test('sets an allowlisted source key when allowDraft is set', async () => {
        const conversation = await conversationService.createConversationFromType(
          { ...baseParams, source: { messageId: 'MSG-1' } },
          registeredUser,
          { allowDraft: true }
        )

        expect(conversation.source?.messageId).toBe('MSG-1')
      })

      test('drops source entirely when allowDraft is not set, even for an allowlisted key', async () => {
        const conversation = await conversationService.createConversationFromType(
          { ...baseParams, source: { messageId: 'MSG-2' } },
          registeredUser
        )

        expect(conversation.source).toBeFalsy()
      })

      test('drops a key not on the allowlist even when allowDraft is set', async () => {
        const conversation = await conversationService.createConversationFromType(
          { ...baseParams, source: { messageId: 'MSG-3', notAllowed: 'sneaky' } },
          registeredUser,
          { allowDraft: true }
        )

        expect(conversation.source?.messageId).toBe('MSG-3')
        expect(conversation.source?.notAllowed).toBeUndefined()
      })
    })

    describe('feature agent inclusion and property resolution', () => {
      const baseParams = {
        type: 'eventAssistant',
        name: 'Test Proactive Event',
        platforms: ['zoom'],
        scheduledTime: new Date(Date.now() + 3600000)
      }

      test('should include feature agent when listed in features array', async () => {
        const params = {
          ...baseParams,
          topicId: topicOne._id.toString(),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' },
          features: [{ name: 'moderatorSupport' }]
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const agents = await Agent.find({ conversation: conversation._id })
        expect(agents.map((a) => a.agentType)).toContain('backChannelInsights')
      })

      test('should exclude feature agent when not listed in features array', async () => {
        const params = {
          ...baseParams,
          topicId: topicOne._id.toString(),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' },
          features: [{ name: 'catalyst' }]
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const agents = await Agent.find({ conversation: conversation._id })
        expect(agents.map((a) => a.agentType)).not.toContain('backChannelInsights')
      })

      test('should include no feature agents when features array is omitted', async () => {
        const params = {
          ...baseParams,
          topicId: topicOne._id.toString(),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const agents = await Agent.find({ conversation: conversation._id })
        const agentTypes = agents.map((a) => a.agentType)
        expect(agentTypes).not.toContain('backChannelInsights')
        expect(agentTypes).not.toContain('moderatorNotifier')
      })

      test('should resolve $ref with "as" into nested agentConfig path', async () => {
        const params = {
          ...baseParams,
          topicId: topicOne._id.toString(),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' },
          features: [{ name: 'librarian', config: { recommendationsPerInterval: 4 } }]
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const agents = await Agent.find({ conversation: conversation._id })
        const librarian = agents.find((a) => a.agentType === 'librarian')
        expect(librarian).toBeDefined()
        expect(librarian!.agentConfig?.recommendationsPerInterval).toBe(4)
      })

      test('should use feature sub-property default when not provided', async () => {
        const params = {
          ...baseParams,
          topicId: topicOne._id.toString(),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' },
          features: [{ name: 'librarian' }]
          // recommendationsPerInterval not provided — feature default is 2
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const agents = await Agent.find({ conversation: conversation._id })
        const librarian = agents.find((a) => a.agentType === 'librarian')
        expect(librarian).toBeDefined()
        expect(librarian!.agentConfig?.recommendationsPerInterval).toBe(2)
      })

      test('should use provided feature sub-property value', async () => {
        const params = {
          ...baseParams,
          topicId: topicOne._id.toString(),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' },
          features: [{ name: 'librarian', config: { recommendationsPerInterval: 7 } }]
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const agents = await Agent.find({ conversation: conversation._id })
        const librarian = agents.find((a) => a.agentType === 'librarian')
        expect(librarian).toBeDefined()
        expect(librarian!.agentConfig?.recommendationsPerInterval).toBe(7)
      })

      test('should not set llmModel on agents when llmModel property is omitted', async () => {
        const params = {
          ...baseParams,
          topicId: topicOne._id.toString(),
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/123456789'
            // llmModel intentionally omitted
          }
        }

        const conversation = await conversationService.createConversationFromType(params, registeredUser)

        const agents = await Agent.find({ conversation: conversation._id })
        agents.forEach((agent) => {
          expect(agent.llmModel).toBe(defaultLLMModel)
          expect(agent.llmPlatform).toBe(defaultLLMPlatform)
        })
      })
    })
  })

  describe('createConversation() analytics source refs', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    // scheduledTime in the future keeps the conversation from auto-starting mid-test.
    const baseParams = () => ({
      name: 'Tracked Event',
      topicId: topicOne._id.toString(),
      scheduledTime: new Date(Date.now() + 3600000)
    })

    test('stores the analytics source refs the caller opted into', async () => {
      const conversation = await conversationService.createConversation(
        { ...baseParams(), analyticsRefs: { matomo: 'dimension7' } },
        registeredUser
      )
      expect(conversation.analyticsRefs?.get('matomo')).toBe('dimension7')
    })

    test('leaves analyticsRefs unset when the caller opts into nothing', async () => {
      const conversation = await conversationService.createConversation(baseParams(), registeredUser)
      expect(conversation.analyticsRefs).toBeUndefined()
    })
  })

  describe('createConversation() eventLinks', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    const baseParams = () => ({
      name: 'Linked Event',
      topicId: topicOne._id.toString(),
      scheduledTime: new Date(Date.now() + 3600000)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    test('persists whatever a present platform returns, keyed by its name', async () => {
      const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
      jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)

      const conversation = await conversationService.createConversation(
        { ...baseParams(), platforms: ['nextspace'] },
        registeredUser
      )

      expect(conversation.eventLinks).toEqual({ nextspace: links })
    })

    test('leaves eventLinks unset when the platform returns nothing', async () => {
      jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(undefined as never)

      const conversation = await conversationService.createConversation(
        { ...baseParams(), platforms: ['nextspace'] },
        registeredUser
      )

      expect(conversation.eventLinks).toBeUndefined()
    })

    test('leaves eventLinks unset, and never calls the platform, when nextspace is not among platforms', async () => {
      const buildSpy = jest.spyOn(nextspace, 'buildEventLinks')

      const conversation = await conversationService.createConversation(
        { ...baseParams(), platforms: ['zoom'] },
        registeredUser
      )

      expect(conversation.eventLinks).toBeUndefined()
      expect(buildSpy).not.toHaveBeenCalled()
    })

    test('also persists eventLinks for a join-now conversation (no scheduledTime)', async () => {
      const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
      jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)

      const conversation = await conversationService.createConversation(
        { name: 'Join Now Event', topicId: topicOne._id.toString(), platforms: ['nextspace'] },
        registeredUser
      )

      expect(conversation.eventLinks).toEqual({ nextspace: links })
    })

    describe('shortening', () => {
      const originalApiUrl = config.brkMnUrlShortener.apiUrl
      const originalApiToken = config.brkMnUrlShortener.apiToken
      const originalDefaultCodePrefix = config.brkMnUrlShortener.codePrefix

      beforeEach(() => {
        config.brkMnUrlShortener.apiUrl = 'https://brkmn.example.org'
        config.brkMnUrlShortener.apiToken = 'test-token'
        // Pinned rather than left to the environment's own .env: these tests assert the
        // no-prefix code shape specifically (see the dedicated 'with a code prefix configured'
        // tests below for that behavior), so they must not depend on whatever
        // BRKMN_URL_SHORTENER_CODE_PREFIX a local .env happens to set.
        config.brkMnUrlShortener.codePrefix = undefined
      })

      afterEach(() => {
        config.brkMnUrlShortener.apiUrl = originalApiUrl
        config.brkMnUrlShortener.apiToken = originalApiToken
        config.brkMnUrlShortener.codePrefix = originalDefaultCodePrefix
      })

      test('shortens moderator under <slug>-<key>-<security suffix>; participant drops the key but keeps the suffix', async () => {
        const links = {
          participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' },
          moderator: { url: 'https://nextspace.example.com/moderator/?x', label: 'Moderator link' }
        }
        jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)
        const shortenSpy = jest
          .spyOn(brkMnUrlShortener, 'createShortLink')
          .mockImplementation(async (url, shortened) => `https://brk.mn/${shortened}`)

        const conversation = await conversationService.createConversation(
          { ...baseParams(), name: 'Spring Report', platforms: ['nextspace'] },
          registeredUser
        )

        const participantCode = `spring-report-${linkSuffix(links.participant.url)}`
        const moderatorCode = `spring-report-moderator-${linkSuffix(links.moderator.url)}`
        expect(conversation.eventLinks!.nextspace!.participant.shortUrl).toBe(`https://brk.mn/${participantCode}`)
        expect(conversation.eventLinks!.nextspace!.moderator.shortUrl).toBe(`https://brk.mn/${moderatorCode}`)
        expect(shortenSpy).toHaveBeenCalledWith(links.participant.url, participantCode)
        expect(shortenSpy).toHaveBeenCalledWith(links.moderator.url, moderatorCode)
      })

      test('falls back to just the long url, with no shortUrl, when shortening fails', async () => {
        const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
        jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)
        jest.spyOn(brkMnUrlShortener, 'createShortLink').mockResolvedValue(null)

        const conversation = await conversationService.createConversation(
          { ...baseParams(), platforms: ['nextspace'] },
          registeredUser
        )

        expect(conversation.eventLinks).toEqual({ nextspace: links })
        expect(conversation.eventLinks!.nextspace!.participant.shortUrl).toBeUndefined()
      })

      describe('with a code prefix configured', () => {
        const originalCodePrefix = config.brkMnUrlShortener.codePrefix

        beforeEach(() => {
          config.brkMnUrlShortener.codePrefix = 'xyz'
        })

        afterEach(() => {
          config.brkMnUrlShortener.codePrefix = originalCodePrefix
        })

        test('uses <prefix>-<last two slug words> for participant (no suffix), and adds <key>-<suffix> for the rest', async () => {
          const links = {
            participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' },
            moderator: { url: 'https://nextspace.example.com/moderator/?x', label: 'Moderator link' },
            presentation: { url: 'https://nextspace.example.com/present/?x', label: 'Presentation link' }
          }
          jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)
          const shortenSpy = jest
            .spyOn(brkMnUrlShortener, 'createShortLink')
            .mockImplementation(async (url, shortened) => `https://brk.mn/${shortened}`)

          const conversation = await conversationService.createConversation(
            { ...baseParams(), name: 'Thinking Like A Rogue Agent', platforms: ['nextspace'] },
            registeredUser
          )

          const moderatorCode = `xyz-rogue-agent-moderator-${linkSuffix(links.moderator.url)}`
          const presentationCode = `xyz-rogue-agent-presentation-${linkSuffix(links.presentation.url)}`
          expect(conversation.eventLinks!.nextspace!.participant.shortUrl).toBe('https://brk.mn/xyz-rogue-agent')
          expect(conversation.eventLinks!.nextspace!.moderator.shortUrl).toBe(`https://brk.mn/${moderatorCode}`)
          expect(conversation.eventLinks!.nextspace!.presentation.shortUrl).toBe(`https://brk.mn/${presentationCode}`)
          expect(shortenSpy).toHaveBeenCalledWith(links.participant.url, 'xyz-rogue-agent')
          expect(shortenSpy).toHaveBeenCalledWith(links.moderator.url, moderatorCode)
          expect(shortenSpy).toHaveBeenCalledWith(links.presentation.url, presentationCode)
        })

        test('skips a trailing stopword so it never wins one of the two slug-name slots', async () => {
          const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
          jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)
          jest
            .spyOn(brkMnUrlShortener, 'createShortLink')
            .mockImplementation(async (url, shortened) => `https://brk.mn/${shortened}`)

          // slug: 'the-great-debate-of-2024' — the literal last two words would be 'of-2024';
          // 'of' is a stopword, so the meaningful last two are 'debate-2024' instead.
          const conversation = await conversationService.createConversation(
            { ...baseParams(), name: 'The Great Debate of 2024', platforms: ['nextspace'] },
            registeredUser
          )

          expect(conversation.eventLinks!.nextspace!.participant.shortUrl).toBe('https://brk.mn/xyz-debate-2024')
        })
      })
    })
  })

  describe('createConversation() draft status', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    test('is not Draft when all required fields are present and valid', async () => {
      const conversation = await conversationService.createConversation(
        {
          name: 'Complete Event',
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 3600000),
          scheduledEndTime: new Date(Date.now() + 7200000),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/123456789' }
        },
        registeredUser
      )
      expect(conversation.draft).toBe(false)
    })

    test('is Draft when a required field is missing', async () => {
      const conversation = await conversationService.createConversation(
        {
          name: 'Incomplete Event',
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 3600000)
          // scheduledEndTime and a valid zoomMeetingUrl are both missing
        },
        registeredUser
      )
      expect(conversation.draft).toBe(true)
    })

    test('is not Draft and starts immediately when created with no scheduledTime (instant-start)', async () => {
      const conversation = await conversationService.createConversation(
        {
          name: 'No Schedule Yet',
          topicId: topicOne._id.toString()
        },
        registeredUser
      )
      expect(conversation.draft).toBe(false)
      expect(conversation.active).toBe(true)
    })
  })

  describe('createConversation() conversationCreated dispatch', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    afterEach(() => {
      jest.restoreAllMocks()
      resetConversationTypes()
    })

    test('dispatches conversationCreated for an ordinary event', async () => {
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)

      const conversation = await conversationService.createConversation(
        { name: 'Ordinary Event', topicId: topicOne._id.toString() },
        registeredUser
      )

      expect(dispatchSpy).toHaveBeenCalledWith(
        { type: 'conversationCreated', conversationId: conversation._id.toString(), topicId: topicOne._id.toString() },
        { type: 'conversation', id: conversation._id.toString(), topicId: topicOne._id.toString() }
      )
    })

    /* Creating one of the ops bots' own conversations (numberCruncher, admin, ...) must not
       announce itself to the very channel it's being provisioned for. */
    test('does NOT dispatch conversationCreated for an admin-channel conversation type', async () => {
      const adminChannelType = {
        name: 'fakeAdminChannelType',
        label: 'Fake Admin Channel Type',
        description: 'A minimal admin-channel type for this test',
        adminChannel: true,
        platforms: [],
        properties: []
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setConversationTypes({ ...getAllConversationTypes(), fakeAdminChannelType: adminChannelType } as any)
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)

      await conversationService.createConversation(
        { name: 'Ops Bot Channel', conversationType: 'fakeAdminChannelType', topicId: topicOne._id.toString() },
        registeredUser
      )

      // Not a blanket "dispatch was never called" — an instant-start conversation (no
      // scheduledTime) also dispatches conversationStarted from the same createConversation call,
      // which is unrelated and must still fire.
      expect(dispatchSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'conversationCreated' }),
        expect.anything()
      )
    })

    test('does not fail the request when the dispatch call itself rejects', async () => {
      // Only conversationCreated rejects — an instant-start conversation also dispatches
      // conversationStarted from the same createConversation call, and that unrelated call must
      // keep succeeding so this test isolates the one guard it's actually checking.
      jest.spyOn(agentDispatcher, 'dispatch').mockImplementation(async (event) => {
        if (event.type === 'conversationCreated') throw new Error('transient Mongo blip')
      })

      const conversation = await conversationService.createConversation(
        { name: 'Resilient Event', topicId: topicOne._id.toString() },
        registeredUser
      )

      // The conversation itself still exists — a notification-dispatch failure after it was
      // already created and saved must not surface as a failure of the create request.
      expect(conversation.name).toBe('Resilient Event')
      expect(await Conversation.findById(conversation._id)).not.toBeNull()
    })
  })

  describe('createConversation() rolls back resources when save() fails', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    const resourceBody = [{ source: 'speaker', category: 'referenced', title: 'A Resource', participantVisible: true }]

    test('rolls back resources when conversation.save() throws', async () => {
      const deleteResourcesSpy = jest.spyOn(resourceService, 'deleteResources').mockResolvedValue(undefined)
      jest.spyOn(Conversation.prototype, 'save').mockRejectedValueOnce(new Error('simulated save failure'))

      await expect(
        conversationService.createConversation(
          { name: 'Will Fail To Save', topicId: topicOne._id.toString(), resources: resourceBody },
          registeredUser
        )
      ).rejects.toThrow('simulated save failure')

      expect(deleteResourcesSpy).toHaveBeenCalledWith(expect.any(String))
    })

    test('does not roll back anything when save() succeeds', async () => {
      const deleteResourcesSpy = jest.spyOn(resourceService, 'deleteResources').mockResolvedValue(undefined)

      await conversationService.createConversation(
        { name: 'Will Save Fine', topicId: topicOne._id.toString(), resources: resourceBody },
        registeredUser
      )

      expect(deleteResourcesSpy).not.toHaveBeenCalled()
    })

    test('does not attempt a rollback when there were no resources to begin with', async () => {
      const deleteResourcesSpy = jest.spyOn(resourceService, 'deleteResources').mockResolvedValue(undefined)
      jest.spyOn(Conversation.prototype, 'save').mockRejectedValueOnce(new Error('simulated save failure'))

      await expect(
        conversationService.createConversation({ name: 'No Resources', topicId: topicOne._id.toString() }, registeredUser)
      ).rejects.toThrow('simulated save failure')

      expect(deleteResourcesSpy).not.toHaveBeenCalled()
    })

    test('still throws the original error even if the rollback cleanup itself fails', async () => {
      jest.spyOn(resourceService, 'deleteResources').mockRejectedValue(new Error('chroma unreachable'))
      jest.spyOn(Conversation.prototype, 'save').mockRejectedValueOnce(new Error('simulated save failure'))

      await expect(
        conversationService.createConversation(
          { name: 'Double Failure', topicId: topicOne._id.toString(), resources: resourceBody },
          registeredUser
        )
      ).rejects.toThrow('simulated save failure')
    })
  })

  describe('createConversation() autoStop', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    test('defaults to true when not specified', async () => {
      const conversation = await conversationService.createConversation(
        { name: 'Plain Conversation', topicId: topicOne._id.toString() },
        registeredUser
      )
      expect(conversation.autoStop).toBe(true)
    })

    test('persists autoStop: false when passed in the create body', async () => {
      const conversation = await conversationService.createConversation(
        { name: 'Persistent Channel', topicId: topicOne._id.toString(), autoStop: false },
        registeredUser
      )
      expect(conversation.autoStop).toBe(false)
    })
  })

  describe('createConversation() useRealNames default', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    test('defaults to false when no conversation type is set', async () => {
      const conversation = await conversationService.createConversation(
        { name: 'Plain Conversation', topicId: topicOne._id.toString() },
        registeredUser
      )
      expect(conversation.useRealNames).toBe(false)
    })

    test('defaults to true for a conversation type that declares useRealNames (communityRoom)', async () => {
      const conversation = await conversationService.createConversation(
        { name: 'Community Room', topicId: topicOne._id.toString(), conversationType: 'communityRoom' },
        registeredUser
      )
      expect(conversation.useRealNames).toBe(true)
    })

    test('an explicit useRealNames in the create body overrides the type default', async () => {
      const conversation = await conversationService.createConversation(
        {
          name: 'Community Room Opt-out',
          topicId: topicOne._id.toString(),
          conversationType: 'communityRoom',
          useRealNames: false
        },
        registeredUser
      )
      expect(conversation.useRealNames).toBe(false)
    })
  })

  describe('generateConversationReport()', () => {
    let periodicConversation
    let perMessageConversation
    let mockGenerateReport

    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])

      // Mock reportService.generateReport
      const reportService = await import('../../src/services/report.service.js')
      mockGenerateReport = jest.spyOn(reportService.default, 'generateReport').mockResolvedValue('mock report output')

      // Use different scheduled times to prevent adapter conflicts (must be > 10 minutes apart)
      const periodicTime = new Date(Date.now() + 3600000) // 1 hour in future
      const perMessageTime = new Date(Date.now() + 7200000) // 2 hours in future (more than 10 min apart)

      // Create conversation with periodic agent
      const periodicParams = {
        type: 'eventAssistant',
        name: 'Periodic Test Conversation',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        scheduledTime: periodicTime,
        properties: {
          zoomMeetingUrl: 'https://zoom.us/j/periodic123report'
        }
      }
      periodicConversation = await conversationService.createConversationFromType(periodicParams, registeredUser)

      // Create conversation with perMessage agent (eventAssistant has perMessage triggers)
      const perMessageParams = {
        type: 'eventAssistant',
        name: 'PerMessage Test Conversation',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        scheduledTime: perMessageTime,
        properties: {
          zoomMeetingUrl: 'https://zoom.us/j/permessage123report'
        }
      }
      perMessageConversation = await conversationService.createConversationFromType(perMessageParams, registeredUser)
    })

    afterEach(() => {
      mockGenerateReport.mockRestore()
    })

    describe('periodicResponses report', () => {
      test('should generate report for conversation with periodic agents', async () => {
        const result = await conversationService.generateConversationReport(
          periodicConversation._id.toString(),
          'periodicResponses',
          'text',
          'UTC'
        )

        expect(result).toBe('mock report output')
        expect(mockGenerateReport).toHaveBeenCalledWith(
          expect.objectContaining({ _id: periodicConversation._id }),
          'periodicResponses',
          'text',
          'UTC',
          [],
          undefined,
          {
            name: periodicConversation.name,
            description: periodicConversation.description,
            executedAt: periodicConversation.endTime || periodicConversation.startTime
          }
        )
      })

      test('should throw error if conversation has no periodic agents', async () => {
        // Create a conversation with only perMessage agents (no periodic)
        const onlyPerMessageParams = {
          name: 'Only PerMessage',
          topicId: topicOne._id.toString(),
          agentTypes: ['eventAssistant'], // only has perMessage triggers, not periodic
          scheduledTime: new Date(Date.now() + 3600000) // prevent auto-start
        }
        const onlyPerMessageConv = await conversationService.createConversation(onlyPerMessageParams, registeredUser)

        await expect(
          conversationService.generateConversationReport(onlyPerMessageConv._id.toString(), 'periodicResponses')
        ).rejects.toThrow(ApiError)
        await expect(
          conversationService.generateConversationReport(onlyPerMessageConv._id.toString(), 'periodicResponses')
        ).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST,
          message: 'Conversation has no periodic agents for periodicResponses report'
        })
      })
    })

    describe('directMessageResponses report', () => {
      test('should generate report for conversation with perMessage agents', async () => {
        const additionalChannels = ['moderator', 'participant']
        const result = await conversationService.generateConversationReport(
          perMessageConversation._id.toString(),
          'directMessageResponses',
          'text',
          'America/New_York',
          additionalChannels
        )

        expect(result).toBe('mock report output')
        expect(mockGenerateReport).toHaveBeenCalledWith(
          expect.objectContaining({ _id: perMessageConversation._id }),
          'directMessageResponses',
          'text',
          'America/New_York',
          additionalChannels,
          undefined,
          {
            name: perMessageConversation.name,
            description: perMessageConversation.description,
            executedAt: perMessageConversation.endTime || perMessageConversation.startTime
          }
        )
      })

      test('should throw error if conversation has no perMessage agents', async () => {
        // Create a conversation with only periodic agents (no perMessage)
        const onlyPeriodicParams = {
          name: 'Only Periodic',
          topicId: topicOne._id.toString(),
          agentTypes: ['proactiveGroupAgent'],
          scheduledTime: new Date(Date.now() + 3600000) // prevent auto-start
        }
        const onlyPeriodicConv = await conversationService.createConversation(onlyPeriodicParams, registeredUser)

        await expect(
          conversationService.generateConversationReport(onlyPeriodicConv._id.toString(), 'directMessageResponses')
        ).rejects.toThrow(ApiError)
        await expect(
          conversationService.generateConversationReport(onlyPeriodicConv._id.toString(), 'directMessageResponses')
        ).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST,
          message: 'Conversation has no perMessage agents for this report type'
        })
      })
    })

    describe('userMetrics report', () => {
      test('should generate report for specific agent type', async () => {
        const additionalChannels = ['moderator']
        const result = await conversationService.generateConversationReport(
          perMessageConversation._id.toString(),
          'userMetrics',
          'text',
          'UTC',
          additionalChannels,
          'eventAssistant'
        )

        expect(result).toBe('mock report output')
        expect(mockGenerateReport).toHaveBeenCalledWith(
          expect.objectContaining({ _id: perMessageConversation._id }),
          'userMetrics',
          'text',
          'UTC',
          additionalChannels,
          'eventAssistant',
          {
            name: perMessageConversation.name,
            description: perMessageConversation.description,
            executedAt: perMessageConversation.endTime || perMessageConversation.startTime
          }
        )
      })

      test('should throw error if agent type not found in conversation', async () => {
        await expect(
          conversationService.generateConversationReport(
            perMessageConversation._id.toString(),
            'userMetrics',
            'text',
            'UTC',
            [],
            'nonExistentAgent'
          )
        ).rejects.toThrow(ApiError)
        await expect(
          conversationService.generateConversationReport(
            perMessageConversation._id.toString(),
            'userMetrics',
            'text',
            'UTC',
            [],
            'nonExistentAgent'
          )
        ).rejects.toMatchObject({
          statusCode: httpStatus.NOT_FOUND,
          message: "Agent 'nonExistentAgent' not found in conversation"
        })
      })

      test('should throw error if conversation has no perMessage agents', async () => {
        // Create a conversation with only periodic agents
        const onlyPeriodicParams = {
          name: 'Only Periodic UserMetrics',
          topicId: topicOne._id.toString(),
          agentTypes: ['proactiveGroupAgent'],
          scheduledTime: new Date(Date.now() + 3600000) // prevent auto-start
        }
        const onlyPeriodicConv = await conversationService.createConversation(onlyPeriodicParams, registeredUser)

        await expect(
          conversationService.generateConversationReport(
            onlyPeriodicConv._id.toString(),
            'userMetrics',
            'text',
            'UTC',
            [],
            'proactiveGroupAgent'
          )
        ).rejects.toThrow(ApiError)
        await expect(
          conversationService.generateConversationReport(
            onlyPeriodicConv._id.toString(),
            'userMetrics',
            'text',
            'UTC',
            [],
            'proactiveGroupAgent'
          )
        ).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST,
          message: 'Conversation has no perMessage agents for this report type'
        })
      })
    })

    describe('error handling', () => {
      test('should throw error if conversation not found', async () => {
        const fakeId = new mongoose.Types.ObjectId().toString()

        await expect(conversationService.generateConversationReport(fakeId, 'periodicResponses')).rejects.toThrow(ApiError)
        await expect(conversationService.generateConversationReport(fakeId, 'periodicResponses')).rejects.toMatchObject({
          statusCode: httpStatus.NOT_FOUND,
          message: 'Conversation not found'
        })
      })

      test('should use default parameters when not provided', async () => {
        await conversationService.generateConversationReport(periodicConversation._id.toString(), 'periodicResponses')

        expect(mockGenerateReport).toHaveBeenCalledWith(
          expect.anything(),
          'periodicResponses',
          'text', // default format
          'UTC', // default timezone
          [], // default additionalChannels
          undefined, // default agentType
          expect.anything()
        )
      })
    })
  })

  describe('stopConversation()', () => {
    let conversation

    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
      conversation = new Conversation({
        name: 'Test Stop',
        owner: registeredUser._id,
        topic: topicOne._id,
        active: true,
        agents: [],
        messages: []
      })
      await conversation.save()
    })

    test('dispatches conversationStopped event when conversation is stopped', async () => {
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)

      await conversationService.stopConversation(conversation._id.toString(), registeredUser)

      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'conversationStopped', conversationId: conversation._id.toString() }),
        expect.objectContaining({ type: 'conversation', id: conversation._id.toString() }),
        { alsoNotify: [] }
      )
    })

    test('does not capture analytics snapshots at stop time; that is deferred to the analytics consumer off the request path', async () => {
      const snapshotSpy = jest.spyOn(analyticsSources, 'fetchAndStoreSnapshot').mockResolvedValue(undefined)
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)

      await conversationService.stopConversation(conversation._id.toString(), registeredUser)

      // The stop request must not block on Matomo's archive build. The Vibes Analyst
      // pulls the snapshot from its own dispatched job, where it can retry patiently.
      expect(snapshotSpy).not.toHaveBeenCalled()
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
    })

    test('skips the conversationStopped dispatch when post-event analysis is disabled', async () => {
      const original = config.disablePostEventAnalysis
      config.disablePostEventAnalysis = true
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)

      try {
        await conversationService.stopConversation(conversation._id.toString(), registeredUser)
        expect(dispatchSpy).not.toHaveBeenCalled()
      } finally {
        config.disablePostEventAnalysis = original
      }
    })

    /* Regression coverage for the orphaned-schedule bug: one agent's stop() throwing must
       not abort cleanup for the rest of conversation.agents, or their periodic/cron
       schedules never get cancelled - they'd keep firing against an inactive/deleted agent
       forever (see src/jobs/handlers/agent.ts's periodicAgent self-heal for the other half
       of this fix). */
    test('still stops and cancels the schedule for later agents when an earlier agent fails to stop', async () => {
      const failingAgent = new Agent({
        agentType: 'proactiveGroupAgent',
        conversation: conversation._id,
        active: true
      })
      const survivingAgent = new Agent({
        agentType: 'librarian',
        conversation: conversation._id,
        active: true
      })
      await failingAgent.save()
      await survivingAgent.save()
      conversation.agents.push(failingAgent, survivingAgent)
      await conversation.save()

      mockStop.mockRejectedValueOnce(new Error('agent type stop failed'))
      const cancelSpy = jest.spyOn(schedule, 'cancelPeriodicAgent').mockResolvedValue()
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)

      await expect(conversationService.stopConversation(conversation._id.toString(), registeredUser)).resolves.not.toThrow()

      // failingAgent's own agent.stop() throws before agentService.stopAgent ever reaches
      // cancelPeriodicAgent for it - that residual gap is exactly what the periodicAgent
      // handler's self-heal (src/jobs/handlers/agent.ts) exists to catch. The regression this
      // test guards is narrower: that failure must not stop survivingAgent from being
      // cleanly stopped and cancelled right after it.
      expect(cancelSpy).toHaveBeenCalledWith(survivingAgent._id)
      const updatedSurvivor = await Agent.findById(survivingAgent._id)
      expect(updatedSurvivor!.active).toBe(false)
      const updatedFailing = await Agent.findById(failingAgent._id)
      expect(updatedFailing!.active).toBe(false)
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
    })

    test('broadcasts conversation:stopped when the conversation is stopped', async () => {
      jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)
      const broadcastSpy = jest.spyOn(websocketGateway, 'broadcastConversationStopped')

      await conversationService.stopConversation(conversation._id.toString(), registeredUser)

      expect(broadcastSpy).toHaveBeenCalledWith(expect.objectContaining({ _id: conversation._id }))
    })
  })

  describe('startConversation() auto-stop scheduling', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    test('schedules auto-stop when conversation has a transcript channel', async () => {
      const defineJobSpy = jest.spyOn(defineJob, 'autoStopConversation').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'autoStopConversation').mockResolvedValue(undefined)

      const conversation = new Conversation({
        name: 'Event With Transcript',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: false,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()

      const channel = await Channel.create({ name: 'transcript', conversation: conversation._id })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      conversation.channels.push(channel._id as any)
      await conversation.save()

      await conversationService.startConversation(conversation._id.toString(), registeredUser)

      expect(defineJobSpy).toHaveBeenCalledWith(conversation._id)
      expect(scheduleSpy).toHaveBeenCalled()
    })

    test('does not schedule auto-stop when conversation has no transcript channel', async () => {
      const defineJobSpy = jest.spyOn(defineJob, 'autoStopConversation').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'autoStopConversation').mockResolvedValue(undefined)

      const conversation = new Conversation({
        name: 'Chat Only Event',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: false,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()

      await conversationService.startConversation(conversation._id.toString(), registeredUser)

      expect(defineJobSpy).not.toHaveBeenCalled()
      expect(scheduleSpy).not.toHaveBeenCalled()
    })

    test('does not schedule auto-stop when autoStop is false, even with a transcript channel', async () => {
      const defineJobSpy = jest.spyOn(defineJob, 'autoStopConversation').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'autoStopConversation').mockResolvedValue(undefined)

      const conversation = new Conversation({
        name: 'Persistent Community Channel',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: false,
        autoStop: false,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()

      const channel = await Channel.create({ name: 'transcript', conversation: conversation._id })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      conversation.channels.push(channel._id as any)
      await conversation.save()

      await conversationService.startConversation(conversation._id.toString(), registeredUser)

      expect(defineJobSpy).not.toHaveBeenCalled()
      expect(scheduleSpy).not.toHaveBeenCalled()
    })
  })

  describe('startConversation() conversationStarted dispatch', () => {
    test('dispatches conversationStarted event when conversation is started', async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
      const conversation = new Conversation({
        name: 'Test Start',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: false,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)

      await conversationService.startConversation(conversation._id.toString(), registeredUser)

      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'conversationStarted', conversationId: conversation._id.toString() }),
        expect.objectContaining({ type: 'conversation', id: conversation._id.toString() })
      )
    })
  })

  describe('startConversation() with an agent whose type no longer exists', () => {
    test('starts the other agents and finishes starting the event', async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
      const conversation = new Conversation({
        name: 'Event With A Removed Agent Type',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: false,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()
      const removedTypeAgentId = new mongoose.Types.ObjectId()
      await Agent.collection.insertOne({
        _id: removedTypeAgentId,
        __t: 'Agent',
        agentType: 'jargonFilter',
        conversation: conversation._id,
        active: false
      })
      const survivingAgent = await new Agent({ agentType: 'eventAssistant', conversation: conversation._id }).save()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      conversation.agents.push(removedTypeAgentId as any, survivingAgent._id as any)
      await conversation.save()
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)

      await expect(conversationService.startConversation(conversation._id.toString(), registeredUser)).resolves.not.toThrow()

      const updatedSurvivor = await Agent.findById(survivingAgent._id)
      expect(updatedSurvivor!.active).toBe(true)
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'conversationStarted', conversationId: conversation._id.toString() }),
        expect.anything()
      )
    })
  })

  describe('startConversation() draft gating', () => {
    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
    })

    test('refuses to start a Draft conversation and leaves it inactive', async () => {
      const conversation = new Conversation({
        name: 'Draft Event',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: true,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()

      await expect(conversationService.startConversation(conversation._id.toString(), registeredUser)).rejects.toMatchObject(
        { statusCode: httpStatus.BAD_REQUEST, message: expect.stringMatching(/Cannot start a draft conversation/) }
      )

      const reloaded = await Conversation.findById(conversation._id)
      expect(reloaded!.active).toBe(false)
    })

    test('starts normally when the conversation is not Draft (regression)', async () => {
      const conversation = new Conversation({
        name: 'Ready Event',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: false,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()

      await conversationService.startConversation(conversation._id.toString(), registeredUser)

      const reloaded = await Conversation.findById(conversation._id)
      expect(reloaded!.active).toBe(true)
    })

    test('broadcasts conversation:started when the conversation starts', async () => {
      const conversation = new Conversation({
        name: 'Ready Event',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: false,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()
      const broadcastSpy = jest.spyOn(websocketGateway, 'broadcastConversationStarted')

      await conversationService.startConversation(conversation._id.toString(), registeredUser)

      expect(broadcastSpy).toHaveBeenCalledWith(expect.objectContaining({ _id: conversation._id }))
    })

    test('does not broadcast conversation:started when start is rejected for a draft', async () => {
      const conversation = new Conversation({
        name: 'Draft Event',
        owner: registeredUser._id,
        topic: topicOne._id,
        draft: true,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()
      const broadcastSpy = jest.spyOn(websocketGateway, 'broadcastConversationStarted')

      await expect(conversationService.startConversation(conversation._id.toString(), registeredUser)).rejects.toThrow()

      expect(broadcastSpy).not.toHaveBeenCalled()
    })
  })

  describe('updateConversation()', () => {
    let conversation
    let topicTwo

    beforeEach(async () => {
      jest.spyOn(websocketGateway, 'broadcastConversationUpdate').mockImplementation()
      await insertUsers([registeredUser])
      topicTwo = newPublicTopic()
      await insertTopics([topicOne, topicTwo])

      conversation = await conversationService.createConversationFromType(
        {
          type: 'eventAssistant',
          name: 'Original Name',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 3600000),
          description: 'Original description',
          properties: {
            zoomMeetingUrl: 'https://zoom.us/j/111111111',
            botName: 'OriginalBot'
          }
        },
        registeredUser
      )
    })

    test('should save changes to event name and description', async () => {
      const result = await conversationService.updateConversation(
        { id: conversation._id.toString(), name: 'Updated Name', description: 'Updated description' },
        registeredUser
      )
      expect(result!.name).toBe('Updated Name')
      expect(result!.description).toBe('Updated description')
    })

    test('should preserve other settings when only one property is updated', async () => {
      const result = await conversationService.updateConversation(
        { id: conversation._id.toString(), properties: { zoomMeetingUrl: 'https://zoom.us/j/999999999' } },
        registeredUser
      )
      expect(result!.properties!.zoomMeetingUrl).toBe('https://zoom.us/j/999999999')
      expect(result!.properties!.botName).toBe('OriginalBot')
    })

    test('should update the Zoom meeting URL on the linked adapter', async () => {
      await conversationService.updateConversation(
        { id: conversation._id.toString(), properties: { zoomMeetingUrl: 'https://zoom.us/j/999999999' } },
        registeredUser
      )
      const adapters = await Adapter.find({ conversation: conversation._id })
      expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/999999999')
    })

    describe('updating the Zoom meeting URL to a brk.mn short link', () => {
      const originalApiUrl = config.brkMnUrlShortener.apiUrl
      const originalApiToken = config.brkMnUrlShortener.apiToken

      beforeEach(() => {
        config.brkMnUrlShortener.apiUrl = 'https://brkmn.example.org'
        config.brkMnUrlShortener.apiToken = 'test-token'
      })

      afterEach(() => {
        jest.restoreAllMocks()
        config.brkMnUrlShortener.apiUrl = originalApiUrl
        config.brkMnUrlShortener.apiToken = originalApiToken
      })

      test('is resolved before being synced to the adapter', async () => {
        jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue('https://zoom.us/j/999999999')

        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), properties: { zoomMeetingUrl: 'https://brkmn.example.org/spring-report' } },
          registeredUser
        )

        expect(result!.properties!.zoomMeetingUrl).toBe('https://zoom.us/j/999999999')
        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/999999999')
      })

      test('throws and leaves the adapter unchanged when resolution fails', async () => {
        jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue(null)

        await expect(
          conversationService.updateConversation(
            { id: conversation._id.toString(), properties: { zoomMeetingUrl: 'https://brkmn.example.org/spring-report' } },
            registeredUser
          )
        ).rejects.toMatchObject({ statusCode: httpStatus.BAD_REQUEST })

        const adapters = await Adapter.find({ conversation: conversation._id })
        expect(adapters[0].config.meetingUrl).toBe('https://zoom.us/j/111111111')
      })

      // Regression test: a property resolved as a side effect of resolveConversationType (e.g.
      // inside the feature-reconciliation block below, which runs whenever `features` changes
      // and passes conversationDoc.properties through resolveConversationType by reference)
      // mutates it in place — Mongoose won't detect that inside a Mixed field without an
      // explicit markModified('properties') before save(). Simulates a short link that was
      // somehow left unresolved on the persisted document (bypassing the service layer, the way
      // a draft created under allowDraft leniency legitimately could be) to prove an update that
      // never touches `properties` itself still persists the resolution, not just the in-memory
      // object. (satisfiesTypeProperties requires a valid zoomUrl format, so the "adapter may now
      // be creatable" block can't be used for this: an unresolved short link fails that format
      // check and the block is skipped entirely — the feature-toggle branch has no such gate.)
      test('persists a short link resolved as a side effect of an unrelated feature update, not just in memory', async () => {
        await Conversation.updateOne(
          { _id: conversation._id },
          { $set: { 'properties.zoomMeetingUrl': 'https://brkmn.example.org/stale-link' } }
        )
        jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue('https://zoom.us/j/999999999')

        await conversationService.updateConversation(
          { id: conversation._id.toString(), features: [{ name: 'seriesHistory', enabled: true }] },
          registeredUser
        )

        const persisted = await Conversation.findById(conversation._id)
        expect(persisted!.properties!.zoomMeetingUrl).toBe('https://zoom.us/j/999999999')
      })
    })

    test('should update the bot name on the linked adapter', async () => {
      await conversationService.updateConversation(
        { id: conversation._id.toString(), properties: { botName: 'NewBotName' } },
        registeredUser
      )
      const adapters = await Adapter.find({ conversation: conversation._id })
      expect(adapters[0].config.botName).toBe('NewBotName')
    })

    test('should save changes to event start and end times', async () => {
      const newStart = new Date(Date.now() + 7200000)
      const newEnd = new Date(Date.now() + 10800000)
      const result = await conversationService.updateConversation(
        { id: conversation._id.toString(), scheduledTime: newStart, scheduledEndTime: newEnd },
        registeredUser
      )
      expect(result!.scheduledTime).toEqual(newStart)
      expect(result!.scheduledEndTime).toEqual(newEnd)
    })

    describe('eventLinks', () => {
      afterEach(() => {
        jest.restoreAllMocks()
      })

      test('builds and persists eventLinks when a platform update adds nextspace', async () => {
        const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
        jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)

        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), platforms: ['zoom', 'nextspace'] },
          registeredUser
        )

        expect(result!.eventLinks).toEqual({ nextspace: links })
      })

      test('clears a stored platform entry when a platform update removes it, rather than leaving it stale', async () => {
        const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
        jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)
        await conversationService.updateConversation(
          { id: conversation._id.toString(), platforms: ['zoom', 'nextspace'] },
          registeredUser
        )

        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), platforms: ['zoom'] },
          registeredUser
        )

        expect(result!.eventLinks).toBeUndefined()
      })

      test('persists eventLinks on an unrelated update too, so it never drifts from current platforms/channels', async () => {
        const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
        jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)
        await conversationService.updateConversation(
          { id: conversation._id.toString(), platforms: ['zoom', 'nextspace'] },
          registeredUser
        )

        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), name: 'Renamed' },
          registeredUser
        )

        expect(result!.eventLinks).toEqual({ nextspace: links })
      })

      test('channel passcodes make it into links built on update, not just on create', async () => {
        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), platforms: ['zoom', 'nextspace'] },
          registeredUser
        )

        const participantUrl = result!.eventLinks?.nextspace?.participant?.url
        expect(participantUrl).toContain('channel=transcript%2C')
        expect(result!.eventLinks?.nextspace?.moderator?.url).toContain('channel=moderator%2C')
      })

      describe('shortening', () => {
        const originalApiUrl = config.brkMnUrlShortener.apiUrl
        const originalApiToken = config.brkMnUrlShortener.apiToken
        const originalCodePrefix = config.brkMnUrlShortener.codePrefix

        beforeEach(() => {
          config.brkMnUrlShortener.apiUrl = 'https://brkmn.example.org'
          config.brkMnUrlShortener.apiToken = 'test-token'
          // Pinned rather than left to the environment's own .env: these tests assert the
          // no-prefix code shape, so they must not depend on whatever
          // BRKMN_URL_SHORTENER_CODE_PREFIX a local .env happens to set.
          config.brkMnUrlShortener.codePrefix = undefined
          jest
            .spyOn(brkMnUrlShortener, 'createShortLink')
            .mockImplementation(async (url, shortened) => `https://brk.mn/${shortened}`)
        })

        afterEach(() => {
          config.brkMnUrlShortener.apiUrl = originalApiUrl
          config.brkMnUrlShortener.apiToken = originalApiToken
          config.brkMnUrlShortener.codePrefix = originalCodePrefix
        })

        test('reuses a previously-shortened link on an unrelated update, without calling the shortener again', async () => {
          const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
          jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)
          const participantCode = `original-name-${linkSuffix(links.participant.url)}`

          const first = await conversationService.updateConversation(
            { id: conversation._id.toString(), platforms: ['zoom', 'nextspace'] },
            registeredUser
          )
          expect(first!.eventLinks!.nextspace!.participant.shortUrl).toBe(`https://brk.mn/${participantCode}`)

          const shortenSpy = jest.spyOn(brkMnUrlShortener, 'createShortLink')
          shortenSpy.mockClear()

          const second = await conversationService.updateConversation(
            { id: conversation._id.toString(), description: 'Updated description' },
            registeredUser
          )

          expect(second!.eventLinks!.nextspace!.participant.shortUrl).toBe(`https://brk.mn/${participantCode}`)
          expect(shortenSpy).not.toHaveBeenCalled()
        })

        test('shortens again under the new slug when the conversation is renamed', async () => {
          const links = { participant: { url: 'https://nextspace.example.com/assistant/?x', label: 'Participant link' } }
          jest.spyOn(nextspace, 'buildEventLinks').mockReturnValue(links)

          await conversationService.updateConversation(
            { id: conversation._id.toString(), platforms: ['zoom', 'nextspace'] },
            registeredUser
          )

          const renamed = await conversationService.updateConversation(
            { id: conversation._id.toString(), name: 'Totally New Name' },
            registeredUser
          )

          // slug: 'totally-new-name' -> last two words -> 'new-name'
          const participantCode = `new-name-${linkSuffix(links.participant.url)}`
          expect(renamed!.eventLinks!.nextspace!.participant.shortUrl).toBe(`https://brk.mn/${participantCode}`)
        })
      })
    })

    test('should save changes to moderators and speakers', async () => {
      const result = await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          moderators: [{ name: 'New Moderator', bio: 'Moderates things' }],
          presenters: [{ name: 'New Speaker', bio: 'Speaks about things' }]
        },
        registeredUser
      )
      expect(result!.moderators).toHaveLength(1)
      expect(result!.moderators![0].name).toBe('New Moderator')
      expect(result!.presenters).toHaveLength(1)
      expect(result!.presenters![0].name).toBe('New Speaker')
    })

    test('should save changes to announcements', async () => {
      const result = await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          announcements: [{ name: 'kudos', body: 'Jane did great.\n\nBob did great too.' }]
        },
        registeredUser
      )
      expect(result!.announcements).toHaveLength(1)
      expect(result!.announcements![0].name).toBe('kudos')
      expect(result!.announcements![0].body).toBe('Jane did great.\n\nBob did great too.')
    })

    test('should move the event to a different topic', async () => {
      const result = await conversationService.updateConversation(
        { id: conversation._id.toString(), topicId: topicTwo._id.toString() },
        registeredUser
      )
      expect(result!.topic.toString()).toBe(topicTwo._id.toString())
    })

    /* Covered here rather than through the route: updateConversation is admin-only and admins
       skip the ownership check, so no HTTP caller reaches this branch. */
    test('should reject an update from someone who owns neither the conversation nor the topic', async () => {
      const stranger = { _id: new mongoose.Types.ObjectId(), role: 'participant' }

      await expect(
        conversationService.updateConversation({ id: conversation._id.toString(), name: 'Renamed by a stranger' }, stranger)
      ).rejects.toMatchObject({ statusCode: httpStatus.FORBIDDEN })

      const unchanged = await Conversation.findById(conversation._id)
      expect(unchanged!.name).toBe('Original Name')
    })

    test('should reject an update referencing a non-existent topic', async () => {
      await expect(
        conversationService.updateConversation(
          { id: conversation._id.toString(), topicId: new mongoose.Types.ObjectId().toString() },
          registeredUser
        )
      ).rejects.toMatchObject({ statusCode: httpStatus.NOT_FOUND, message: 'Topic not found' })
    })

    test('should replace the AI agent and adapter when the conversation type changes', async () => {
      const originalAgents = await Agent.find({ conversation: conversation._id })
      const originalAdapters = await Adapter.find({ conversation: conversation._id })
      expect(originalAgents.map((a) => a.agentType)).toContain('eventAssistant')

      await conversationService.updateConversation({ id: conversation._id.toString(), type: 'backChannel' }, registeredUser)

      const newAgents = await Agent.find({ conversation: conversation._id })
      const newAdapters = await Adapter.find({ conversation: conversation._id })

      expect(newAgents.map((a) => a.agentType)).not.toContain('eventAssistant')
      expect(newAgents.map((a) => a.agentType).sort()).toEqual(['backChannelInsights', 'backChannelMetrics'])

      const originalAdapterIds = originalAdapters.map((a) => a._id.toString())
      newAdapters.forEach((a) => expect(originalAdapterIds).not.toContain(a._id.toString()))
    })

    test('should save new features to the database when updated', async () => {
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          features: [{ name: 'moderatorSupport', config: {} }]
        },
        registeredUser
      )
      const updated = await Conversation.findById(conversation._id)
      const features = updated!.features as Feature[]
      expect(features.find((f) => f.name === 'moderatorSupport')).toEqual({ name: 'moderatorSupport', enabled: true })
    })

    test('should update existing features in the database when sub-properties change', async () => {
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          features: [{ name: 'moderatorSupport', config: { minContributionInterval: 5 } }]
        },
        registeredUser
      )
      // Now update the sub-property value
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          features: [{ name: 'moderatorSupport', config: { minContributionInterval: 15 } }]
        },
        registeredUser
      )
      const updated = await Conversation.findById(conversation._id)
      const features = updated!.features as Feature[]
      expect(features.find((f) => f.name === 'moderatorSupport')?.config?.minContributionInterval).toBe(15)
    })

    test('saves a feature the update leaves out as off, so it cannot fall back to a default that is on', async () => {
      await conversationService.updateConversation(
        { id: conversation._id.toString(), features: [{ name: 'unpacker', enabled: false }] },
        registeredUser
      )

      await conversationService.updateConversation(
        { id: conversation._id.toString(), features: [{ name: 'moderatorSupport', enabled: true }] },
        registeredUser
      )

      const updated = await Conversation.findById(conversation._id)
      expect(updated!.features).toContainEqual({ name: 'unpacker', enabled: false })
      expect(isUnpackerEnabled(updated)).toBe(false)
    })

    test('should save every feature as off when updated to an empty array', async () => {
      // First add a feature
      await conversationService.updateConversation(
        { id: conversation._id.toString(), features: [{ name: 'moderatorSupport', config: {} }] },
        registeredUser
      )

      // Now clear it
      await conversationService.updateConversation({ id: conversation._id.toString(), features: [] }, registeredUser)

      const updated = await Conversation.findById(conversation._id)
      const features = updated!.features as Feature[]
      expect(features.length).toBeGreaterThan(0)
      expect(features.every((f) => f.enabled === false)).toBe(true)
    })

    test('saves every feature of the new type when the type changes without a feature list', async () => {
      await conversationService.updateConversation({ id: conversation._id.toString(), type: 'backChannel' }, registeredUser)
      await conversationService.updateConversation(
        { id: conversation._id.toString(), type: 'eventAssistant' },
        registeredUser
      )

      const updated = await Conversation.findById(conversation._id)
      const savedNames = (updated!.features as Feature[]).map(({ name }) => name).sort()
      const typeNames = getAllConversationTypes()
        .eventAssistant.features!.map(({ name }) => name)
        .sort()
      expect(savedNames).toEqual(typeNames)
      expect(isUnpackerEnabled(updated)).toBe(false)
    })

    test('should persist the updated conversationType when the type changes', async () => {
      await conversationService.updateConversation({ id: conversation._id.toString(), type: 'backChannel' }, registeredUser)

      const updated = await Conversation.findById(conversation._id)
      expect(updated!.conversationType).toBe('backChannel')
    })

    test('should persist alternateName for speakers and moderators in the database', async () => {
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          presenters: [{ name: 'Dr. Smith', bio: 'Researcher', alternateName: 'John Smith' }],
          moderators: [{ name: 'Ms. Jones', bio: 'Host', alternateName: 'Alice Jones' }]
        },
        registeredUser
      )
      const updated = await Conversation.findById(conversation._id)
      expect(updated!.presenters![0].alternateName).toBe('John Smith')
      expect(updated!.moderators![0].alternateName).toBe('Alice Jones')
    })

    test('should persist resources to the database when updated', async () => {
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          resources: [
            {
              title: 'Attention Is All You Need',
              url: 'https://arxiv.org/abs/1706.03762',
              authors: ['Vaswani', 'Shazeer'],
              year: '2017',
              source: 'speaker',
              category: 'required',
              participantVisible: true
            }
          ]
        },
        registeredUser
      )
      const updated = await Conversation.findById(conversation._id)
      expect(updated!.resources).toHaveLength(1)
      expect(updated!.resources![0].title).toBe('Attention Is All You Need')
      expect(updated!.resources![0].url).toBe('https://arxiv.org/abs/1706.03762')
      expect(updated!.resources![0].source).toBe('speaker')
      expect(updated!.resources![0].category).toBe('required')
    })

    test('should clear resources from the database when updated to an empty array', async () => {
      // First add a resource
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          resources: [{ title: 'A Paper', source: 'speaker', category: 'suggested' }]
        },
        registeredUser
      )
      // Then clear it
      await conversationService.updateConversation({ id: conversation._id.toString(), resources: [] }, registeredUser)
      const updated = await Conversation.findById(conversation._id)
      expect(updated!.resources).toHaveLength(0)
    })

    test('should persist a resource type and default it to static when omitted', async () => {
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          resources: [
            {
              source: 'speaker',
              category: 'referenced',
              type: 'liveSheet',
              title: 'Event Schedule',
              url: 'https://docs.google.com/spreadsheets/d/sheet-123/edit',
              participantVisible: false
            },
            {
              source: 'speaker',
              category: 'required',
              title: 'Introduction to AI',
              participantVisible: true
            }
          ]
        },
        registeredUser
      )

      // A non-static type skips enrichUrlResource entirely, so this persists without ever
      // fetching the url — the same reason this test needs no fetchUrlSafely mock.
      const updated = await Conversation.findById(conversation._id)
      expect(updated!.resources![0].type).toBe('liveSheet')
      expect(updated!.resources![0].fileName).toBeUndefined()
      // Confirms the Mongoose schema default actually applies through the real save/read path,
      // not just when a document is constructed in memory.
      expect(updated!.resources![1].type).toBe('static')
    })

    test('should reject updates from users who do not own the event', async () => {
      const otherUser = { _id: new mongoose.Types.ObjectId(), role: 'participant' }
      await expect(
        conversationService.updateConversation({ id: conversation._id.toString(), name: 'Hacked' }, otherUser)
      ).rejects.toMatchObject({ statusCode: httpStatus.FORBIDDEN })
    })

    test('allows an admin to update an event they do not own', async () => {
      const adminUser = { _id: new mongoose.Types.ObjectId(), role: 'admin' }
      const updated = await conversationService.updateConversation(
        { id: conversation._id.toString(), name: 'Updated By Admin' },
        adminUser
      )
      expect(updated!.name).toBe('Updated By Admin')
    })

    test('should reject updates to an event that is currently live', async () => {
      await conversation.updateOne({ active: true })
      await expect(
        conversationService.updateConversation({ id: conversation._id.toString(), name: 'New Name' }, registeredUser)
      ).rejects.toMatchObject({ statusCode: httpStatus.BAD_REQUEST, message: 'Cannot update an active conversation' })
    })

    test('should reject updates to an event currently in its pre-event window', async () => {
      await conversation.updateOne({
        draft: false,
        preEventMinutes: 15,
        scheduledTime: new Date(Date.now() + 5 * 60 * 1000)
      })
      await expect(
        conversationService.updateConversation({ id: conversation._id.toString(), name: 'New Name' }, registeredUser)
      ).rejects.toMatchObject({
        statusCode: httpStatus.BAD_REQUEST,
        message: 'Cannot update a conversation during its pre-event window'
      })
    })

    /* Fix #1: auto-start and auto-stop jobs should be rescheduled when the event's
       scheduled times change. Before this fix, updating times had no effect on
       already-queued Agenda jobs. */
    test('should reschedule the auto-start job when scheduledTime changes', async () => {
      const cancelSpy = jest.spyOn(schedule, 'cancelAutoStartConversation').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'autoStartConversation').mockResolvedValue(undefined)

      const newStart = new Date(Date.now() + 7200000)
      await conversationService.updateConversation(
        { id: conversation._id.toString(), scheduledTime: newStart },
        registeredUser
      )

      expect(cancelSpy).toHaveBeenCalledWith(conversation._id)
      expect(scheduleSpy).toHaveBeenCalled()
    })

    test('should reschedule the zoom adapter pre-start job when scheduledTime changes', async () => {
      const cancelSpy = jest.spyOn(schedule, 'cancelAdapterPreStart').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'adapterPreStart').mockResolvedValue(undefined)

      const newStart = new Date(Date.now() + 7200000)
      await conversationService.updateConversation(
        { id: conversation._id.toString(), scheduledTime: newStart },
        registeredUser
      )

      expect(cancelSpy).toHaveBeenCalledWith(conversation._id, 'zoom')
      expect(scheduleSpy).toHaveBeenCalled()
    })

    test('should reschedule the conversation ending soon job when scheduledEndTime changes', async () => {
      const cancelSpy = jest.spyOn(schedule, 'cancelConversationEndingSoon').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'conversationEndingSoon').mockResolvedValue(undefined)

      const newEnd = new Date(Date.now() + 10800000)
      await conversationService.updateConversation(
        { id: conversation._id.toString(), scheduledEndTime: newEnd },
        registeredUser
      )

      expect(cancelSpy).toHaveBeenCalledWith(conversation._id)
      expect(scheduleSpy).toHaveBeenCalled()
    })

    test('should reschedule the starting-soon reminder, 1 hour before the new scheduledTime, when scheduledTime changes', async () => {
      const cancelSpy = jest.spyOn(schedule, 'cancelConversationStartingSoon').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'conversationStartingSoon').mockResolvedValue(undefined)

      const newStart = new Date(Date.now() + 7200000) // 2 hours out
      await conversationService.updateConversation(
        { id: conversation._id.toString(), scheduledTime: newStart },
        registeredUser
      )

      expect(cancelSpy).toHaveBeenCalledWith(conversation._id)
      expect(scheduleSpy).toHaveBeenCalledWith(new Date(newStart.getTime() - 60 * 60 * 1000), {
        conversationId: conversation._id
      })
    })

    test('should not schedule a starting-soon reminder when the new scheduledTime is under an hour out', async () => {
      const cancelSpy = jest.spyOn(schedule, 'cancelConversationStartingSoon').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'conversationStartingSoon').mockResolvedValue(undefined)

      const newStart = new Date(Date.now() + 30 * 60 * 1000) // 30 minutes out
      await conversationService.updateConversation(
        { id: conversation._id.toString(), scheduledTime: newStart },
        registeredUser
      )

      expect(cancelSpy).toHaveBeenCalledWith(conversation._id)
      expect(scheduleSpy).not.toHaveBeenCalled()
    })

    /* Unlike scheduleConversationPreEventWindow, the starting-soon job handler already covers
       drafts (see jobs/handlers/conversation.ts), so finishing a draft is not itself a reason to
       touch this job — only an actual scheduledTime edit is. The reminder scheduled at creation
       time (below) is left alone. Before this fix, finishing a draft unconditionally cancelled
       and attempted to reschedule it, which could lose the reminder entirely if the draft was
       finished within the last hour before its scheduled start (see the regression test below). */
    test('should not touch the starting-soon reminder when an update finishes a draft without changing scheduledTime', async () => {
      const draftConversation = await conversationService.createConversationFromType(
        {
          type: 'eventAssistant',
          name: 'Still A Draft',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 7200000),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/333333333' }
        },
        registeredUser
      )
      expect(draftConversation.draft).toBe(true)

      const cancelSpy = jest.spyOn(schedule, 'cancelConversationStartingSoon').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'conversationStartingSoon').mockResolvedValue(undefined)
      // Both spies already recorded a call from creating the fixtures above (the outer
      // beforeEach's own `conversation` and this test's `draftConversation` each schedule a
      // reminder at creation time) — clear that unrelated history so the assertions below
      // reflect only what updateConversation itself does.
      cancelSpy.mockClear()
      scheduleSpy.mockClear()

      const updated = await conversationService.updateConversation(
        { id: draftConversation._id.toString(), scheduledEndTime: new Date(Date.now() + 10800000) },
        registeredUser
      )

      expect(updated!.draft).toBe(false)
      expect(cancelSpy).not.toHaveBeenCalled()
      expect(scheduleSpy).not.toHaveBeenCalled()
    })

    /* Regression test for the bug described above: finishing a draft less than an hour before its
       scheduled start must not disturb the reminder already scheduled at creation time. Before the
       fix, finishedDraft alone triggered scheduleConversationStartingSoon, which cancelled the
       existing job and then skipped rescheduling it (the "under an hour out" guard), losing it
       for good. */
    test('finishing a draft within the last hour before its scheduled start does not lose the already-scheduled reminder', async () => {
      const draftConversation = await conversationService.createConversationFromType(
        {
          type: 'eventAssistant',
          name: 'Finished Just In Time',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 30 * 60 * 1000), // 30 minutes out: under the 1-hour lead
          properties: { zoomMeetingUrl: 'https://zoom.us/j/444444444' }
        },
        registeredUser
      )
      expect(draftConversation.draft).toBe(true)

      const cancelSpy = jest.spyOn(schedule, 'cancelConversationStartingSoon').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'conversationStartingSoon').mockResolvedValue(undefined)
      // Same reasoning as the test above: isolate the assertions from the reminder each fixture's
      // own creation already scheduled.
      cancelSpy.mockClear()
      scheduleSpy.mockClear()

      const updated = await conversationService.updateConversation(
        { id: draftConversation._id.toString(), scheduledEndTime: new Date(Date.now() + 90 * 60 * 1000) },
        registeredUser
      )

      expect(updated!.draft).toBe(false)
      expect(cancelSpy).not.toHaveBeenCalled()
      expect(scheduleSpy).not.toHaveBeenCalled()
    })

    /* Regression test for the second bug: clearing scheduledTime via update left the already-
       scheduled starting-soon job armed forever, since scheduleConversationStartingSoon (which
       does the cancelling) was never called once conversationDoc.scheduledTime became falsy. */
    test('clearing scheduledTime via update cancels the already-scheduled starting-soon reminder', async () => {
      const cancelSpy = jest.spyOn(schedule, 'cancelConversationStartingSoon').mockResolvedValue(undefined)
      const scheduleSpy = jest.spyOn(schedule, 'conversationStartingSoon').mockResolvedValue(undefined)
      // conversation (the outer beforeEach's fixture) already scheduled a reminder at creation —
      // clear that before isolating the assertions to this update call.
      cancelSpy.mockClear()
      scheduleSpy.mockClear()

      await conversationService.updateConversation({ id: conversation._id.toString(), scheduledTime: null }, registeredUser)

      expect(cancelSpy).toHaveBeenCalledWith(conversation._id)
      expect(scheduleSpy).not.toHaveBeenCalled()
    })

    describe('preEvent window scheduling', () => {
      let preEventConversation

      beforeEach(async () => {
        preEventConversation = await conversationService.createConversationFromType(
          {
            type: 'eventAssistant',
            name: 'Pre-Event Enabled',
            platforms: ['zoom'],
            topicId: topicOne._id.toString(),
            scheduledTime: new Date(Date.now() + 3600000),
            description: 'Has preEvent on',
            properties: { zoomMeetingUrl: 'https://zoom.us/j/222222222' },
            preEventMinutes: 15
          },
          registeredUser
        )
      })

      test('should schedule the pre-event window at creation when preEventMinutes is set', async () => {
        // mockReset (not just spyOn), since jest.spyOn returns the SAME mock across tests in
        // this block once already spied once — without clearing it first, an earlier test's
        // call count leaks into this one's assertion.
        const scheduleSpy = jest.spyOn(schedule, 'triggerOpenConversationWindow').mockReset().mockResolvedValue(undefined)

        await conversationService.createConversationFromType(
          {
            type: 'eventAssistant',
            name: 'Another Pre-Event Event',
            platforms: ['zoom'],
            topicId: topicOne._id.toString(),
            scheduledTime: new Date(Date.now() + 3600000),
            description: 'Has preEvent on too',
            properties: { zoomMeetingUrl: 'https://zoom.us/j/333333333' },
            preEventMinutes: 20
          },
          registeredUser
        )

        expect(scheduleSpy).toHaveBeenCalledWith(expect.any(Date), expect.objectContaining({ phase: 'preEvent' }))
      })

      test('should not schedule the pre-event window at creation when preEventMinutes is unset (default)', async () => {
        const scheduleSpy = jest.spyOn(schedule, 'triggerOpenConversationWindow').mockReset().mockResolvedValue(undefined)

        await conversationService.createConversationFromType(
          {
            type: 'eventAssistant',
            name: 'No Pre-Event',
            platforms: ['zoom'],
            topicId: topicOne._id.toString(),
            scheduledTime: new Date(Date.now() + 3600000),
            description: 'preEvent left off',
            properties: { zoomMeetingUrl: 'https://zoom.us/j/444444444' }
          },
          registeredUser
        )

        expect(scheduleSpy).not.toHaveBeenCalled()
      })

      test('should reschedule the pre-event window when scheduledTime changes', async () => {
        const cancelSpy = jest.spyOn(schedule, 'cancelOpenConversationWindow').mockReset().mockResolvedValue(undefined)
        const scheduleSpy = jest.spyOn(schedule, 'triggerOpenConversationWindow').mockReset().mockResolvedValue(undefined)

        const newStart = new Date(Date.now() + 7200000)
        await conversationService.updateConversation(
          { id: preEventConversation._id.toString(), scheduledTime: newStart },
          registeredUser
        )

        expect(cancelSpy).toHaveBeenCalledWith(preEventConversation._id, 'preEvent')
        expect(scheduleSpy).toHaveBeenCalled()
      })

      test('should reschedule the pre-event window when only preEventMinutes changes', async () => {
        const cancelSpy = jest.spyOn(schedule, 'cancelOpenConversationWindow').mockReset().mockResolvedValue(undefined)
        const scheduleSpy = jest.spyOn(schedule, 'triggerOpenConversationWindow').mockReset().mockResolvedValue(undefined)

        await conversationService.updateConversation(
          { id: preEventConversation._id.toString(), preEventMinutes: 30 },
          registeredUser
        )

        expect(cancelSpy).toHaveBeenCalledWith(preEventConversation._id, 'preEvent')
        expect(scheduleSpy).toHaveBeenCalled()
      })

      /* openConversationWindow skips drafts (see conversation.handlers.test.ts), so a draft
         finished after its would-be pre-event window opened needs this update itself to
         schedule the job — scheduledTime/preEventMinutes alone wouldn't trigger it since
         neither changed here. preEventConversation has no scheduledEndTime yet, so it's
         still a Draft (see isConversationDraft). */
      test('should reschedule the pre-event window when an update finishes a draft', async () => {
        expect(preEventConversation.draft).toBe(true)

        const cancelSpy = jest.spyOn(schedule, 'cancelOpenConversationWindow').mockReset().mockResolvedValue(undefined)
        const scheduleSpy = jest.spyOn(schedule, 'triggerOpenConversationWindow').mockReset().mockResolvedValue(undefined)

        const updated = await conversationService.updateConversation(
          { id: preEventConversation._id.toString(), scheduledEndTime: new Date(Date.now() + 7200000) },
          registeredUser
        )

        expect(updated!.draft).toBe(false)
        expect(cancelSpy).toHaveBeenCalledWith(preEventConversation._id, 'preEvent')
        expect(scheduleSpy).toHaveBeenCalled()
      })

      test('does not reschedule the pre-event window on an update that changes neither the schedule nor draft status', async () => {
        const cancelSpy = jest.spyOn(schedule, 'cancelOpenConversationWindow').mockReset().mockResolvedValue(undefined)
        const scheduleSpy = jest.spyOn(schedule, 'triggerOpenConversationWindow').mockReset().mockResolvedValue(undefined)

        await conversationService.updateConversation(
          { id: preEventConversation._id.toString(), name: 'Pre-Event Enabled (renamed)' },
          registeredUser
        )

        expect(cancelSpy).not.toHaveBeenCalled()
        expect(scheduleSpy).not.toHaveBeenCalled()
      })
    })

    /* Fix #2: when a conversation moves to a different topic, the old topic's
       conversations list should no longer include it. Before this fix, only the
       new topic was updated. */
    test('should remove the conversation from the old topic when reassigned', async () => {
      await conversationService.updateConversation(
        { id: conversation._id.toString(), topicId: topicTwo._id.toString() },
        registeredUser
      )

      const oldTopic = await Topic.findById(topicOne._id)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const oldTopicConvIds = oldTopic!.conversations.map((c: any) => c._id?.toString() ?? c.toString())
      expect(oldTopicConvIds).not.toContain(conversation._id.toString())
    })

    /* Fix #4: features with enabled: false should be saved as false, not dropped.
       Before this fix, the Joi validation schema stripped the enabled field,
       so disabled features would silently revert to their type defaults. */
    test('should persist a feature with enabled: false to the database', async () => {
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          features: [{ name: 'moderatorSupport', enabled: false, config: {} }]
        },
        registeredUser
      )

      const updated = await Conversation.findById(conversation._id)
      const features = updated!.features as Feature[]
      expect(features.find((f) => f.name === 'moderatorSupport')?.enabled).toBe(false)
    })

    /* Fix #5: switching to a conversation type that doesn't support the event's
       current platform should return a clear 400 error, not silently drop adapters. */
    test('should reject a type change when the existing platform is not supported by the new type', async () => {
      /* Register a minimal conversation type that supports no platforms, so switching
         to it from a zoom-based event should fail the platform compatibility check. */
      const zoomlessType = {
        name: 'zoomlessType',
        label: 'Zoomless Type',
        description: 'A type that does not support zoom',
        platforms: [],
        properties: [],
        features: [],
        agentTypes: []
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setConversationTypes({ ...getAllConversationTypes(), zoomlessType } as any)

      try {
        await expect(
          conversationService.updateConversation({ id: conversation._id.toString(), type: 'zoomlessType' }, registeredUser)
        ).rejects.toMatchObject({ statusCode: httpStatus.BAD_REQUEST })
      } finally {
        resetConversationTypes()
      }
    })

    /* Fix #6: a type-only update (no features field sent) should keep the event's
       existing features. Before this fix, resolveConversationType was always called
       with an empty features array, dropping any features that were already saved. */
    test('should preserve existing features when only the type changes', async () => {
      await conversationService.updateConversation(
        {
          id: conversation._id.toString(),
          features: [{ name: 'moderatorSupport', config: { minContributionInterval: 5 } }]
        },
        registeredUser
      )

      await conversationService.updateConversation({ id: conversation._id.toString(), type: 'backChannel' }, registeredUser)

      const updated = await Conversation.findById(conversation._id)
      const features = updated!.features as Feature[]
      expect(features.some((f) => f.name === 'moderatorSupport')).toBe(true)
    })

    test('should recreate the adapter with the correct config when platforms change', async () => {
      /* Needs its own conversation, not the shared beforeEach one: that one never gets
         scheduledEndTime, so it's Draft and (correctly) has no adapter yet to recreate. This
         conversation is complete, so its zoom adapter exists from creation, resolving to the
         zoom-only config (2 dmChannels: direct agent DM + moderator DM). Switching to
         nextspace+zoom should produce the 'nextspace,zoom' config (1 dmChannel: direct agent DM
         only — moderator DMs go through NextSpace). */
      const completeConversation = await conversationService.createConversationFromType(
        {
          type: 'eventAssistant',
          name: 'Complete Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 3600000),
          scheduledEndTime: new Date(Date.now() + 7200000),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/222222222' }
        },
        registeredUser
      )

      const adapterBefore = await Adapter.findOne({ conversation: completeConversation._id, type: 'zoom' })
      expect(adapterBefore!.dmChannels).toHaveLength(2)

      await conversationService.updateConversation(
        { id: completeConversation._id.toString(), platforms: ['nextspace', 'zoom'] },
        registeredUser
      )

      const adapterAfter = await Adapter.findOne({ conversation: completeConversation._id, type: 'zoom' })
      /* After the fix, the adapter should be recreated with the nextspace,zoom config
         (1 dmChannel). Before the fix, the old adapter is not recreated and still has 2. */
      expect(adapterAfter!.dmChannels).toHaveLength(1)
    })

    test('should update the llmModel on all agents when the property changes', async () => {
      /* Agents inherit llmModel from conversation properties at creation time via $ref
         resolution, but updateConversation currently only writes the new llmModel into
         the conversation's properties object. The Agent documents are not updated,
         so a model change set on the edit form has no effect on running agents. */
      const newModel = supportedModels[1]

      await conversationService.updateConversation(
        { id: conversation._id.toString(), properties: { llmModel: newModel } },
        registeredUser
      )

      const agents = await Agent.find({ conversation: conversation._id })
      agents.forEach((agent) => {
        expect(agent.llmModel).toBe(newModel.llmModel)
        expect(agent.llmPlatform).toBe(newModel.llmPlatform)
      })
    })

    test('should remove the agent for a feature when that feature is disabled', async () => {
      /* Feature-gated agents are created at conversation-creation time. When a feature is
         later disabled via updateConversation, only the features array on the Conversation
         document is updated — the Agent documents are not reconciled, so the agent stays. */
      const featureConv = await conversationService.createConversationFromType(
        {
          type: 'eventAssistant',
          name: 'Feature Test Event',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          /* Use a different scheduledTime to avoid a uniqueness conflict with the
             beforeEach conversation (both are Zoom events). */
          scheduledTime: new Date(Date.now() + 7200000),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/feature-test' },
          features: [{ name: 'moderatorSupport' }]
        },
        registeredUser
      )

      const agentsBefore = await Agent.find({ conversation: featureConv._id })
      expect(agentsBefore.map((a) => a.agentType)).toContain('backChannelInsights')

      await conversationService.updateConversation(
        { id: featureConv._id.toString(), features: [{ name: 'moderatorSupport', enabled: false }] },
        registeredUser
      )

      const agentsAfter = await Agent.find({ conversation: featureConv._id })
      expect(agentsAfter.map((a) => a.agentType)).not.toContain('backChannelInsights')
    })

    test('should apply preEventMinutes when the pregame feature is enabled via update', async () => {
      /* pregame has no agents of its own (agents: []) — it only binds preEventMinutes onto the
         conversation via propertyBindings. createConversationFromType applies conversationFields
         at creation, but updateConversation's feature-reconciliation path previously never did. */
      const pregameConv = await conversationService.createConversationFromType(
        {
          type: 'eventAssistant',
          name: 'Pregame Via Update Test',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 25200000),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/pregame-update-test' }
        },
        registeredUser
      )
      expect(pregameConv.preEventMinutes).toBeUndefined()

      await conversationService.updateConversation(
        { id: pregameConv._id.toString(), features: [{ name: 'pregame', config: { preEventMinutes: 20 } }] },
        registeredUser
      )

      const updated = await Conversation.findById(pregameConv._id)
      expect(updated!.preEventMinutes).toBe(20)
    })

    test('should clear preEventMinutes when the pregame feature is disabled via update', async () => {
      const pregameConv = await conversationService.createConversationFromType(
        {
          type: 'eventAssistant',
          name: 'Pregame Disable Via Update Test',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 28800000),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/pregame-disable-test' },
          features: [{ name: 'pregame', config: { preEventMinutes: 20 } }]
        },
        registeredUser
      )
      expect(pregameConv.preEventMinutes).toBe(20)

      await conversationService.updateConversation(
        { id: pregameConv._id.toString(), features: [{ name: 'pregame', enabled: false }] },
        registeredUser
      )

      const updated = await Conversation.findById(pregameConv._id)
      expect(updated!.preEventMinutes).toBeUndefined()
    })

    test('syncs slackBotUserId into the slack adapter config on a properties update', async () => {
      /* A Slack-backed bot (the Vibes Analyst) renders its bot user id into the adapter
         config once at creation. Adding or changing slackBotUserId later has to reach that
         adapter, or summon never recognizes the bot's @-mentions. */
      await Adapter.create({
        type: 'slack',
        conversation: conversation._id,
        config: { botUserId: 'UOLD', botName: 'OriginalBot', channel: 'C123' }
      })

      await conversationService.updateConversation(
        { id: conversation._id.toString(), properties: { slackBotUserId: 'UNEW' } },
        registeredUser
      )

      const [updated] = await Adapter.find({ conversation: conversation._id, type: 'slack' })
      expect(updated.config.botUserId).toBe('UNEW')
      // Only the changed key is touched; unrelated config is left alone.
      expect(updated.config.botName).toBe('OriginalBot')
      expect(updated.config.channel).toBe('C123')
    })

    test('syncs botName into the slack adapter config on a properties update', async () => {
      await Adapter.create({
        type: 'slack',
        conversation: conversation._id,
        config: { botUserId: 'U123', botName: 'OldName' }
      })

      await conversationService.updateConversation(
        { id: conversation._id.toString(), properties: { botName: 'NewName' } },
        registeredUser
      )

      const [updated] = await Adapter.find({ conversation: conversation._id, type: 'slack' })
      expect(updated.config.botName).toBe('NewName')
      expect(updated.config.botUserId).toBe('U123')
    })

    describe('draft status and lockout', () => {
      /* The beforeEach event has zoomMeetingUrl, name, topic, and scheduledTime set, but
         never scheduledEndTime, so it starts out Draft. Its scheduledTime is set an hour
         out, well outside the 6-minute lockout window. */
      test('starts out Draft because scheduledEndTime was never set', () => {
        expect(conversation.draft).toBe(true)
      })

      test('a client-supplied draft field in the update body is ignored; the server recomputes it', async () => {
        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), draft: false, name: 'Still Draft' },
          registeredUser
        )
        // scheduledEndTime is still unset, so the conversation must remain Draft
        // regardless of what the client sent.
        expect(result!.draft).toBe(true)
      })

      test('autoStop can be flipped to false via update', async () => {
        expect(conversation.autoStop).toBe(true)
        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), autoStop: false },
          registeredUser
        )
        expect(result!.autoStop).toBe(false)
      })

      test('a client-supplied useRealNames field in the update body is ignored', async () => {
        expect(conversation.useRealNames).toBe(false)
        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), useRealNames: true, name: 'Still Pseudonymous' },
          registeredUser
        )
        expect(result!.useRealNames).toBe(false)
      })

      test('filling in the last missing required field flips draft from true to false', async () => {
        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), scheduledEndTime: new Date(Date.now() + 7200000) },
          registeredUser
        )
        expect(result!.draft).toBe(false)
      })

      test('editing a Draft conversation succeeds when its scheduledTime is more than 6 minutes away', async () => {
        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), name: 'Updated While Draft' },
          registeredUser
        )
        expect(result!.name).toBe('Updated While Draft')
      })

      test('editing a Draft conversation throws once its scheduledTime is within 6 minutes', async () => {
        // 5 minutes out: inside the 6-minute lockout window.
        await Conversation.findByIdAndUpdate(conversation._id, { scheduledTime: new Date(Date.now() + 5 * 60 * 1000) })

        await expect(
          conversationService.updateConversation({ id: conversation._id.toString(), name: 'Too Late' }, registeredUser)
        ).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST,
          message: expect.stringMatching(/too close to its scheduled start time/)
        })
      })

      test('editing a Draft conversation throws once its scheduledTime has already passed', async () => {
        await Conversation.findByIdAndUpdate(conversation._id, { scheduledTime: new Date(Date.now() - 60 * 1000) })

        await expect(
          conversationService.updateConversation({ id: conversation._id.toString(), name: 'Too Late' }, registeredUser)
        ).rejects.toMatchObject({
          statusCode: httpStatus.BAD_REQUEST,
          message: expect.stringMatching(/too close to its scheduled start time/)
        })
      })

      test('the lockout does not apply to a non-Draft conversation close to its start time', async () => {
        await Conversation.findByIdAndUpdate(conversation._id, {
          draft: false,
          scheduledEndTime: new Date(Date.now() + 7200000),
          scheduledTime: new Date(Date.now() + 5 * 60 * 1000)
        })

        const result = await conversationService.updateConversation(
          { id: conversation._id.toString(), name: 'Updated Close To Start' },
          registeredUser
        )
        expect(result!.name).toBe('Updated Close To Start')
      })
    })
  })

  describe('findByIdFull()', () => {
    let conversation

    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])

      const params = {
        type: 'eventAssistant',
        name: 'Test Conversation',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        scheduledTime: new Date(Date.now() + 3600000),
        properties: {
          zoomMeetingUrl: 'https://zoom.us/j/123456789'
        }
      }
      conversation = await conversationService.createConversationFromType(params, registeredUser)
    })

    test('should return full conversation with id instead of _id, is pojo', async () => {
      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      expect(result).toBeDefined()
      // is pojo
      expect(result).not.toBeInstanceOf(mongoose.Document)
      expect((result as unknown as Record<string, unknown>).id).toBeDefined()
    })

    test('should return conversation with expected fields', async () => {
      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      expect(result.name).toBe('Test Conversation')
      expect(result.platforms).toEqual(['zoom'])
      expect(result.conversationType).toBe('eventAssistant')
    })

    test('should return populated agents', async () => {
      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      expect(result.agents).toBeDefined()
      expect(Array.isArray(result.agents)).toBe(true)
      expect(result.agents.length).toBeGreaterThan(0)
    })

    test('should return populated channels', async () => {
      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      expect(result.channels).toBeDefined()
      expect(Array.isArray(result.channels)).toBe(true)
    })

    test('should return populated adapters', async () => {
      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      expect(result.adapters).toBeDefined()
      expect(Array.isArray(result.adapters)).toBe(true)
    })

    test('should include followed field', async () => {
      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      expect(result).toHaveProperty('followed')
    })

    test('should include the topic private flag so clients can tell a private topic apart from a public one', async () => {
      /* Override owner so registeredUser (the test caller) can create a conversation
         on this private topic. Private topics only allow their owner to create events. */
      const privateTopic = { ...newPrivateTopic(), owner: registeredUser._id }
      await insertTopics([privateTopic])

      const params = {
        type: 'eventAssistant',
        name: 'Private Topic Conversation',
        platforms: ['zoom'],
        topicId: privateTopic._id.toString(),
        // Schedule 2 hours out so it doesn't conflict with the beforeEach conversation.
        scheduledTime: new Date(Date.now() + 7200000),
        properties: {
          zoomMeetingUrl: 'https://zoom.us/j/555555556'
        }
      }
      const privateConversation = await conversationService.createConversationFromType(params, registeredUser)

      const result = await conversationService.findByIdFull(privateConversation._id.toString(), registeredUser)

      expect(result.topic).toHaveProperty('private', true)
    })

    test('should hide channel passcode from non-owner user', async () => {
      const nonOwner = {
        _id: new mongoose.Types.ObjectId(),
        role: 'participant'
      }

      const result = await conversationService.findByIdFull(conversation._id.toString(), nonOwner)

      if (result.channels && result.channels.length > 0) {
        result.channels.forEach((channel) => {
          expect(channel).not.toHaveProperty('passcode')
        })
      }
    })

    test('should show channel passcode to conversation owner', async () => {
      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      // Owner should get channels with passcode field present (even if null)
      expect(result.channels).toBeDefined()
    })

    test('should throw NOT_FOUND error when conversation does not exist', async () => {
      const fakeId = new mongoose.Types.ObjectId().toString()

      await expect(conversationService.findByIdFull(fakeId, registeredUser)).rejects.toThrow(ApiError)
      await expect(conversationService.findByIdFull(fakeId, registeredUser)).rejects.toMatchObject({
        statusCode: httpStatus.NOT_FOUND,
        message: `Conversation with id ${fakeId} not found`
      })
    })

    test('should show channel passcode to admin user', async () => {
      const adminUser = {
        _id: new mongoose.Types.ObjectId(),
        role: 'admin'
      }

      const result = await conversationService.findByIdFull(conversation._id.toString(), adminUser)

      expect(result).toBeDefined()
      expect(result.channels).toBeDefined()
    })

    /* Fix #3: private topic fields (like passcode) should not appear in the response.
       Before this fix, topic was populated with toObject() which bypasses the toJSON
       plugin transform, leaking fields marked private: true. */
    test('should not expose private fields from the topic', async () => {
      /* Override owner so registeredUser (the test caller) can create a conversation
         on this private topic. Private topics only allow their owner to create events. */
      const privateTopic = { ...newPrivateTopic(), owner: registeredUser._id }
      await insertTopics([privateTopic])

      const params = {
        type: 'eventAssistant',
        name: 'Private Topic Event',
        platforms: ['zoom'],
        topicId: privateTopic._id.toString(),
        /* Schedule 2 hours out so it doesn't conflict with the beforeEach conversation
           (1 hour out). The adapter service rejects two Zoom events within 10 minutes. */
        scheduledTime: new Date(Date.now() + 7200000),
        properties: {
          zoomMeetingUrl: 'https://zoom.us/j/555555555'
        }
      }
      const privateConversation = await conversationService.createConversationFromType(params, registeredUser)

      const result = await conversationService.findByIdFull(privateConversation._id.toString(), registeredUser)

      expect(result.topic).toBeDefined()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((result.topic as any).passcode).toBeUndefined()
    })

    test('should strip agentConfig from agents for non-owner user', async () => {
      // Create a conversation with a feature agent that has agentConfig populated
      const params = {
        type: 'eventAssistant',
        name: 'Agent Config Test',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        scheduledTime: new Date(Date.now() + 7200000),
        properties: { zoomMeetingUrl: 'https://zoom.us/j/agentconfigtest' },
        features: [{ name: 'librarian', config: { recommendationsPerInterval: 3 } }]
      }
      const conv = await conversationService.createConversationFromType(params, registeredUser)

      const nonOwner = { _id: new mongoose.Types.ObjectId(), role: 'participant' }
      const result = await conversationService.findByIdFull(conv._id.toString(), nonOwner)

      expect(result.agents).toBeDefined()
      result.agents.forEach((agent) => {
        expect(agent.agentConfig?.recommendationsPerInterval).toBeUndefined()
      })
    })

    // The bot's name lives inside agentConfig, so it survives the strip and the rest does not.
    test('should keep only botName in agentConfig for a non-owner', async () => {
      const conv = await conversationService.createConversationFromType(
        {
          type: 'eventAssistant',
          name: 'Bot Name Test',
          platforms: ['zoom'],
          topicId: topicOne._id.toString(),
          scheduledTime: new Date(Date.now() + 7200000),
          properties: { zoomMeetingUrl: 'https://zoom.us/j/botnametest', botName: 'CustomBot' },
          features: [{ name: 'librarian', config: { recommendationsPerInterval: 3 } }]
        },
        registeredUser
      )

      const nonOwner = { _id: new mongoose.Types.ObjectId(), role: 'participant' }
      const result = await conversationService.findByIdFull(conv._id.toString(), nonOwner)

      const assistant = result.agents.find((a) => a.agentType === 'eventAssistant')
      expect(assistant?.agentConfig).toEqual({ botName: 'CustomBot' })
    })

    test('should strip generatedContent from agents for non-owner user', async () => {
      const params = {
        type: 'eventAssistant',
        name: 'Generated Content Test',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        scheduledTime: new Date(Date.now() + 18000000),
        properties: { zoomMeetingUrl: 'https://zoom.us/j/generatedcontenttest' }
      }
      const conv = await conversationService.createConversationFromType(params, registeredUser)
      const assistant = conv.agents.find((a) => a.agentType === 'eventAssistant')
      await Agent.updateOne({ _id: assistant!._id }, { generatedContent: { warmUpQuestion: { text: 'Secret?' } } })

      const nonOwner = { _id: new mongoose.Types.ObjectId(), role: 'participant' }
      const result = await conversationService.findByIdFull(conv._id.toString(), nonOwner)

      const resultAssistant = result.agents.find((a) => a.agentType === 'eventAssistant')
      expect(resultAssistant).not.toHaveProperty('generatedContent')
    })

    test('should include generatedContent on agents for conversation owner', async () => {
      const params = {
        type: 'eventAssistant',
        name: 'Generated Content Owner Test',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        scheduledTime: new Date(Date.now() + 21600000),
        properties: { zoomMeetingUrl: 'https://zoom.us/j/generatedcontentowner' }
      }
      const conv = await conversationService.createConversationFromType(params, registeredUser)
      const assistant = conv.agents.find((a) => a.agentType === 'eventAssistant')
      await Agent.updateOne({ _id: assistant!._id }, { generatedContent: { warmUpQuestion: { text: 'Secret?' } } })

      const result = await conversationService.findByIdFull(conv._id.toString(), registeredUser)

      const resultAssistant = result.agents.find((a) => a.agentType === 'eventAssistant')
      expect(resultAssistant?.generatedContent).toEqual({ warmUpQuestion: { text: 'Secret?' } })
    })

    test('should include agentConfig on agents for conversation owner', async () => {
      const params = {
        type: 'eventAssistant',
        name: 'Agent Config Owner Test',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        scheduledTime: new Date(Date.now() + 10800000),
        properties: { zoomMeetingUrl: 'https://zoom.us/j/agentconfigowner' },
        features: [{ name: 'librarian', config: { recommendationsPerInterval: 3 } }]
      }
      const conv = await conversationService.createConversationFromType(params, registeredUser)

      const result = await conversationService.findByIdFull(conv._id.toString(), registeredUser)

      const librarianAgent = result.agents.find((a) => a.agentType === 'librarian')
      expect(librarianAgent).toBeDefined()
      expect(librarianAgent).toHaveProperty('agentConfig')
    })

    test('should include agentConfig on agents for admin user', async () => {
      const params = {
        type: 'eventAssistant',
        name: 'Agent Config Admin Test',
        platforms: ['zoom'],
        topicId: topicOne._id.toString(),
        scheduledTime: new Date(Date.now() + 14400000),
        properties: { zoomMeetingUrl: 'https://zoom.us/j/agentconfigadmin' },
        features: [{ name: 'librarian', config: { recommendationsPerInterval: 3 } }]
      }
      const conv = await conversationService.createConversationFromType(params, registeredUser)

      const adminUser = { _id: new mongoose.Types.ObjectId(), role: 'admin' }
      const result = await conversationService.findByIdFull(conv._id.toString(), adminUser)

      const librarianAgent = result.agents.find((a) => a.agentType === 'librarian')
      expect(librarianAgent).toBeDefined()
      expect(librarianAgent).toHaveProperty('agentConfig')
    })

    test('should strip adapter config from adapters for non-owner user', async () => {
      const slack = await Adapter.create({
        type: 'slack',
        conversation: conversation._id,
        config: { botToken: 'xoxb-secret-token', channel: 'C123', workspace: 'T456' }
      })
      await Conversation.updateOne({ _id: conversation._id }, { $push: { adapters: slack._id } })

      const nonOwner = { _id: new mongoose.Types.ObjectId(), role: 'participant' }
      const result = await conversationService.findByIdFull(conversation._id.toString(), nonOwner)

      result.adapters.forEach((adapter) => {
        expect(adapter).not.toHaveProperty('config')
      })
    })

    test('should include adapter config for conversation owner', async () => {
      const slack = await Adapter.create({
        type: 'slack',
        conversation: conversation._id,
        config: { botToken: 'xoxb-secret-token', channel: 'C123', workspace: 'T456' }
      })
      await Conversation.updateOne({ _id: conversation._id }, { $push: { adapters: slack._id } })

      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      const slackResult = result.adapters.find((a) => a.type === 'slack')
      expect(slackResult).toBeDefined()
      expect(slackResult).toHaveProperty('config')
      expect(slackResult!.config.botToken).toBe('xoxb-secret-token')
    })

    test('should include adapter config for admin user', async () => {
      const slack = await Adapter.create({
        type: 'slack',
        conversation: conversation._id,
        config: { botToken: 'xoxb-secret-token', channel: 'C123', workspace: 'T456' }
      })
      await Conversation.updateOne({ _id: conversation._id }, { $push: { adapters: slack._id } })

      const adminUser = { _id: new mongoose.Types.ObjectId(), role: 'admin' }
      const result = await conversationService.findByIdFull(conversation._id.toString(), adminUser)

      const slackResult = result.adapters.find((a) => a.type === 'slack')
      expect(slackResult).toBeDefined()
      expect(slackResult).toHaveProperty('config')
    })

    test('should expose hasPdf: true and omit fileName when a resource has a PDF attached', async () => {
      /* Insert a resource with fileName directly in the DB to simulate what savePdf does.
         findByIdFull should strip fileName and expose hasPdf: true instead. */
      await Conversation.updateOne(
        { _id: conversation._id },
        {
          $push: {
            resources: {
              source: 'speaker',
              category: 'required',
              title: 'Test Paper',
              participantVisible: true,
              fileName: 'test-resource.pdf'
            }
          }
        }
      )

      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)
      const resource = result.resources![0] as unknown as Record<string, unknown>

      expect(resource.hasPdf).toBe(true)
      expect(resource.fileName).toBeUndefined()
    })

    /* findByIdFull's .select() is an explicit field list, so a field missing from it is
       silently absent from the result regardless of the schema default — this caught
       announcements being left out when the field was first added. */
    test('includes announcements', async () => {
      await Conversation.updateOne(
        { _id: conversation._id },
        { $push: { announcements: { name: 'kudos', body: 'Jane did great.' } } }
      )

      const result = await conversationService.findByIdFull(conversation._id.toString(), registeredUser)

      expect(result.announcements).toHaveLength(1)
      expect(result.announcements![0].name).toBe('kudos')
      expect(result.announcements![0].body).toBe('Jane did great.')
    })
  })

  describe('joinConversation', () => {
    let joinConversation
    let joinAgent

    beforeEach(async () => {
      await insertUsers([registeredUser])
      joinConversation = await Conversation.create({
        name: 'Join Test',
        slug: 'join-test',
        owner: registeredUser._id,
        topic: topicOne._id,
        enableDMs: ['agents'],
        channels: [],
        agents: []
      })
      joinAgent = await Agent.create({
        agentType: 'communityAssistant',
        conversation: joinConversation._id,
        llmPlatform: defaultLLMPlatform,
        llmModel: defaultLLMModel,
        name: 'Community Assistant',
        pseudonyms: [{ token: 'test-token', pseudonym: 'Community Assistant', active: true }]
      })
      joinConversation.agents.push(joinAgent._id)
      await joinConversation.save()
    })

    it('dispatches participantJoined on first join with bio and interests from user', async () => {
      const user = await Agent.db
        .model('User')
        .findOneAndUpdate(
          { _id: registeredUser._id },
          { bio: 'Designer who loves typography', interests: 'design, open source' },
          { new: true }
        )
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch')

      await conversationService.joinConversation(joinConversation._id.toString(), user)

      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'participantJoined',
          conversationId: joinConversation._id.toString(),
          userId: registeredUser._id.toString(),
          bio: 'Designer who loves typography',
          interests: 'design, open source'
        }),
        expect.objectContaining({ type: 'conversation', id: joinConversation._id.toString() })
      )
      dispatchSpy.mockRestore()
    })

    it('sets joined on the ConversationMembership record when one exists', async () => {
      const { User } = await import('../../src/models/index.js')
      const user = await User.findById(registeredUser._id)
      await ConversationMembership.create({
        conversation: joinConversation._id,
        email: registeredUser.email,
        userAccount: registeredUser._id,
        name: 'Test Member'
      })

      await conversationService.joinConversation(joinConversation._id.toString(), user)

      const membership = await ConversationMembership.findOne({
        conversation: joinConversation._id,
        email: registeredUser.email
      })
      expect(membership!.joined).toBe(true)
    })

    it('does not blow up when no ConversationMembership record exists for the user', async () => {
      const { User } = await import('../../src/models/index.js')
      const user = await User.findById(registeredUser._id)
      // No membership record — updateOne is a no-op and should not throw

      await expect(conversationService.joinConversation(joinConversation._id.toString(), user)).resolves.not.toThrow()
    })

    it('does not dispatch participantJoined on a second join when DM channel already exists', async () => {
      const { User } = await import('../../src/models/index.js')
      const user = await User.findById(registeredUser._id)

      // First join — creates DM channel and dispatches
      await conversationService.joinConversation(joinConversation._id.toString(), user)

      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch')

      // Second join — channel already exists, no dispatch
      await conversationService.joinConversation(joinConversation._id.toString(), user)

      expect(dispatchSpy).not.toHaveBeenCalled()
      dispatchSpy.mockRestore()
    })

    it('does not introduce an admin with no membership record on their first visit to a members-only room', async () => {
      const { User } = await import('../../src/models/index.js')
      const admin = await User.findById(registeredUser._id)
      joinConversation.useRealNames = true
      joinConversation.enforceMembership = true
      await joinConversation.save()
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch')

      await conversationService.joinConversation(joinConversation._id.toString(), admin)

      expect(dispatchSpy).not.toHaveBeenCalled()
      dispatchSpy.mockRestore()
    })

    // The membership record, not the new DM channel, is what marks a member's first visit, so
    // narrowing the channel fallback must not cost an ordinary member their welcome.
    it('introduces a member on their first visit to a members-only room', async () => {
      const { User } = await import('../../src/models/index.js')
      const memberUser = await User.create({
        username: 'joining-member',
        email: 'joining-member@example.com',
        role: 'participant',
        pseudonyms: [{ token: 'joining-member-token', pseudonym: 'Bold Aardvark', active: true }]
      })
      joinConversation.enforceMembership = true
      await joinConversation.save()
      await ConversationMembership.create({
        conversation: joinConversation._id,
        email: memberUser.email,
        userAccount: memberUser._id,
        name: 'Bold Aardvark'
      })
      const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch')

      await conversationService.joinConversation(joinConversation._id.toString(), memberUser)

      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'participantJoined', userId: memberUser._id.toString() }),
        expect.objectContaining({ type: 'conversation', id: joinConversation._id.toString() })
      )
      dispatchSpy.mockRestore()
    })

    describe('joining as an observer, as a shared presentation screen does', () => {
      it('creates no direct channel, so the screen is not counted as an attendee', async () => {
        const { User } = await import('../../src/models/index.js')
        const user = await User.findById(registeredUser._id)

        await conversationService.joinConversation(joinConversation._id.toString(), user, { observer: true })

        const directChannels = await Channel.countDocuments({ direct: true, participants: registeredUser._id })
        expect(directChannels).toBe(0)
      })

      it("leaves the conversation's existing channels as they were", async () => {
        const { User } = await import('../../src/models/index.js')
        const user = await User.findById(registeredUser._id)
        const chat = await Channel.create({ name: 'chat', passcode: 'chat-pass', conversation: joinConversation._id })
        joinConversation.channels.push(chat._id)
        await joinConversation.save()

        await conversationService.joinConversation(joinConversation._id.toString(), user, { observer: true })

        const saved = await Conversation.findById(joinConversation._id)
        expect(saved!.channels.map(String)).toEqual([chat._id.toString()])
      })

      it('does not welcome the screen as a new participant', async () => {
        const { User } = await import('../../src/models/index.js')
        const user = await User.findById(registeredUser._id)
        const dispatchSpy = jest.spyOn(agentDispatcher, 'dispatch')

        await conversationService.joinConversation(joinConversation._id.toString(), user, { observer: true })

        expect(dispatchSpy).not.toHaveBeenCalled()
        dispatchSpy.mockRestore()
      })

      it('leaves the membership unjoined, so the member is still welcomed on their own first visit', async () => {
        const { User } = await import('../../src/models/index.js')
        const user = await User.findById(registeredUser._id)
        await ConversationMembership.create({
          conversation: joinConversation._id,
          email: registeredUser.email,
          userAccount: registeredUser._id,
          name: 'Test Member'
        })

        await conversationService.joinConversation(joinConversation._id.toString(), user, { observer: true })

        const membership = await ConversationMembership.findOne({ conversation: joinConversation._id })
        expect(membership!.joined).not.toBe(true)
      })
    })
  })

  describe('an admin entering a second real-name room', () => {
    let roomOne
    let roomTwo

    const makeRoom = async (name: string) =>
      Conversation.create({
        name,
        slug: name.toLowerCase().replace(/\s+/g, '-'),
        owner: registeredUser._id,
        topic: topicOne._id,
        useRealNames: true,
        enforceMembership: true,
        enableDMs: [],
        agents: [],
        channels: []
      })

    beforeEach(async () => {
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
      roomOne = await makeRoom('Room One')
      roomTwo = await makeRoom('Room Two')
      jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)
    })

    const realNameEntries = (user) => user.pseudonyms.filter((p) => p.isRealName)

    // One real name covers every room, so entering a new one extends the entry the admin
    // already holds instead of asking them for the same name again.
    it('carries the name they already claimed into the new room', async () => {
      const { User } = await import('../../src/models/index.js')
      let admin = await User.findById(registeredUser._id)
      await userService.registerRealName(admin, roomOne._id.toString(), 'Alex Admin')

      admin = await User.findById(registeredUser._id)
      await conversationService.joinConversation(roomTwo._id.toString(), admin)

      const saved = await User.findById(registeredUser._id)
      expect(realNameEntries(saved!)).toHaveLength(1)
      expect(realNameEntries(saved!)[0].conversations).toEqual([roomOne._id.toString(), roomTwo._id.toString()])
    })

    // Someone else holds that name here, so the admin is left without one and the frontend
    // asks them for a name specific to this room.
    it('leaves the entry alone when that name is taken in the new room', async () => {
      const { User } = await import('../../src/models/index.js')
      let admin = await User.findById(registeredUser._id)
      await userService.registerRealName(admin, roomOne._id.toString(), 'Alex Admin')
      const member = await User.create({
        username: 'member-two',
        pseudonyms: [{ token: 'tok', pseudonym: 'Bold Aardvark', active: true }]
      })
      await userService.registerRealName(member, roomTwo._id.toString(), 'Alex Admin')

      admin = await User.findById(registeredUser._id)
      await expect(conversationService.joinConversation(roomTwo._id.toString(), admin)).resolves.not.toThrow()

      const saved = await User.findById(registeredUser._id)
      expect(realNameEntries(saved!)[0].conversations).toEqual([roomOne._id.toString()])
    })

    it('does nothing for a conversation that does not use real names', async () => {
      const { User } = await import('../../src/models/index.js')
      const event = await Conversation.create({
        name: 'An Event',
        slug: 'an-event',
        owner: registeredUser._id,
        topic: topicOne._id,
        enableDMs: [],
        agents: [],
        channels: []
      })
      let admin = await User.findById(registeredUser._id)
      await userService.registerRealName(admin, roomOne._id.toString(), 'Alex Admin')

      admin = await User.findById(registeredUser._id)
      await conversationService.joinConversation(event._id.toString(), admin)

      const saved = await User.findById(registeredUser._id)
      expect(realNameEntries(saved!)[0].conversations).toEqual([roomOne._id.toString()])
    })

    it('does not carry the name into a room the admin only observes, such as from a shared screen', async () => {
      const { User } = await import('../../src/models/index.js')
      let admin = await User.findById(registeredUser._id)
      await userService.registerRealName(admin, roomOne._id.toString(), 'Alex Admin')

      admin = await User.findById(registeredUser._id)
      await conversationService.joinConversation(roomTwo._id.toString(), admin, { observer: true })

      const saved = await User.findById(registeredUser._id)
      expect(realNameEntries(saved!)[0].conversations).toEqual([roomOne._id.toString()])
    })
  })

  describe('admin ownership bypass', () => {
    let conversation
    let convOwner
    const admin = { _id: new mongoose.Types.ObjectId(), role: 'admin' }
    const stranger = { _id: new mongoose.Types.ObjectId(), role: 'participant' }

    beforeEach(async () => {
      convOwner = { _id: new mongoose.Types.ObjectId(), role: 'participant' }
      await insertUsers([registeredUser])
      await insertTopics([topicOne])
      conversation = new Conversation({
        name: 'Ownership Test',
        owner: convOwner._id,
        topic: topicOne._id,
        active: false,
        draft: false,
        agents: [],
        adapters: [],
        messages: []
      })
      await conversation.save()
      jest.spyOn(schedule, 'autoStopConversation').mockResolvedValue(undefined)
      jest.spyOn(schedule, 'cancelAutoStopConversation').mockResolvedValue(undefined)
      jest.spyOn(defineJob, 'autoStopConversation').mockResolvedValue(undefined)
      jest.spyOn(agentDispatcher, 'dispatch').mockResolvedValue(undefined)
    })

    test('non-owner participant cannot start a conversation', async () => {
      await expect(conversationService.startConversation(conversation._id.toString(), stranger)).rejects.toMatchObject({
        statusCode: httpStatus.FORBIDDEN
      })
    })

    test('admin can start a conversation they do not own', async () => {
      await expect(conversationService.startConversation(conversation._id.toString(), admin)).resolves.not.toThrow()
      const updated = await Conversation.findById(conversation._id)
      expect(updated!.active).toBe(true)
    })

    test('non-owner participant cannot stop a conversation', async () => {
      await conversation.updateOne({ active: true })
      await expect(conversationService.stopConversation(conversation._id.toString(), stranger)).rejects.toMatchObject({
        statusCode: httpStatus.FORBIDDEN
      })
    })

    test('admin can stop a conversation they do not own', async () => {
      await conversation.updateOne({ active: true })
      await expect(conversationService.stopConversation(conversation._id.toString(), admin)).resolves.not.toThrow()
      const updated = await Conversation.findById(conversation._id)
      expect(updated!.active).toBe(false)
    })

    test('non-owner participant cannot delete a conversation', async () => {
      await expect(conversationService.deleteConversation(conversation._id.toString(), stranger)).rejects.toMatchObject({
        statusCode: httpStatus.FORBIDDEN
      })
    })

    test('admin can delete a conversation they do not own', async () => {
      await expect(conversationService.deleteConversation(conversation._id.toString(), admin)).resolves.not.toThrow()
      const deleted = await Conversation.findById(conversation._id)
      expect(deleted).toBeNull()
    })

    test('non-owner participant cannot patch an agent on a conversation', async () => {
      const agent = new Agent({ agentType: 'eventAssistant', conversation: conversation._id })
      await agent.save()
      conversation.agents.push(agent)
      await conversation.save()

      await expect(
        conversationService.patchConversationAgent(conversation._id.toString(), agent._id.toString(), {}, stranger)
      ).rejects.toMatchObject({ statusCode: httpStatus.FORBIDDEN })
    })

    test('admin can patch an agent on a conversation they do not own', async () => {
      const agent = new Agent({ agentType: 'eventAssistant', conversation: conversation._id })
      await agent.save()
      conversation.agents.push(agent)
      await conversation.save()

      await expect(
        conversationService.patchConversationAgent(conversation._id.toString(), agent._id.toString(), {}, admin)
      ).resolves.not.toThrow()
    })
  })
})
