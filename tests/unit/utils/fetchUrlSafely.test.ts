import { jest } from '@jest/globals'
import dns from 'dns'
import fetchUrlSafely, { isBlockedIp } from '../../../src/utils/fetchUrlSafely.js'

function htmlResponse(body: string, extraHeaders: Record<string, string> = {}) {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html', ...extraHeaders } })
}

function lookupResolvesTo(...addresses: { address: string; family: number }[]) {
  return jest.spyOn(dns.promises, 'lookup').mockResolvedValue(addresses as never)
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

describe('fetchUrlSafely', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('rejects a non-http(s) scheme without ever resolving DNS or fetching', async () => {
    const lookupSpy = jest.spyOn(dns.promises, 'lookup')
    const fetchSpy = jest.spyOn(global, 'fetch')

    const result = await fetchUrlSafely('file:///etc/passwd')

    expect(result).toBeNull()
    expect(lookupSpy).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects a hostname that resolves to a private IP', async () => {
    lookupResolvesTo({ address: '10.0.0.5', family: 4 })
    const fetchSpy = jest.spyOn(global, 'fetch')

    const result = await fetchUrlSafely('https://internal.example.com/page')

    expect(result).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects when any resolved address (not just the first) is private', async () => {
    lookupResolvesTo({ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 })
    const fetchSpy = jest.spyOn(global, 'fetch')

    const result = await fetchUrlSafely('https://multi-homed.example.com/page')

    expect(result).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('returns the body text for a safe, static HTML page', async () => {
    lookupResolvesTo({ address: '93.184.216.34', family: 4 })
    jest.spyOn(global, 'fetch').mockResolvedValue(htmlResponse('<p>Hello world</p>'))

    const result = await fetchUrlSafely('https://example.com/article')

    expect(result).toBe('<p>Hello world</p>')
  })

  it('rejects a non-HTML content type', async () => {
    lookupResolvesTo({ address: '93.184.216.34', family: 4 })
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))

    const result = await fetchUrlSafely('https://example.com/api')

    expect(result).toBeNull()
  })

  it('rejects an oversized response', async () => {
    lookupResolvesTo({ address: '93.184.216.34', family: 4 })
    const oversized = 'a'.repeat(11 * 1024 * 1024)
    jest.spyOn(global, 'fetch').mockResolvedValue(htmlResponse(oversized))

    const result = await fetchUrlSafely('https://example.com/huge')

    expect(result).toBeNull()
  })

  it('degrades to null (never throws) when fetch itself throws', async () => {
    lookupResolvesTo({ address: '93.184.216.34', family: 4 })
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network error'))

    await expect(fetchUrlSafely('https://example.com/down')).resolves.toBeNull()
  })

  it('follows a same-origin-safe redirect and re-validates the new host', async () => {
    lookupResolvesTo({ address: '93.184.216.34', family: 4 })
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://example.com/incidents/' } }))
      .mockResolvedValueOnce(htmlResponse('<p>Real content</p>'))

    const result = await fetchUrlSafely('https://example.com/incidents')

    expect(result).toBe('<p>Real content</p>')
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('rejects when a redirect points at a private IP', async () => {
    const lookupSpy = jest.spyOn(dns.promises, 'lookup')
    lookupSpy.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as never)
    lookupSpy.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }] as never)
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/' } }))

    const result = await fetchUrlSafely('https://example.com/redirect-to-metadata')

    expect(result).toBeNull()
  })

  it('gives up after too many redirects', async () => {
    lookupResolvesTo({ address: '93.184.216.34', family: 4 })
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
