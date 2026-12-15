import dns from 'dns'
import net from 'net'
import logger from '../config/logger.js'

const ALLOWED_SCHEMES = ['http:', 'https:']
const MAX_REDIRECTS = 3
const MAX_BYTES = 10 * 1024 * 1024
const TIMEOUT_MS = 15_000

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

async function hostnameIsSafe(hostname: string): Promise<boolean> {
  let addresses
  try {
    addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true })
  } catch {
    return false
  }
  return addresses.length > 0 && addresses.every(({ address }) => !isBlockedIp(address))
}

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

async function fetchUrlSafelyInner(rawUrl: string): Promise<string | null> {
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

    if (!(await hostnameIsSafe(currentUrl.hostname))) {
      logger.warn(`fetchUrlSafely: rejected host ${currentUrl.hostname} (private/reserved or unresolvable)`)
      return null
    }

    // redirect: 'manual' (not the codebase's usual 'error') so each hop can be re-validated
    // before being followed — see the design note on why real article/paper URLs commonly
    // redirect and blind 'error' would reject too many legitimate submissions.
    const response = await fetch(currentUrl, { signal, redirect: 'manual' })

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
    if (!/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      logger.warn(`fetchUrlSafely: rejected content-type "${contentType}" for ${currentUrl}`)
      return null
    }

    return readBodyWithCap(response)
  }

  logger.warn(`fetchUrlSafely: too many redirects starting from ${rawUrl}`)
  return null
}

/**
 * Fetches a fully user-controlled URL for the resource-enrichment feature, with SSRF
 * protections (scheme allowlist, DNS-resolved IP-range check re-run on every redirect hop,
 * size cap, timeout, content-type check). Never throws — any failure degrades to `null`,
 * since a resource save must never fail just because a URL couldn't be fetched.
 */
export default async function fetchUrlSafely(rawUrl: string): Promise<string | null> {
  try {
    return await fetchUrlSafelyInner(rawUrl)
  } catch (err) {
    logger.warn(`fetchUrlSafely: unexpected error fetching ${rawUrl}: ${err}`)
    return null
  }
}
