import {
  markCacheBoundary,
  resolveCacheBoundary,
  CACHE_BREAKPOINT_MARKER
} from '../../../../src/agents/helpers/promptCaching.js'

describe('promptCaching', () => {
  describe('markCacheBoundary', () => {
    it('returns the stable portion unchanged when there is no volatile content', () => {
      expect(markCacheBoundary('STABLE', '')).toBe('STABLE')
    })

    it('joins stable and volatile content with the cache breakpoint marker', () => {
      expect(markCacheBoundary('STABLE', 'VOLATILE')).toBe(`STABLE${CACHE_BREAKPOINT_MARKER}VOLATILE`)
    })
  })

  describe('resolveCacheBoundary', () => {
    const marked = markCacheBoundary('STABLE', 'VOLATILE')

    it('leaves the marker in place for a Bedrock Claude llm (platform detected via baseUrl)', () => {
      const llm = { baseUrl: 'https://bedrock-gateway.example.com' }
      expect(resolveCacheBoundary(marked, llm)).toBe(marked)
    })

    it('leaves the marker in place for a Bedrock Claude llm (model name contains anthropic)', () => {
      const llm = { modelName: 'us.anthropic.claude-opus-4-6-v1' }
      expect(resolveCacheBoundary(marked, llm)).toBe(marked)
    })

    it('strips the marker for a non-Bedrock llm so it never reaches that model', () => {
      const llm = { modelName: 'gpt-5.2-2025-12-11' }
      const resolved = resolveCacheBoundary(marked, llm)
      expect(resolved).not.toContain(CACHE_BREAKPOINT_MARKER)
      expect(resolved).toBe('STABLE\n\nVOLATILE')
    })

    it('strips the marker when the llm has no recognizable platform/model fields at all', () => {
      const resolved = resolveCacheBoundary(marked, {})
      expect(resolved).not.toContain(CACHE_BREAKPOINT_MARKER)
    })

    it('is a no-op when the prompt never had a marker', () => {
      expect(resolveCacheBoundary('PLAIN PROMPT', { modelName: 'gpt-5.2' })).toBe('PLAIN PROMPT')
    })
  })
})
