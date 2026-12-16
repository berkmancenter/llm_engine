import { jest } from '@jest/globals'
import ApiError from '../../../src/utils/ApiError.js'
import config from '../../../src/config/config.js'
import brkMnUrlShortener from '../../../src/services/urlShorteners/brkMnUrlShortener.service.js'
import { resolveShortLink, resolvePropertyValue } from '../../../src/conversations/propertyResolvers.js'

describe('resolveShortLink()', () => {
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

  it('passes a non-short-link value through unchanged', async () => {
    expect(await resolveShortLink('https://zoom.us/j/123456789')).toBe('https://zoom.us/j/123456789')
  })

  it('passes non-string input through unchanged, without calling the shortener', async () => {
    const spy = jest.spyOn(brkMnUrlShortener, 'resolveShortLink')
    expect(await resolveShortLink(undefined)).toBeUndefined()
    expect(await resolveShortLink(42)).toBe(42)
    expect(spy).not.toHaveBeenCalled()
  })

  it('resolves a short link to its destination', async () => {
    jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue('https://zoom.us/j/123456789')
    expect(await resolveShortLink('https://brkmn.example.org/spring-report')).toBe('https://zoom.us/j/123456789')
  })

  it('throws rather than passing through an unresolved short link', async () => {
    jest.spyOn(brkMnUrlShortener, 'resolveShortLink').mockResolvedValue(null)
    await expect(resolveShortLink('https://brkmn.example.org/spring-report')).rejects.toBeInstanceOf(ApiError)
  })
})

describe('resolvePropertyValue()', () => {
  it('delegates "shortLink" to resolveShortLink', async () => {
    expect(await resolvePropertyValue('shortLink', 'https://zoom.us/j/123456789')).toBe('https://zoom.us/j/123456789')
  })
})
