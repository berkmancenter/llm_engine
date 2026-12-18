import config from '../../config/config.js'

/**
 * Default `agentConfig.tools` for Event Assistant / Voice Assistant.
 * Include `web_search` only when the configured web search backend can run (Tavily + API key).
 * `read_spreadsheet`/`read_live_page` are always included: they're self-gating on whether this
 * conversation actually has a matching liveSheet/livePage resource (see
 * agents/tools/liveSpreadsheet.ts, livePage.ts), so listing them unconditionally is a no-op for
 * an event with none configured.
 */
export default function getDefaultEventAssistantToolNames(): string[] {
  const provider = (config.webSearchProvider || 'tavily').toLowerCase()
  const apiKey = typeof config.tavily?.apiKey === 'string' ? config.tavily.apiKey.trim() : ''
  const tools = ['read_spreadsheet', 'read_live_page']
  if (provider === 'tavily' && apiKey.length > 0) {
    tools.push('web_search')
  }
  return tools
}
