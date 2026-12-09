import config from '../../config/config.js'
import logger from '../../config/logger.js'

const REQUEST_TIMEOUT_MS = 10000

interface BrkMnUrlResponse {
  url?: { short_url?: string }
}

/**
 * Creates a brk.mn short link for `url` under the custom code `shortened` (e.g. a conversation's
 * slug plus a link key, so each event's participant/moderator/presentation link gets its own
 * code). Resolves null on any failure — unconfigured, network error, non-2xx (brk.mn 422s when
 * `shortened` is already taken by another link), or an unexpected response shape — so callers
 * always have the long URL to fall back to instead of a thrown error blocking conversation
 * creation/update.
 */
const createShortLink = async (url: string, shortened: string): Promise<string | null> => {
  const { apiUrl, apiToken } = config.brkMnUrlShortener
  if (!apiUrl || !apiToken) return null

  try {
    const response = await fetch(`${apiUrl}/api/v1/urls`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: { to: url, shortened } }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) {
      logger.warn(`brk.mn: failed to shorten '${shortened}' (status ${response.status})`)
      return null
    }
    const body = (await response.json()) as BrkMnUrlResponse
    if (!body.url?.short_url) {
      logger.warn(`brk.mn: unexpected response shape shortening '${shortened}'`)
      return null
    }
    return body.url.short_url
  } catch (err) {
    logger.warn(`brk.mn: failed to shorten '${shortened}': ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

const brkMnUrlShortener = { createShortLink }
export default brkMnUrlShortener
