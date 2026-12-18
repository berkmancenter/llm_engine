import { jest } from '@jest/globals'
import dns from 'dns'
import fetchUrlSafely, {
  isBlockedIp,
  safeLookup,
  safeDispatcher,
  BlockedAddressError
} from '../../../src/utils/fetchUrlSafely.js'

function htmlResponse(body: string, extraHeaders: Record<string, string> = {}) {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html', ...extraHeaders } })
}

describe('isBlockedIp', () => {
  it('blocks loopback, private, link-local, and metadata IPv4 addresses', () => {
    expect(isBlockedIp('127.0.0.1')).toBe(true)
    expect(isBlockedIp('10.1.2.3')).toBe(true)
    expect(isBlockedIp('172.16.0.5')).toBe(true)
    expect(isBlockedIp('192.168.1.1')).toBe(true)
    expect(isBlockedIp('169.254.169.254')).toBe(true) // cloud metadata
  })

  it('blocks IPv6 loopback and link-local addresses', () => {
    expect(isBlockedIp('::1')).toBe(true)
    expect(isBlockedIp('fe80::1')).toBe(true)
    expect(isBlockedIp('fc00::1')).toBe(true)
  })

  it('blocks an IPv4-mapped IPv6 address whose embedded IPv4 is private', () => {
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true)
  })

  it('allows a public IPv4 address', () => {
    expect(isBlockedIp('93.184.216.34')).toBe(false)
  })

  it('allows a public IPv6 address', () => {
    expect(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false)
  })

  it('fails closed for an unrecognized format', () => {
    expect(isBlockedIp('not-an-ip')).toBe(true)
  })
})

describe('safeLookup', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  /* This is the function undici actually uses to resolve DNS when opening the connection (wired
     in via safeDispatcher's connect.lookup) — not a separate pre-check — so testing it directly
     is what proves the DNS-rebinding gap is closed: there is no second resolution for an attacker
     to race against the one validated here. */

  it('calls back with the address for a safe single-address lookup', (done) => {
    jest.spyOn(dns, 'lookup').mockImplementation(((
      _host: string,
      _opts: unknown,
      cb: (err: null, address: string, family: number) => void
    ) => {
      cb(null, '93.184.216.34', 4)
    }) as never)

    safeLookup('example.com', {} as dns.LookupAllOptions, (err, address) => {
      expect(err).toBeNull()
      expect(address).toBe('93.184.216.34')
      done()
    })
  })

  it('calls back with BlockedAddressError for a single blocked address', (done) => {
    jest.spyOn(dns, 'lookup').mockImplementation(((
      _host: string,
      _opts: unknown,
      cb: (err: null, address: string, family: number) => void
    ) => {
      cb(null, '169.254.169.254', 4)
    }) as never)

    safeLookup('metadata.internal', {} as dns.LookupAllOptions, (err) => {
      expect(err).toBeInstanceOf(BlockedAddressError)
      done()
    })
  })

  it('calls back with BlockedAddressError when any address in an all:true result is blocked', (done) => {
    jest.spyOn(dns, 'lookup').mockImplementation(((
      _host: string,
      _opts: unknown,
      cb: (err: null, addresses: { address: string; family: number }[]) => void
    ) => {
      cb(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ])
    }) as never)

    safeLookup('multi-homed.example.com', { all: true } as dns.LookupAllOptions, (err) => {
      expect(err).toBeInstanceOf(BlockedAddressError)
      done()
    })
  })

  it('propagates a genuine DNS error unwrapped', (done) => {
    const dnsError = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
    jest.spyOn(dns, 'lookup').mockImplementation(((_host: string, _opts: unknown, cb: (err: Error) => void) => {
      cb(dnsError)
    }) as never)

    safeLookup('does-not-resolve.example.com', {} as dns.LookupAllOptions, (err) => {
      expect(err).toBe(dnsError)
      done()
    })
  })
})

describe('fetchUrlSafely', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('rejects a non-http(s) scheme without ever fetching', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch')

    const result = await fetchUrlSafely('file:///etc/passwd')

    expect(result).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('returns the body text for a safe, static HTML page', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(htmlResponse('<p>Hello world</p>'))

    const result = await fetchUrlSafely('https://example.com/article')

    expect(result).toBe('<p>Hello world</p>')
  })

  /* A literal IP needs no DNS resolution, so undici's connector never calls safeLookup for it at
     all (confirmed by direct experiment) — it would otherwise connect straight to a blocked
     address, bypassing the dispatcher-level check entirely. This has to be caught here instead. */
  it('rejects a literal blocked IP directly, without ever calling fetch', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch')

    const result = await fetchUrlSafely('http://169.254.169.254/latest/meta-data/')

    expect(result).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('allows a literal public IP through to fetch', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(htmlResponse('<p>ok</p>'))

    const result = await fetchUrlSafely('http://93.184.216.34/page')

    expect(result).toBe('<p>ok</p>')
    expect(fetchSpy).toHaveBeenCalled()
  })

  /* 'localhost' gets the same undici bypass for a different reason (an internal fast-path
     resolves it without calling a custom lookup) — also confirmed by direct experiment. */
  it('rejects localhost directly, without ever calling fetch', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch')

    const result = await fetchUrlSafely('http://localhost:8080/admin')

    expect(result).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects a non-HTML, non-CSV content type', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))

    const result = await fetchUrlSafely('https://example.com/api')

    expect(result).toBeNull()
  })

  it('rejects a text/csv content type by default', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('a,b\n1,2', { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } }))

    const result = await fetchUrlSafely('https://docs.google.com/spreadsheets/d/abc/export?format=csv')

    expect(result).toBeNull()
  })

  it('accepts a text/csv content type when the caller opts in via allowedContentTypes', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('a,b\n1,2', { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } }))

    const result = await fetchUrlSafely('https://docs.google.com/spreadsheets/d/abc/export?format=csv', /text\/csv/i)

    expect(result).toBe('a,b\n1,2')
  })

  it('rejects an HTML response when the caller only opted into text/csv', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(htmlResponse('<p>hi</p>'))

    const result = await fetchUrlSafely('https://example.com/page', /text\/csv/i)

    expect(result).toBeNull()
  })

  it('rejects an oversized response', async () => {
    const oversized = 'a'.repeat(11 * 1024 * 1024)
    jest.spyOn(global, 'fetch').mockResolvedValue(htmlResponse(oversized))

    const result = await fetchUrlSafely('https://example.com/huge')

    expect(result).toBeNull()
  })

  it('degrades to null (never throws) when fetch itself throws', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network error'))

    await expect(fetchUrlSafely('https://example.com/down')).resolves.toBeNull()
  })

  it('degrades to null when the connection is refused at lookup time (the blocked-address path)', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new BlockedAddressError('blocked'))

    await expect(fetchUrlSafely('https://internal.example.com/page')).resolves.toBeNull()
  })

  it('also degrades to null when the block surfaces as a wrapped cause (undici’s usual shape)', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: new BlockedAddressError('blocked')
      })
    )

    await expect(fetchUrlSafely('https://internal.example.com/page')).resolves.toBeNull()
  })

  it('follows a same-origin-safe redirect', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://example.com/incidents/' } }))
      .mockResolvedValueOnce(htmlResponse('<p>Real content</p>'))

    const result = await fetchUrlSafely('https://example.com/incidents')

    expect(result).toBe('<p>Real content</p>')
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('uses the SSRF-safe dispatcher on every hop, including after a redirect', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://example.com/next' } }))
      .mockResolvedValueOnce(htmlResponse('<p>ok</p>'))

    await fetchUrlSafely('https://example.com/start')

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    for (const call of fetchSpy.mock.calls) {
      const init = call[1] as (Parameters<typeof fetch>[1] & { dispatcher?: unknown }) | undefined
      expect(init?.dispatcher).toBe(safeDispatcher)
    }
  })

  it('gives up after too many redirects', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 301, headers: { location: 'https://example.com/next' } }))

    const result = await fetchUrlSafely('https://example.com/start')

    expect(result).toBeNull()
    // initial attempt + 3 redirects = 4 fetch calls, then gives up
    expect(fetchSpy).toHaveBeenCalledTimes(4)
  })

  it('returns null for an unparseable URL', async () => {
    const result = await fetchUrlSafely('not a url')
    expect(result).toBeNull()
  })
})
