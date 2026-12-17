import { jest } from '@jest/globals'
import config from '../../../../src/config/config.js'
import brkMnUrlShortener from '../../../../src/services/urlShorteners/brkMnUrlShortener.service.js'

const successBody = {
  url: {
    id: 3669,
    shortened: 'spring-report',
    short_url: 'https://brk.mn/spring-report',
    to: 'https://example.org/a/very/long/page',
    auto_generated: false
  }
}

describe('brkMnUrlShortener', () => {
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

  test('resolves null without configuring an API URL or token, and never calls fetch', async () => {
    config.brkMnUrlShortener.apiUrl = undefined
    const spy = jest.spyOn(globalThis, 'fetch')
    expect(await brkMnUrlShortener.createShortLink('https://example.org/x', 'spring-report')).toBeNull()
    expect(spy).not.toHaveBeenCalled()
  })

  test('resolves null with a token but no API URL', async () => {
    config.brkMnUrlShortener.apiUrl = undefined
    config.brkMnUrlShortener.apiToken = 'test-token'
    expect(await brkMnUrlShortener.createShortLink('https://example.org/x', 'spring-report')).toBeNull()
  })

  test('posts to <apiUrl>/api/v1/urls with the authenticated, nested request shape and returns short_url', async () => {
    const spy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(successBody), { status: 200 }))

    const result = await brkMnUrlShortener.createShortLink('https://example.org/a/very/long/page', 'spring-report')

    expect(result).toBe('https://brk.mn/spring-report')
    expect(spy.mock.calls[0][0]).toBe('https://brkmn.example.org/api/v1/urls')
    expect(spy.mock.calls[0][1]?.headers).toEqual({ Authorization: 'Bearer test-token', 'Content-Type': 'application/json' })
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toEqual({
      url: { to: 'https://example.org/a/very/long/page', shortened: 'spring-report' }
    })
  })

  test('resolves null when the shortened code is already taken (brk.mn validation_failed)', async () => {
    const body = {
      error: {
        code: 'validation_failed',
        message: 'Shortened (spring-report) is already in use. Please choose another.'
      }
    }
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status: 422 }))
    expect(await brkMnUrlShortener.createShortLink('https://example.org/x', 'spring-report')).toBeNull()
  })

  test('resolves null on a network error rather than throwing', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
    expect(await brkMnUrlShortener.createShortLink('https://example.org/x', 'spring-report')).toBeNull()
  })

  test('resolves null when the response has no url.short_url', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ url: {} }), { status: 200 }))
    expect(await brkMnUrlShortener.createShortLink('https://example.org/x', 'spring-report')).toBeNull()
  })

  test('resolves null rather than passing through a non-https short_url (e.g. a javascript: URL)', async () => {
    // eslint-disable-next-line no-script-url -- the exact malicious value this test guards against
    const body = { url: { ...successBody.url, short_url: 'javascript:alert(1)' } }
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }))
    expect(await brkMnUrlShortener.createShortLink('https://example.org/x', 'spring-report')).toBeNull()
  })

  test('resolves null on malformed JSON instead of throwing', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('not json', { status: 200 }))
    expect(await brkMnUrlShortener.createShortLink('https://example.org/x', 'spring-report')).toBeNull()
  })

  describe('isShortLink', () => {
    test('true for a url on the shortener’s own host', () => {
      expect(brkMnUrlShortener.isShortLink('https://brkmn.example.org/spring-report')).toBe(true)
    })

    test('false for a url on a different host', () => {
      expect(brkMnUrlShortener.isShortLink('https://example.org/spring-report')).toBe(false)
    })

    test('false when the shortener is unconfigured', () => {
      config.brkMnUrlShortener.apiUrl = undefined
      expect(brkMnUrlShortener.isShortLink('https://brkmn.example.org/spring-report')).toBe(false)
    })

    test('false when apiUrl is set but apiToken is missing, agreeing with resolveShortLink on what "configured" means', () => {
      config.brkMnUrlShortener.apiToken = undefined
      expect(brkMnUrlShortener.isShortLink('https://brkmn.example.org/spring-report')).toBe(false)
    })

    test('false for an unparseable url', () => {
      expect(brkMnUrlShortener.isShortLink('not a url')).toBe(false)
    })
  })

  describe('hostname', () => {
    test('returns the configured apiUrl’s hostname', () => {
      expect(brkMnUrlShortener.hostname()).toBe('brkmn.example.org')
    })

    test('returns null when apiUrl is set but apiToken is missing', () => {
      config.brkMnUrlShortener.apiToken = undefined
      expect(brkMnUrlShortener.hostname()).toBeNull()
    })

    test('returns null when unconfigured', () => {
      config.brkMnUrlShortener.apiUrl = undefined
      expect(brkMnUrlShortener.hostname()).toBeNull()
    })
  })

  describe('resolveShortLink', () => {
    test('resolves null without configuring an API URL or token, and never calls fetch', async () => {
      config.brkMnUrlShortener.apiUrl = undefined
      const spy = jest.spyOn(globalThis, 'fetch')
      expect(await brkMnUrlShortener.resolveShortLink('https://brkmn.example.org/spring-report')).toBeNull()
      expect(spy).not.toHaveBeenCalled()
    })

    test('GETs <apiUrl>/api/v1/urls?shortened=<code> with the auth header and returns the destination', async () => {
      const spy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ urls: [successBody.url] }), { status: 200 }))

      const result = await brkMnUrlShortener.resolveShortLink('https://brkmn.example.org/spring-report')

      expect(result).toBe('https://example.org/a/very/long/page')
      expect(spy.mock.calls[0][0]).toBe('https://brkmn.example.org/api/v1/urls?shortened=spring-report')
      expect(spy.mock.calls[0][1]?.headers).toEqual({ Authorization: 'Bearer test-token' })
    })

    test('resolves null when no url matches the short code', async () => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ urls: [] }), { status: 200 }))
      expect(await brkMnUrlShortener.resolveShortLink('https://brkmn.example.org/does-not-exist')).toBeNull()
    })

    test('resolves null on a non-2xx response', async () => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }))
      expect(await brkMnUrlShortener.resolveShortLink('https://brkmn.example.org/spring-report')).toBeNull()
    })

    test('resolves null on a network error rather than throwing', async () => {
      jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
      expect(await brkMnUrlShortener.resolveShortLink('https://brkmn.example.org/spring-report')).toBeNull()
    })

    test('resolves null rather than passing through a non-https destination (e.g. a javascript: URL)', async () => {
      // eslint-disable-next-line no-script-url -- the exact malicious value this test guards against
      const body = { urls: [{ ...successBody.url, to: 'javascript:alert(1)' }] }
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }))
      expect(await brkMnUrlShortener.resolveShortLink('https://brkmn.example.org/spring-report')).toBeNull()
    })

    test('resolves null on malformed JSON instead of throwing', async () => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('not json', { status: 200 }))
      expect(await brkMnUrlShortener.resolveShortLink('https://brkmn.example.org/spring-report')).toBeNull()
    })
  })
})
