import path from 'path'
import dotenv from 'dotenv'
import Joi from 'joi'
import { availableParallelism } from 'node:os'

const env = '.env'
dotenv.config({ path: `${process.cwd()}/${env}` })

/**
 * Parses the SYSTEM_USERS env var (username[:role[:password]], semicolon-separated) into
 * plain {username, role?, password?} entries. Purely structural — password strength is
 * enforced downstream, in ensureSystemUsers, where the rest of the system-user business
 * rules live.
 *
 * Splits only on the first two colons — entry.split(':') would otherwise silently truncate
 * a password containing a colon (e.g. "name:role:pass:word" would drop ":word").
 *
 * Entries are semicolon-separated, not comma-separated, specifically so a password can
 * contain a comma without being mistaken for an entry boundary — a comma-separated password
 * like "pa,ss1234" would otherwise silently split into two bogus entries.
 *
 * Exported so parsing can be unit-tested directly (see tests/unit/config/parseSystemUsersEnv.test.ts).
 */
export const parseSystemUsersEnv = (raw: string) =>
  raw
    .split(';')
    .map((entry: string) => entry.trim())
    .filter((entry: string) => entry.length > 0)
    .map((entry: string) => {
      const firstColon = entry.indexOf(':')
      let username = entry
      let role: string | undefined
      let password: string | undefined
      if (firstColon !== -1) {
        username = entry.slice(0, firstColon)
        const rest = entry.slice(firstColon + 1)
        const secondColon = rest.indexOf(':')
        if (secondColon !== -1) {
          role = rest.slice(0, secondColon)
          password = rest.slice(secondColon + 1)
        } else {
          role = rest
        }
      }

      return {
        username,
        ...(role && { role }),
        ...(password && { password })
      }
    })

const envVarsSchema = Joi.object()
  .keys({
    NODE_ENV: Joi.string().valid('production', 'development', 'test').required(),
    LOG_LEVEL: Joi.string().valid('debug', 'info', 'warn', 'error').allow('').optional(),
    SENTRY_DSN: Joi.string().allow('').optional(),
    PORT: Joi.number().default(3000),
    WEBSOCKET_BASE_PORT: Joi.number().default(5555),
    TRUST_PROXY_HOPS: Joi.number()
      .integer()
      .min(0)
      .default(0)
      .description('X-Forwarded-For entries appended by proxies in front of the app'),
    WEBSOCKET_MAX_PARALLELISM: Joi.number().default(availableParallelism()).description('Max parallelism for websocket use'),
    MONGODB_URL: Joi.string().required().description('Mongo DB url'),
    MONGODB_DEBUG: Joi.boolean().description('Enable mongoose debugging'),
    MONGODB_MAX_POOL_SIZE: Joi.number()
      .default(10)
      .description(
        'Max sockets per Mongoose connection. The driver defaults to 100, which is far more than one process needs — ' +
          'and this process count multiplies fast: each websocket cluster worker (see WEBSOCKET_MAX_PARALLELISM) opens ' +
          'its own independent connection, so at the default 100 a single n2d-standard-2 instance (1 primary + 2 ' +
          'workers) could open up to 300 sockets, before any horizontal scaling. Keep this deliberately small.'
      ),
    MONGODB_MIN_POOL_SIZE: Joi.number()
      .default(0)
      .description(
        'Sockets Mongoose keeps warm per connection even when idle. 0 (the driver default) is fine unless cold-start latency matters more than idle connection count.'
      ),
    ENABLE_GCP_CONNECTION_METRICS: Joi.boolean()
      .default(false)
      .description(
        'Publish a custom.googleapis.com/app/concurrent_connections Cloud Monitoring metric — the primary signal ' +
          "infra/modules/webserver-mig/autoscaler.tf's autoscaler is built around. Opt-in and off by default: only " +
          'meaningful when actually running on GCE, and even there this is only worth turning on once you intend for ' +
          'the autoscaler to use it.'
      ),
    ENABLE_DEVELOPMENT_AGENTS: Joi.boolean().default(false).description('Enable development agent support'),
    ENABLE_DEVELOPMENT_ADAPTERS: Joi.boolean().default(false).description('Enable development adapter support'),
    ENABLE_PUBLIC_CHANNEL_CREATION: Joi.boolean().default(false).description('Enable channel creation'),
    ENABLE_AUTO_DELETION: Joi.boolean().default(true).description('Enable automatic deletion of inactive topics'),
    ENABLE_EXPORT_OPT_OUT: Joi.boolean().default(true).description('Enable export opt-out functionality'),
    ENABLE_AGENT_PERSONALITY: Joi.boolean().default(false).description('Enable agent personality in prompts'),
    ENABLE_CONVERSATION_COST_TRACKING: Joi.boolean()
      .default(true)
      .description('Track and persist estimated LLM cost for every conversation on stop, independent of Number Cruncher'),
    DISABLE_POST_EVENT_ANALYSIS: Joi.boolean()
      .default(false)
      .description(
        'Skip the LLM work a conversation stop triggers (the summary call in doStopConversation and the ' +
          'conversationStopped dispatch that drives Vibes Analyst). Stop still runs normally otherwise - agents/' +
          'adapters/schedules are torn down as usual. For load-test environments, where auto-stop fires on its ' +
          'own idle timer with no one watching, independent of whether the test itself is meant to cost inference.'
      ),
    JWT_SECRET: Joi.string().required().description('JWT secret key'),
    JWT_ACCESS_EXPIRATION_MINUTES: Joi.number().default(30).description('minutes after which access tokens expire'),
    JWT_REFRESH_EXPIRATION_DAYS: Joi.number().default(30).description('days after which refresh tokens expire'),
    JWT_RESET_PASSWORD_EXPIRATION_MINUTES: Joi.number()
      .default(120)
      .description('minutes after which a password reset token expires'),
    HANDOFF_TOKEN_EXPIRATION_MINUTES: Joi.number()
      .default(60)
      .description('minutes after which a Slack-to-frontend event-setup handoff token expires'),
    INVITE_TOKEN_EXPIRATION_DAYS: Joi.number()
      .default(14)
      .description(
        'days after which a member invite link expires; generous because it is first contact to a cold mailbox, with admin resend as the safety net'
      ),
    ORGANIZER_CONFIRMATION_EXPIRATION_HOURS: Joi.number()
      .default(48)
      .description(
        "hours after which an unconfirmed Zoom-relayed invite's organizer-confirmation link expires; the conversation it created stays a draft (never auto-starts) until confirmed, and is deleted once this passes with no click"
      ),
    AUTH_TOKEN_SECRET: Joi.string().description('secret used to encrypt generated passwords'),
    ANALYTICS_ID_SECRET: Joi.string().description(
      'HMAC key for the opaque analyticsId on concept graph nodes; when unset, analyticsId is omitted from API responses'
    ),
    POSTMARK_SERVER_TOKEN: Joi.string().description(
      'Server API token for outgoing email via Postmark; POSTMARK_API_TEST validates requests without sending'
    ),
    POSTMARK_WEBHOOK_AUTH_USER: Joi.string().description(
      'Username set on the inbound email webhook Basic Auth; the handler checks it to confirm a request came from the configured provider'
    ),
    POSTMARK_WEBHOOK_AUTH_SECRET: Joi.string().description(
      'Random secret set as the password on the inbound email webhook Basic Auth (not a human password); rotate periodically'
    ),
    EMAIL_FROM: Joi.string().description('the from field in the emails sent by the app'),
    ADMIN_APP_HOST: Joi.string().description(
      'Base URL for admin/account-facing pages (login, signup, password reset, organizer confirmation, event editing)'
    ),
    NEXTSPACE_URL: Joi.string().description(
      'Base URL of the NextSpace frontend; builds links for ' +
        'a scheduled event (src/platforms/nextspace.ts). Unset: no NextSpace event links are built.'
    ),
    BRKMN_URL_SHORTENER_API_URL: Joi.string()
      .uri({ scheme: ['https'] })
      .description(
        'Base URL of the in-house brk.mn link-shortening API. Unset disables shortening entirely: ' +
          'eventLinks stores the long URLs instead of short ones. https only — every create/update ' +
          'sends the bearer token to this URL.'
      ),
    BRKMN_URL_SHORTENER_API_TOKEN: Joi.string().description('Bearer token for the brk.mn link-shortening API'),
    BRKMN_URL_SHORTENER_CODE_PREFIX: Joi.string().description(
      'A short, secret prefix stamped on every short-link code before the slug. Unset: ' +
        'falls back to the full slug plus a security suffix on every link, participant included (see ' +
        'shortenLinks in conversation.service/index.ts) — the safe behavior, just less readable.'
    ),
    INVITE_PATH: Joi.string()
      .default('/invite')
      .description(
        'Path on ADMIN_APP_HOST for the member-invite set-password screen; the token rides in the query string, never the fragment, so it survives corporate link rewriters'
      ),
    TRULY_RANDOM_PSEUDONYMS: Joi.string()
      .default('false')
      .description('true/false if pseudonyms are made truly random with UID'),
    MAX_MESSAGE_LENGTH: Joi.number().min(50).max(100000).default(2000).description('The maximum length of a message'),
    DAYS_FOR_GOOD_REPUTATION: Joi.number().default(1).description('the number of days it takes to get a good reputation'),
    RAG_DOCUMENTS_PATH: Joi.string()
      .default(path.join(process.cwd(), 'rag_documents'))
      .description('Base path for RAG document storage'),
    CHROMA_DB_URL: Joi.string().default('http://0.0.0.0:8000'),
    EMBEDDINGS_COLLECTION_PREFIX: Joi.string().default('llm-engine'),
    DEFAULT_EMBEDDINGS_API_URL: Joi.string().description('The URL of an OpenAI-compatible server used for embeddings'),
    DEFAULT_EMBEDDINGS_API_KEY: Joi.string().description(
      'The API key to access the OpenAI-compatible server used for embeddings'
    ),
    EMBEDDINGS_DOCUMENT_MODEL: Joi.string()
      .description('The model name to use for document embeddings')
      .default('text-embedding-3-large'),
    EMBEDDINGS_REALTIME_MODEL: Joi.string()
      .description('The model name to use for realtime embeddings')
      .default('text-embedding-3-small'),
    DEFAULT_OPENAI_API_KEY: Joi.string().description('Default OpenAI key'),
    DEFAULT_OPENAI_PROJECT_ID: Joi.string().description('Default optional project ID to pass with OpenAI headers'),
    DEFAULT_OPENAI_BASE_URL: Joi.string().description('Default OpenAI API base url'),
    OLLAMA_BASE_URL: Joi.string().description('Ollama API base url').default('http://0.0.0.0:11434'),
    PERSPECTIVE_API_KEY: Joi.string().description('Perspective API key'),
    GOOGLE_API_KEY: Joi.string().description('Google GenAI API key'),
    GOOGLE_BASE_URL: Joi.string().description('Google GenAI base url'),
    BEDROCK_API_KEY: Joi.string().description('Bedrock API key'),
    BEDROCK_BASE_URL: Joi.string().description('Bedrock base url'),
    RECALL_API_KEY: Joi.string().description('API Key for Recall.ai'),
    RECALL_TOKEN: Joi.string().description('Token for Recall.ai incoming webhook verification (deprecated, use secrets)'),
    RECALL_REALTIME_SECRET: Joi.string().description(
      'Verification secret for real-time endpoints (chat, join, transcript) - from API keys dashboard'
    ),
    RECALL_SVIX_SECRET: Joi.string().description(
      'Verification secret for Svix webhooks (bot.status_change) - from webhooks dashboard (legacy accounts only)'
    ),
    RECALL_BASE_URL: Joi.string().description('Base URL of Recall.ai server'),
    RECALL_ENDPOINT_BASE_URL: Joi.string().description('Base URL on this server, used by Recall.ai to invoke webhooks'),
    RECALL_OUTPUT_MEDIA_URL: Joi.string().description(
      'Base URL of the bot-media-server app served to the Recall.ai bot camera'
    ),
    ZOOM_SECRET_TOKEN: Joi.string().description('Secret token from LLM Engine Zoom app'),
    ZOOM_WEBINAR_USER_EMAIL: Joi.string().description(
      'Email address to support adding agents to Zoom webinars as additional panelists'
    ),
    SLACK_SIGNING_SECRET: Joi.string().description('Signing secret from LLM Engine Slack app'),
    MATOMO_BASE_URL: Joi.string().description('Base URL of the Matomo instance, e.g. https://analytics.example.org'),
    MATOMO_TOKEN: Joi.string().description('Matomo API auth token (token_auth) used to read the Reporting API'),
    MATOMO_SITE_ID: Joi.string().description('Matomo site id whose visits hold the tracked-session data'),
    LANGSMITH_TRACING_V2: Joi.boolean().description('Enables Langsmith Tracing'),
    LANGSMITH_API_KEY: Joi.string().description('API Key for Langsmith'),
    LANGSMITH_PROJECT: Joi.string().description('LangSmith project (session) name that traces are written to and read from'),
    TRANSCRIPT_RETENTION_PERIOD: Joi.string()
      .default('3 months')
      .description('The amount of time to retain conversation transcripts'),
    VLLM_API_URL: Joi.string().description('The URL of a VLLM OpenAI-compatible server used for inference'),
    VLLM_API_KEY: Joi.string().description('The API key to access the VLLM OpenAI-compatible server used for inference'),
    INFINITY_API_URL: Joi.string().description('The URL of an Infinity OpenAI-compatible server used for inference'),
    INFINITY_API_KEY: Joi.string().description(
      'The API key to access the Infinity OpenAI-compatible server used for inference'
    ),
    CONVERSATION_BOT_NAME: Joi.string().default('Berkie').description('Default bot name for conversations'),
    CLASSIFICATION_LLM_PLATFORM: Joi.string()
      .default('bedrock')
      .description('Platform to use for classification tasks (e.g., bedrock, openai, google)'),
    CLASSIFICATION_LLM_MODEL: Joi.string().default('sonnet').description('Model to use for classification tasks'),
    CORE_LLM_PLATFORM: Joi.string()
      .default('bedrock')
      .description('Platform to use for core system LLM tasks (e.g., bedrock, openai, google)'),
    CORE_LLM_MODEL: Joi.string()
      .default('us.anthropic.claude-haiku-4-5-20251001-v1:0')
      .description('Model to use for core system LLM tasks (summaries, fun facts, etc.)'),
    UNPACK_LLM_MODEL: Joi.string()
      .default('us.anthropic.claude-sonnet-4-6')
      .description(
        'Bedrock model ID or family name (such as sonnet) for Unpacker explanations and catch-up summaries; pick a fast one'
      ),
    IMAGE_GENERATION_LLM_MODEL: Joi.string()
      .default('gemini-3-pro-image')
      .description('Model to use for image generation tasks'),
    SEMANTIC_SCHOLAR_API_KEY: Joi.string().description('Semantic Scholar API key for agent tools'),
    TAVILY_API_KEY: Joi.string().description('Tavily API key for web search tool'),
    WEB_SEARCH_PROVIDER: Joi.string()
      .default('tavily')
      .description('Web search provider to use (e.g. tavily, brave, serpapi)'),
    BKC_ARCHIVE_API_URL: Joi.string().description('Base URL of the BKC archive-wiki API (e.g. http://localhost:4000).'),
    BKC_ARCHIVE_API_TOKEN: Joi.string().description('Bearer token for the BKC archive-wiki API'),
    BKC_ARCHIVE_EXPORT_ENABLED: Joi.boolean()
      .default(false)
      .description('Queue public completed event summaries for archive review'),
    BKC_ARCHIVE_NOTIFY_SLACK_ADAPTER_ID: Joi.string()
      .allow('')
      .optional()
      .description('Slack Adapter document whose bot token posts new archive draft notices'),
    BKC_ARCHIVE_NOTIFY_SLACK_CHANNEL: Joi.string()
      .allow('')
      .optional()
      .description('Slack channel ID that receives new archive draft notices'),
    CONVERSATION_AUTO_STOP_DELAY_MINUTES: Joi.number()
      .default(30)
      .description('Minutes after scheduledEndTime to auto-stop a conversation'),
    SYSTEM_USERS: Joi.string()
      .default('')
      .allow('')
      .description(
        'Semicolon-separated list of system accounts to create on startup, in username[:role[:password]] ' +
          'format. Role and password are both optional — leave role blank (e.g. "name::secret") to set a ' +
          'password with no role. A semicolon (not a comma) separates entries, so passwords may safely ' +
          'contain commas. Empty by default — no system accounts are created unless you configure some.'
      ),
    ALLOWED_ORGANIZER_EMAIL_DOMAINS: Joi.string().description(
      'Comma-separated email domains whose senders, if they have no account yet, get a "please sign up" reply to an inbound email, calendar invite or plain on-demand email alike. A message from any other domain is rejected: no event, no reply. Unset means none, so every inbound email is silently dropped on both paths.'
    ),
    TRUSTED_CALENDAR_RELAY_DOMAINS: Joi.string().description(
      "Comma-separated email domains (e.g. zoom.us) whose inbound messages are sent by a relay, not the real organizer: the envelope From and the .ics ORGANIZER field are both the relay's own address. For a message from one of these domains, organizer resolution trusts the Reply-To header instead of From. Unset means none, so every sender is resolved by From as before."
    ),
    ON_DEMAND_EVENT_DURATION_MINUTES: Joi.number()
      .default(120)
      .description('Default length of an event created from a plain emailed Zoom link, when the email states no duration'),
    OPERATOR_CONTEXT: Joi.string()
      .allow('')
      .description(
        'Deployment-wide context injected into every agent system prompt — who built this, org identity, data handling notes, etc.'
      )
  })
  .unknown()

const { value: envVars, error } = envVarsSchema.prefs({ errors: { label: 'key' } }).validate(process.env)

if (error) {
  throw new Error(`Config validation error: ${error.message}`)
}

const config = {
  env: envVars.NODE_ENV,
  envFile: env,
  port: envVars.PORT,
  trustProxyHops: envVars.TRUST_PROXY_HOPS,
  websocketBasePort: envVars.WEBSOCKET_BASE_PORT,
  websocketMaxParallelism: Math.min(envVars.WEBSOCKET_MAX_PARALLELISM, availableParallelism()),
  logLevel: envVars.LOG_LEVEL,
  sentryDsn: envVars.SENTRY_DSN,
  mongoose: {
    url: envVars.MONGODB_URL + (envVars.NODE_ENV === 'test' ? '-test' : ''),
    debug: envVars.MONGODB_DEBUG,
    options: {
      maxPoolSize: envVars.MONGODB_MAX_POOL_SIZE,
      minPoolSize: envVars.MONGODB_MIN_POOL_SIZE
    }
  },
  ragDocumentsPath: envVars.RAG_DOCUMENTS_PATH,
  chroma: {
    url: envVars.CHROMA_DB_URL,
    embeddingsCollectionPrefix: envVars.EMBEDDINGS_COLLECTION_PREFIX
  },
  jwt: {
    secret: envVars.JWT_SECRET,
    accessExpirationMinutes: envVars.JWT_ACCESS_EXPIRATION_MINUTES,
    refreshExpirationDays: envVars.JWT_REFRESH_EXPIRATION_DAYS,
    resetPasswordExpirationMinutes: envVars.JWT_RESET_PASSWORD_EXPIRATION_MINUTES,
    verifyEmailExpirationMinutes: undefined,
    handoffExpirationMinutes: envVars.HANDOFF_TOKEN_EXPIRATION_MINUTES,
    inviteExpirationDays: envVars.INVITE_TOKEN_EXPIRATION_DAYS,
    organizerConfirmationExpirationHours: envVars.ORGANIZER_CONFIRMATION_EXPIRATION_HOURS
  },
  email: {
    postmarkServerToken: envVars.POSTMARK_SERVER_TOKEN,
    from: envVars.EMAIL_FROM
  },
  auth: {
    authTokenSecret: envVars.AUTH_TOKEN_SECRET
  },
  analytics: {
    idSecret: envVars.ANALYTICS_ID_SECRET
  },
  maxMessageLength: envVars.MAX_MESSAGE_LENGTH,
  enableGcpConnectionMetrics: envVars.ENABLE_GCP_CONNECTION_METRICS,
  enableDevelopmentAgents: envVars.ENABLE_DEVELOPMENT_AGENTS,
  enableDevelopmentAdapters: envVars.ENABLE_DEVELOPMENT_ADAPTERS,
  enablePublicChannelCreation: envVars.ENABLE_PUBLIC_CHANNEL_CREATION,
  enableAutoDeletion: envVars.ENABLE_AUTO_DELETION,
  enableExportOptOut: envVars.ENABLE_EXPORT_OPT_OUT,
  enableAgentPersonality: envVars.ENABLE_AGENT_PERSONALITY,
  enableConversationCostTracking: envVars.ENABLE_CONVERSATION_COST_TRACKING,
  disablePostEventAnalysis: envVars.DISABLE_POST_EVENT_ANALYSIS,
  langsmith: {
    tracingEnabled: Boolean(envVars.LANGSMITH_TRACING_V2),
    key: envVars.LANGSMITH_API_KEY,
    project: envVars.LANGSMITH_PROJECT
  },
  llms: {
    openAI: {
      key: envVars.DEFAULT_OPENAI_API_KEY,
      project: envVars.DEFAULT_OPENAI_PROJECT_ID,
      baseUrl: envVars.DEFAULT_OPENAI_BASE_URL
    },
    ollama: {
      baseUrl: envVars.OLLAMA_BASE_URL
    },
    perspectiveAPI: {
      key: envVars.PERSPECTIVE_API_KEY
    },
    bedrock: {
      key: envVars.BEDROCK_API_KEY,
      secret: envVars.BEDROCK_SECRET_ACCESS_KEY ?? 'dummy',
      baseUrl: envVars.BEDROCK_BASE_URL,
      region: envVars.BEDROCK_REGION ?? 'us-east-1'
    },
    google: {
      key: envVars.GOOGLE_API_KEY,
      baseUrl: envVars.GOOGLE_BASE_URL
    }
  },
  embeddings: {
    openAI: {
      key: envVars.DEFAULT_EMBEDDINGS_API_KEY || envVars.DEFAULT_OPENAI_API_KEY,
      baseUrl: envVars.DEFAULT_EMBEDDINGS_API_URL || envVars.DEFAULT_OPENAI_BASE_URL,
      documentModel: envVars.EMBEDDINGS_DOCUMENT_MODEL,
      realtimeModel: envVars.EMBEDDINGS_REALTIME_MODEL
    }
  },
  vllm: {
    baseUrl: envVars.VLLM_API_URL,
    key: envVars.VLLM_API_KEY
  },
  infinity: {
    key: envVars.INFINITY_API_KEY,
    baseUrl: envVars.INFINITY_API_KEY_API_URL
  },
  recall: {
    key: envVars.RECALL_API_KEY,
    realtimeSecret: envVars.RECALL_REALTIME_SECRET,
    svixSecret: envVars.RECALL_SVIX_SECRET,
    baseUrl: envVars.RECALL_BASE_URL,
    endpointBaseUrl: envVars.RECALL_ENDPOINT_BASE_URL,
    outputMediaUrl: envVars.RECALL_OUTPUT_MEDIA_URL
  },
  zoom: {
    secretToken: envVars.ZOOM_SECRET_TOKEN,
    webinarUserEmail: envVars.ZOOM_WEBINAR_USER_EMAIL
  },
  slack: {
    signingSecret: envVars.SLACK_SIGNING_SECRET
  },
  emailWebhook: {
    authUser: envVars.POSTMARK_WEBHOOK_AUTH_USER,
    authSecret: envVars.POSTMARK_WEBHOOK_AUTH_SECRET
  },
  matomo: {
    baseUrl: envVars.MATOMO_BASE_URL,
    token: envVars.MATOMO_TOKEN,
    siteId: envVars.MATOMO_SITE_ID
  },
  transcriptRetentionPeriod: envVars.TRANSCRIPT_RETENTION_PERIOD,
  adminAppHost: envVars.ADMIN_APP_HOST,
  nextspaceUrl: envVars.NEXTSPACE_URL,
  brkMnUrlShortener: {
    apiUrl: envVars.BRKMN_URL_SHORTENER_API_URL,
    apiToken: envVars.BRKMN_URL_SHORTENER_API_TOKEN,
    codePrefix: envVars.BRKMN_URL_SHORTENER_CODE_PREFIX
  },
  /* Path appended to adminAppHost. */
  invitePath: envVars.INVITE_PATH,
  trulyRandomPseudonyms: envVars.TRULY_RANDOM_PSEUDONYMS,
  DAYS_FOR_GOOD_REPUTATION: envVars.DAYS_FOR_GOOD_REPUTATION,
  conversationBotName: envVars.CONVERSATION_BOT_NAME,
  classificationLLMPlatform: envVars.CLASSIFICATION_LLM_PLATFORM,
  classificationLLMModel: envVars.CLASSIFICATION_LLM_MODEL,
  coreLLMPlatform: envVars.CORE_LLM_PLATFORM,
  coreLLMModel: envVars.CORE_LLM_MODEL,
  unpackLLMModel: envVars.UNPACK_LLM_MODEL,
  imageGenerationLLMModel: envVars.IMAGE_GENERATION_LLM_MODEL,
  semanticScholar: {
    apiKey: envVars.SEMANTIC_SCHOLAR_API_KEY
  },
  tavily: {
    apiKey: envVars.TAVILY_API_KEY
  },
  bkcArchive: {
    apiUrl: envVars.BKC_ARCHIVE_API_URL,
    apiToken: envVars.BKC_ARCHIVE_API_TOKEN,
    exportEnabled: envVars.BKC_ARCHIVE_EXPORT_ENABLED,
    notifySlackAdapterId: envVars.BKC_ARCHIVE_NOTIFY_SLACK_ADAPTER_ID || '',
    notifySlackChannel: envVars.BKC_ARCHIVE_NOTIFY_SLACK_CHANNEL || ''
  },
  webSearchProvider: envVars.WEB_SEARCH_PROVIDER,
  conversation: {
    autoStopDelayMs: envVars.CONVERSATION_AUTO_STOP_DELAY_MINUTES * 60 * 1000
  },
  systemUsers: parseSystemUsersEnv(envVars.SYSTEM_USERS),
  allowedOrganizerEmailDomains: (envVars.ALLOWED_ORGANIZER_EMAIL_DOMAINS ?? '')
    .split(',')
    .map((domain: string) => domain.trim().toLowerCase())
    .filter((domain: string) => domain.length > 0),
  trustedCalendarRelayDomains: (envVars.TRUSTED_CALENDAR_RELAY_DOMAINS ?? '')
    .split(',')
    .map((domain: string) => domain.trim().toLowerCase())
    .filter((domain: string) => domain.length > 0),
  onDemandEventDurationMinutes: envVars.ON_DEMAND_EVENT_DURATION_MINUTES,
  operatorContext: envVars.OPERATOR_CONTEXT as string | undefined
}
export default config
