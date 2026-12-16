import config from '../../config/config.js'
import logger from '../../config/logger.js'

const REQUEST_TIMEOUT_MS = 10000

interface BrkMnUrlResponse {
  url?: { short_url?: string }
}

interface BrkMnUrlListResponse {
  urls?: { to?: string }[]
}

const safeParseUrl = (value: string | undefined): URL | null => {
  try {
    return new URL(value ?? '')
  } catch {
    return null
  }
}

/* short_url goes straight into an <a href> in the organizer email and into the Zoom chat, so a
   misconfigured or compromised brk.mn returning a non-https value (e.g. a javascript: URL) must
   not be passed through as if it were a safe link. */
const isHttpsUrl = (value: string | undefined): value is string => safeParseUrl(value)?.protocol === 'https:'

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
    const shortUrl = body.url?.short_url
    if (!isHttpsUrl(shortUrl)) {
      logger.warn(`brk.mn: unexpected response shape shortening '${shortened}'`)
      return null
    }
    return shortUrl
  } catch (err) {
    logger.warn(`brk.mn: failed to shorten '${shortened}': ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/* The shortener's own API host doubles as the redirect host (confirmed: short_url returned by
   createShortLink is served from this same apiUrl), so a short link is identified by hostname
   match against config rather than a hardcoded domain. Exported so callers that need to name the
   domain for a human or an LLM (see planner.service.ts's zoomLink extraction prompts) don't have
   to re-derive it themselves — null when unconfigured. Requires apiToken too, not just apiUrl, so
   this agrees with resolveShortLink on what "configured" means: a url on this host would
   otherwise be reported as a short link that then unconditionally fails to resolve. */
const hostname = (): string | null => {
  const { apiUrl, apiToken } = config.brkMnUrlShortener
  if (!apiUrl || !apiToken) return null
  return safeParseUrl(apiUrl)?.hostname ?? null
}

/** True when `url` is a brk.mn short link rather than a destination URL. */
const isShortLink = (url: string): boolean => {
  const shortenerHost = hostname()
  if (!shortenerHost) return false
  return safeParseUrl(url)?.hostname === shortenerHost
}

/**
 * Resolves a brk.mn short link to its destination URL via a lookup by short code. Unlike
 * createShortLink, failure here is reported as null rather than silently falling back to the
 * short link itself — callers (e.g. a Zoom meeting URL, which Recall.ai rejects as a short link)
 * decide whether that's recoverable.
 */
const resolveShortLink = async (url: string): Promise<string | null> => {
  const { apiUrl, apiToken } = config.brkMnUrlShortener
  if (!apiUrl || !apiToken) return null

  const code = safeParseUrl(url)?.pathname.replace(/^\/+/, '')
  if (!code) return null

  try {
    const response = await fetch(`${apiUrl}/api/v1/urls?shortened=${encodeURIComponent(code)}`, {
      headers: { Authorization: `Bearer ${apiToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) {
      logger.warn(`brk.mn: failed to resolve short link '${code}' (status ${response.status})`)
      return null
    }
    const body = (await response.json()) as BrkMnUrlListResponse
    const destination = body.urls?.[0]?.to
    if (!isHttpsUrl(destination)) {
      logger.warn(`brk.mn: no destination found resolving short link '${code}'`)
      return null
    }
    return destination
  } catch (err) {
    logger.warn(`brk.mn: failed to resolve short link '${code}': ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

const brkMnUrlShortener = { createShortLink, isShortLink, resolveShortLink, hostname }
export default brkMnUrlShortener
