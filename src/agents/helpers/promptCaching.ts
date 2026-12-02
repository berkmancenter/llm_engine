/**
 * Model-agnostic prompt-caching boundary. A prompt-builder marks where a system prompt's
 * stable (reusable across calls) content ends and its volatile (rebuilt every call)
 * content begins via markCacheBoundary() — it never needs to know which model will
 * receive the prompt. resolveCacheBoundary(), called once centrally right before a
 * prompt reaches an LLM, decides what that boundary actually means for the model
 * actually in use. Adding support for a new model's own caching mechanism only ever
 * touches resolveCacheBoundary, not any prompt-builder.
 */

// Internal sentinel. Exported only for claudeHandler.ts's own split logic (it needs the
// literal to find the boundary in the final rendered string) — prompt-builders should
// use markCacheBoundary() instead of referencing this directly.
export const CACHE_BREAKPOINT_MARKER = '\n\n<!-- prompt-cache-breakpoint -->\n\n'

/**
 * Marks the boundary between a system prompt's stable, call-independent prefix and its
 * volatile, always-rebuilt tail. Returns `stable` unchanged if there's no volatile
 * content to append.
 */
export function markCacheBoundary(stable: string, volatile: string): string {
  return volatile ? `${stable}${CACHE_BREAKPOINT_MARKER}${volatile}` : stable
}

// Same Bedrock/Claude instance sniffing llmChain.ts's shouldUseStructuredOutput already
// inlines for an unrelated purpose — kept small and duplicated here, rather than shared,
// to avoid a circular import (claudeHandler.ts imports CACHE_BREAKPOINT_MARKER above).
function isBedrockClaudeLLM(llm: unknown): boolean {
  const candidate = llm as { modelName?: unknown; model?: unknown; baseUrl?: unknown } | null | undefined
  if (typeof candidate?.modelName === 'string' && candidate.modelName.toLowerCase().includes('anthropic')) return true
  if (typeof candidate?.model === 'string' && candidate.model.toLowerCase().includes('anthropic')) return true
  if (typeof candidate?.baseUrl === 'string' && candidate.baseUrl.toLowerCase().includes('bedrock')) return true
  return false
}

/**
 * Resolves a markCacheBoundary() boundary for the model that's actually about to receive
 * this prompt. Called centrally by getChatPromptResponse/getAgentStructuredResponse so no
 * caller upstream of those needs to reason about which model it's talking to.
 *
 * - Bedrock Claude: left untouched — claudeHandler.ts's transformPayloadForClaude splits
 *   on the same marker further downstream, inside Bedrock's own request transform.
 * - Everything else: no caching mechanism is wired up for it yet, so the marker is
 *   removed to keep the prompt clean (OpenAI's own server-side prefix caching still
 *   benefits for free from the stable prefix staying byte-identical — no marker needed
 *   for that). Add a branch here, not at any prompt-builder call site, when another
 *   platform's own caching mechanism gets implemented.
 */
export function resolveCacheBoundary(systemPrompt: string, llm: unknown): string {
  if (isBedrockClaudeLLM(llm)) return systemPrompt
  return systemPrompt.split(CACHE_BREAKPOINT_MARKER).join('\n\n')
}
