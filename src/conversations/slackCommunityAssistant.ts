import { supportedModels } from '../agents/helpers/getModelChat.js'
import { AdapterChannelConfig, ConversationType, Direction } from '../types/index.types.js'
import config from '../config/config.js'

const slackCommunityAssistant: ConversationType = {
  name: 'slackCommunityAssistant',
  label: 'Community Assistant',
  description:
    'A configurable AI assistant that helps community members with questions and discussion, with access to community-specific tools such as event history and archive search, accessible via a shared Slack channel',
  platforms: [{ name: 'slack', label: 'Slack' }],
  properties: [
    {
      name: 'slackChannel',
      label: 'Slack Channel ID',
      description: 'The ID of the Slack Channel the chatbot participates in (starts with C- or G-)',
      required: true,
      type: 'string'
    },
    {
      name: 'slackWorkspace',
      label: 'Slack Workspace ID',
      description: 'The Slack workspace (team) ID (starts with T-)',
      required: true,
      type: 'string'
    },
    {
      name: 'slackBotToken',
      label: 'Slack Bot Token',
      description: 'The Bot User OAuth token for the Slack app (starts with xoxb-)',
      required: true,
      type: 'string'
    },
    {
      name: 'slackBotUserId',
      label: 'Slack Bot User ID',
      description: 'The user ID for the bot in Slack (starts with U-), used for routing incoming messages',
      required: false,
      type: 'string'
    },
    {
      name: 'slackSigningSecret',
      label: 'Slack App Signing Secret',
      description: 'The signing secret for the Slack app. Defaults to the system-wide signing secret if not provided.',
      required: false,
      type: 'string'
    },
    {
      name: 'slackAppKey',
      label: 'Slack App Key in Webhook',
      description:
        'The app key for the Slack app, used as last part of the webhook URL to route incoming messages to the appropriate adapter.',
      required: false,
      type: 'string'
    },
    {
      name: 'botName',
      label: 'Bot Name',
      description: 'The display name for the bot',
      required: false,
      type: 'string',
      default: config.conversationBotName
    },
    {
      name: 'llmModel',
      label: 'Model that your agents will use',
      required: false,
      type: 'enum',
      options: supportedModels,
      validationKeys: ['llmModel', 'llmPlatform']
    },
    {
      name: 'notifications',
      label: 'Notifications',
      description: 'Notification types the assistant will post. Available: event_ended. Defaults to event_ended.',
      required: false,
      type: 'object',
      default: ['event_ended']
    },
    {
      name: 'tools',
      label: 'Enabled Tools',
      description:
        "Tool names the assistant can use. Available: web_search, event_history, bkc_archive_wiki, member_bio, resource_search, read_spreadsheet, read_live_page. The last two, and web_search's domain restriction, are driven by this room's resources rather than a separate field here: add a resource with type liveSheet/livePage/searchDomain (via the resources editor) to activate them. Defaults to all.",
      required: false,
      type: 'object'
    },
    {
      name: 'topicIds',
      label: 'Event Series IDs',
      description:
        'IDs of topic series the assistant can search (used when event_history tool is enabled). Leave empty to search all public topics.',
      required: false,
      type: 'object'
    },
    {
      name: 'agentDMs',
      label: 'Enable Agent DMs',
      description:
        'Allow users to DM the community assistant directly. Multiple conversations in the same workspace/app may enable this — a DM is routed to whichever community the sender is a member of.',
      required: false,
      type: 'boolean',
      default: false
    },
    {
      name: 'periodicMemberIntros',
      label: 'Periodic Member Introductions',
      description: 'Post periodic group introductions for unintroduced members. Defaults to enabled.',
      required: false,
      type: 'boolean',
      default: true
    },
    {
      name: 'groupChatName',
      label: 'Group Chat Name',
      description:
        'The human-readable name of the group channel (e.g. #community-chat). When set, the assistant uses this name in context so it can correctly identify the channel when users refer to it by name.',
      required: false,
      type: 'string'
    },
    {
      name: 'proactiveCronExpression',
      label: 'Proactive Facilitation Schedule (cron)',
      description: 'Standard 5-field cron expression for how often the assistant checks for a facilitation opportunity.',
      required: false,
      type: 'string',
      default: '0 11 * * *'
    },
    {
      name: 'proactiveCronTimezone',
      label: 'Proactive Facilitation Schedule Timezone',
      required: false,
      type: 'string',
      default: 'America/New_York'
    }
  ],
  // internal
  agents: [
    {
      name: 'communityAssistant',
      properties: [
        { $ref: 'llmModel.llmModel' },
        { $ref: 'llmModel.llmPlatform' },
        { $ref: 'botName', as: 'agentConfig.botName' },
        { $ref: 'notifications', as: 'agentConfig.notifications' },
        { $ref: 'tools', as: 'agentConfig.tools' },
        { $ref: 'topicIds', as: 'agentConfig.topicIds' },
        { $ref: 'periodicMemberIntros', as: 'agentConfig.periodicMemberIntros' },
        { $ref: 'groupChatName', as: 'agentConfig.groupChatName' }
      ]
    },
    {
      // cron, not periodic — avoids drift from rescheduling relative to "now" after every
      // process restart. Every triggers.* path below must be set explicitly (including the
      // top-level conversationHistorySettings binding further down), or it bypasses defaultTriggers.
      name: 'proactiveGroupAgent',
      properties: [
        { $ref: 'llmModel.llmModel' },
        { $ref: 'llmModel.llmPlatform' },
        { $ref: 'topicIds', as: 'agentConfig.topicIds' },
        { $ref: 'proactiveCronExpression', as: 'triggers.cron.expression' },
        { $ref: 'proactiveCronTimezone', as: 'triggers.cron.timezone' },
        // evaluate() only counts chat inside this window as recent. The type's 10-minute default
        // suits a 2-minute live-event timer; a daily cron needs a day, or it misses earlier chat.
        {
          name: 'proactiveActivityWindowMinutes',
          required: false,
          type: 'number',
          default: 24 * 60,
          as: 'agentConfig.transcriptWindow'
        },
        // This conversation has no 'transcript' channel, so scope history to 'chat'.
        {
          name: 'proactiveHistoryChannels',
          required: false,
          type: 'array',
          default: ['chat'],
          as: 'conversationHistorySettings.channels'
        }
      ]
    }
  ],
  enableDMs: ['agents'],
  channels: [{ name: 'chat' }],
  adapters: {
    slack: {
      type: 'slack',
      config: {
        channel: '{{{properties.slackChannel}}}',
        workspace: '{{{properties.slackWorkspace}}}',
        botToken: '{{{properties.slackBotToken}}}',
        botUserId: '{{{properties.slackBotUserId}}}', // for normalizing incoming messages
        botName: '{{{properties.botName}}}',
        signingSecret: '{{{properties.slackSigningSecret}}}',
        appKey: '{{{properties.slackAppKey}}}',
        // Lets Slack channel membership double as this conversation's ConversationMembership
        // roster (see participantJoined in adapters/slack/index.ts) — the data DM/App Home
        // routing matches against once a workspace runs more than one community.
        trackChannelMembership: true
      },
      chatChannels: [
        {
          name: 'chat',
          direction: Direction.BOTH
        }
      ],
      // Handlebars conditional: resolves to the dmChannels array when agentDMs is true,
      // empty string when false. removeEmptyValues strips the empty string so the adapter
      // is created without dmChannels at all when DMs aren't wanted for this community.
      dmChannels:
        '{{#if properties.agentDMs}}[{"direct":true,"agent":"communityAssistant","direction":"both"}]{{/if}}' as unknown as AdapterChannelConfig[]
    }
  }
}

export default slackCommunityAssistant
