import httpStatus from 'http-status'
import { PropertyResolver } from '../types/index.types.js'
import ApiError from '../utils/ApiError.js'
import brkMnUrlShortener from '../services/urlShorteners/brkMnUrlShortener.service.js'

/*
 * Named async resolvers for a ConfigProperty's optional `resolve` (see resolver.ts's
 * resolveDynamicProperties, which runs these before anything else reads a property's value).
 * Mirrors propertyFormats.ts's format registry, but for values that need rewriting rather than
 * just checking.
 */

/**
 * Rewrites a short link to its destination URL (e.g. a Zoom meeting URL: Recall.ai, which deploys
 * the meeting bot, rejects a short link outright, so it must become the real zoom.us URL before
 * it's templated into adapter config). Anything that isn't a short link passes through unchanged.
 * Throws if a short link can't be resolved, rather than silently keeping a value that's likely to
 * fail wherever it ends up used.
 */
export async function resolveShortLink(value: unknown): Promise<unknown> {
  if (typeof value !== 'string' || !brkMnUrlShortener.isShortLink(value)) return value
  const resolved = await brkMnUrlShortener.resolveShortLink(value)
  if (!resolved) {
    throw new ApiError(httpStatus.BAD_REQUEST, `Could not resolve short link: ${value}`)
  }
  return resolved
}

/* Record over PropertyResolver, so adding a resolver name to the union without an entry here is
   a compile error. */
const propertyResolvers: Record<PropertyResolver, (value: unknown) => Promise<unknown>> = {
  shortLink: resolveShortLink
}

/** Runs the resolver named by a property's declared `resolve` against a value. */
export async function resolvePropertyValue(resolve: PropertyResolver, value: unknown): Promise<unknown> {
  return propertyResolvers[resolve](value)
}
