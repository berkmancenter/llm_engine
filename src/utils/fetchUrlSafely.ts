import dns from 'dns'
import net from 'net'
import { Agent } from 'undici'
import logger from '../config/logger.js'

const ALLOWED_SCHEMES = ['http:', 'https:']
const MAX_REDIRECTS = 3
const MAX_BYTES = 10 * 1024 * 1024
const TIMEOUT_MS = 15_000

// The default stays HTML-only so every existing caller (chiefly the static-resource enrichment
// path, which only knows how to parse HTML via htmlToPlainText) keeps its original guarantee.
// A caller that wants something else (e.g. liveSpreadsheet.ts's CSV export) passes its own
// allowlist explicitly rather than this function growing a globally wider default.
const DEFAULT_ALLOWED_CONTENT_TYPES = /text\/html|application\/xhtml\+xml/i

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0)
}

// Private/loopback/link-local/CGNAT/documentation/multicast/reserved IPv4 ranges, including
// 169.254.169.254 (cloud metadata, covered by the 169.254.0.0/16 link-local block). Not
// exhaustive — a short, explicit allowlist-of-what's-blocked rather than a dependency.
const BLOCKED_IPV4_RANGES: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]

// Each `base` is the aligned first address of its CIDR block, so a plain range comparison
// against [base, base + blockSize) is equivalent to a netmask check without needing one.
function isBlockedIpv4(ip: string): boolean {
  const addr = ipv4ToInt(ip)
  return BLOCKED_IPV4_RANGES.some(([base, bits]) => {
    const blockSize = 2 ** (32 - bits)
    const baseAddr = ipv4ToInt(base)
    return addr >= baseAddr && addr < baseAddr + blockSize
  })
}

function isBlockedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase()
  if (normalized === '::1' || normalized === '::') return true

  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isBlockedIpv4(mapped[1])

  const firstGroup = normalized.split(':')[0]
  if (/^f[cd]/.test(firstGroup)) return true // fc00::/7 (unique local)
  if (/^fe[89ab]/.test(firstGroup)) return true // fe80::/10 (link-local)
  if (normalized.startsWith('ff')) return true // ff00::/8 (multicast)
  return false
}

/** Exported for direct unit testing of the range logic without mocking DNS. */
export function isBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) return isBlockedIpv4(ip)
  if (net.isIPv6(ip)) return isBlockedIpv6(ip)
  return true // unrecognized format — fail closed
}

export class BlockedAddressError extends Error {}

/* A standalone "is this hostname safe?" check followed by a separate fetch() is a classic DNS-
   rebinding TOCTOU gap: an attacker's nameserver can return a safe address to this check and a
   different, internal one moments later when the connection is actually opened (trivial with a
   low TTL). Fixing it means never doing a second, independent resolution — this function IS the
   resolution undici uses to open the connection (wired in as a custom `connect.lookup` below), so
   the exact address validated here is the only one ever connected to for this request. */
export function safeLookup(
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: Error | null, address: string | dns.LookupAddress[], family?: number) => void
): void {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) {
      callback(err, address as never, family)
      return
    }
    const resolved = Array.isArray(address) ? address.map((a) => a.address) : [address]
    const blocked = resolved.find((ip) => isBlockedIp(ip))
    if (blocked) {
      callback(new BlockedAddressError(`Blocked address ${blocked} for host ${hostname}`), address, family)
      return
    }
    callback(null, address, family)
  })
}

// Shared across requests — undici Agents hold a connection pool and are meant to be reused, not
// recreated per call. Exported for direct testing (confirming it's actually wired into every
// fetch call), same reason isBlockedIp/safeLookup are exported.
export const safeDispatcher = new Agent({ connect: { lookup: safeLookup as never } })

async function readBodyWithCap(response: Response): Promise<string | null> {
  const reader = response.body?.getReader()
  if (!reader) return null

  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_BYTES) {
      await reader.cancel()
      logger.warn(`fetchUrlSafely: response exceeded ${MAX_BYTES} bytes, aborting`)
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  return text
}

async function fetchUrlSafelyInner(rawUrl: string, allowedContentTypes: RegExp): Promise<string | null> {
  let currentUrl: URL
  try {
    currentUrl = new URL(rawUrl)
  } catch {
    return null
  }

  // One shared signal across the whole redirect chain, so the timeout bounds total elapsed
  // time rather than resetting on each hop.
  const signal = AbortSignal.timeout(TIMEOUT_MS)

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (!ALLOWED_SCHEMES.includes(currentUrl.protocol)) {
      logger.warn(`fetchUrlSafely: rejected scheme ${currentUrl.protocol} for ${currentUrl}`)
      return null
    }

    /* A literal IP (a common SSRF payload shape, e.g. http://169.254.169.254/...) needs no DNS
       resolution, so undici's connector never calls safeLookup for it at all — it just connects
       straight to the address, bypassing that check entirely. Checking it directly here has none
       of the TOCTOU risk a hostname check would: there's no resolution step for an attacker to
       race, the address already IS the address. Confirmed by direct experiment against undici:
       safeLookup is never invoked for a literal IP target. */
    if (net.isIP(currentUrl.hostname) !== 0 && isBlockedIp(currentUrl.hostname)) {
      logger.warn(`fetchUrlSafely: rejected literal IP ${currentUrl.hostname}`)
      return null
    }

    /* 'localhost' gets the same bypass for a different reason: Node has an internal fast-path
       that resolves it to loopback without ever calling a custom lookup (confirmed the same way).
       It's reserved by RFC 6761 to always mean loopback regardless of what any resolver says, so
       there's no rebinding risk in hardcoding this either — its meaning can't be redirected. */
    if (currentUrl.hostname.toLowerCase() === 'localhost') {
      logger.warn(`fetchUrlSafely: rejected localhost for ${currentUrl}`)
      return null
    }

    // redirect: 'manual' (not the codebase's usual 'error') so each hop can be re-validated
    // before being followed — see the design note on why real article/paper URLs commonly
    // redirect and blind 'error' would reject too many legitimate submissions. A real hostname's
    // safety check happens inside safeDispatcher's custom lookup, at the moment the connection
    // for THIS hop is actually opened — not as a separate pre-check here.
    let response: Response
    try {
      response = await fetch(currentUrl, { signal, redirect: 'manual', dispatcher: safeDispatcher } as Parameters<
        typeof fetch
      >[1])
    } catch (err) {
      const cause = (err as { cause?: unknown })?.cause
      if (err instanceof BlockedAddressError || cause instanceof BlockedAddressError) {
        logger.warn(`fetchUrlSafely: rejected host ${currentUrl.hostname} (private/reserved or unresolvable)`)
        return null
      }
      throw err
    }

    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      const location = response.headers.get('location')!
      try {
        currentUrl = new URL(location, currentUrl)
      } catch {
        return null
      }
      continue
    }

    if (!response.ok) {
      logger.warn(`fetchUrlSafely: non-OK status ${response.status} for ${currentUrl}`)
      return null
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (!allowedContentTypes.test(contentType)) {
      logger.warn(`fetchUrlSafely: rejected content-type "${contentType}" for ${currentUrl}`)
      return null
    }

    return readBodyWithCap(response)
  }

  logger.warn(`fetchUrlSafely: too many redirects starting from ${rawUrl}`)
  return null
}

/**
 * Fetches a fully user-controlled URL, with SSRF protections (scheme allowlist, a DNS-rebinding-
 * proof IP-range check pinned to the exact address connected to — re-applied on every redirect
 * hop since each is a new connection, size cap, timeout, content-type check). Defaults to
 * HTML-only; pass `allowedContentTypes` to accept something else (e.g. `/text\/csv/i`) for a
 * specific caller, rather than widening what every caller accepts. Never throws — any failure
 * degrades to `null`, so a caller can treat it as "nothing to show" rather than a hard error.
 */
export default async function fetchUrlSafely(
  rawUrl: string,
  allowedContentTypes: RegExp = DEFAULT_ALLOWED_CONTENT_TYPES
): Promise<string | null> {
  try {
    return await fetchUrlSafelyInner(rawUrl, allowedContentTypes)
  } catch (err) {
    logger.warn(`fetchUrlSafely: unexpected error fetching ${rawUrl}: ${err}`)
    return null
  }
}
