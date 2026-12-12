import * as fuzzball from 'fuzzball'
import { AgentMessageActions } from '../../types/index.types.js'
import type { Announcement, IMessage } from '../../types/index.types.js'
import { extractMessageText } from './slashCommandParser.js'
import { matchBotMention, normalizeBotMention } from './intentChecks.js'
import { extractCompleteSentences } from './llmChain.js'

// Same threshold convention as matchBotMention in intentChecks.ts.
const ANNOUNCEMENT_NAME_MATCH_THRESHOLD = 70

/**
 * Checks whether a text message contains a "hey <botName>" wake-word directive anywhere
 * and returns the question text that follows it (if any).
 *
 * "hey" is checked for an EXACT match (not fuzzy). It is a short, common, unambiguous
 * word that speech-to-text transcribes reliably. Fuzzy matching "hey" backfired: fuzzball
 * scores "they" at 86 against "hey" (above any reasonable threshold), so any message
 * containing "they"/"their" immediately followed by anything resembling the bot name
 * would trigger a spurious response.
 *
 * The bot name token IS fuzzy-matched (via matchBotMention) since ASR frequently
 * mistranscribes unfamiliar names.
 */
function matchHeyDirective(text: string, botName: string): { matched: boolean; question: string } {
  const words = text.trim().split(/\s+/)
  if (words.length < 2) return { matched: false, question: '' }

  for (let i = 0; i < words.length - 1; i++) {
    const heyToken = words[i].replace(/[,!.]+$/, '').toLowerCase()
    if (heyToken === 'hey' && matchBotMention([words[i + 1]], botName)) {
      const extracted = words
        .slice(i + 2)
        .join(' ')
        .trim()
      const question = extracted.charAt(0).toUpperCase() + extracted.slice(1)
      return { matched: true, question }
    }
  }

  return { matched: false, question: '' }
}

/**
 * Returns the extracted question text if a voice agent should respond to userMessage,
 * or null otherwise.
 *
 * Handles two activation patterns:
 * 1. "hey <botName>, <question>" — question is extracted from the same message.
 * 2. "hey <botName>" (bare) followed by a separate message — the follow-up message
 *    becomes the question.
 *
 */
export function extractVoiceQuestion(
  userMessage: IMessage,
  conversationMessages: IMessage[],
  botName: string
): string | null {
  const messageText = extractMessageText(userMessage)
  const { matched, question } = matchHeyDirective(messageText, botName)

  if (matched && question) return question
  if (matched && !question) return null // bare trigger — wait for next message

  // No trigger in current message — check if the previous transcript message was a bare "hey <botName>"
  const prevTranscriptMessage = [...conversationMessages]
    .reverse()
    .find((msg) => msg.channels?.some((c) => c === 'transcript'))
  if (prevTranscriptMessage) {
    const prevText = extractMessageText(prevTranscriptMessage)
    const prev = matchHeyDirective(prevText, botName)
    if (prev.matched && !prev.question) return messageText
  }

  return null
}

/**
 * Checks whether the text following a wake-word trigger (e.g. "read the kudos") names one of
 * the conversation's announcements, so voiceAssistant can read it verbatim instead of asking
 * the LLM. `questionText` has already passed through the wake-word check by the time this
 * runs, so there's no need to also require a specific command verb like "read" — fuzzy-matching
 * each announcement's `name` against the whole question text is enough, and tolerates ASR
 * mis-transcription the same way bot-name matching already does.
 *
 * Returns the single best-matching announcement, or undefined if none clear the threshold.
 */
export function matchAnnouncementTrigger(questionText: string, announcements: Announcement[]): Announcement | undefined {
  const lowerQuestion = questionText.toLowerCase()
  let best: { announcement: Announcement; score: number } | undefined
  for (const announcement of announcements) {
    const score = fuzzball.partial_ratio(lowerQuestion, announcement.name.toLowerCase())
    if (score >= ANNOUNCEMENT_NAME_MATCH_THRESHOLD && (!best || score > best.score)) {
      best = { announcement, score }
    }
  }
  return best?.announcement
}

/**
 * System prompt addendum for agents whose output will be read aloud by a text-to-speech
 * system. Append this after all other prompt sections (including behaviorPolicy) so that
 * TTS constraints hard-override any conflicting style guidance above.
 *
 * Asks for a short spoken paraphrase first, closed by a literal `</voice>` marker, then
 * the normal full-detail answer for posting to chat.
 */
export const VOICE_OUTPUT_RULES = `

**Your reply has two parts, in this exact order:**
1. A short spoken paraphrase — 1-2 sentences, 3 at absolute most — closed by a literal \`</voice>\` marker.
2. Your full, normal answer, exactly as you'd otherwise write it for chat (any length, Markdown, citations, links — no constraints here).

**The spoken part (before \`</voice>\`) must:**
- Be plain spoken sentences only. No Markdown, bullets, headers, or asterisks.
- Regardless of any citation guidance above: never include a URL, link, or raw ID. Cite sources by name in the sentence (e.g. "according to the transcript").
- Not narrate — skip "Let me check that" and similar; just answer.
- Be a paraphrase, not a verbatim prefix of the full answer below it.

Example — question: "What's on the agenda for today?"
<voice>Today covers the budget review and two breakout sessions.</voice>

## Agenda
- **10am** — Budget review
- **11:30am** — Breakout sessions (see #breakouts for room assignments)
- **1pm** — Wrap-up and Q&A

Always include the \`</voice>\` marker, even for a short answer — never skip straight to the full answer.`

// Exported so callers that stream live (streamAgentAndReportChunks, via getAgentStructuredResponse's
// hardBreakMarker option) can release the voice section the instant it appears in the raw stream,
// independent of parseVoiceSection/createVoiceChunkFilter's own (sentence-boundary-based) handling.
export const VOICE_SECTION_END_MARKER = '</voice>'
const VOICE_SECTION_START_MARKER = '<voice>'

/**
 * Splits a VOICE_OUTPUT_RULES-shaped response into its spoken paraphrase and its full chat
 * text. Keyed only on the closing marker — a leading `<voice>` tag is stripped if present
 * but never required, since the closing marker alone is enough to know where to cut.
 *
 * Returns `voiceText: null` when the marker is missing — there is no recovery of a spoken
 * paraphrase here by design; callers should treat that as "use the full text as-is", the same
 * behavior as before this feature existed. `chatText` still strips a leading `<voice>` tag in
 * this case, though: an opened-but-never-closed tag would otherwise show up verbatim in chat.
 */
export function parseVoiceSection(fullText: string): { voiceText: string | null; chatText: string } {
  const markerIndex = fullText.indexOf(VOICE_SECTION_END_MARKER)
  if (markerIndex === -1) {
    const chatText = fullText.startsWith(VOICE_SECTION_START_MARKER)
      ? fullText.slice(VOICE_SECTION_START_MARKER.length).trim()
      : fullText
    return { voiceText: null, chatText }
  }

  let voiceText = fullText.slice(0, markerIndex).trim()
  if (voiceText.startsWith(VOICE_SECTION_START_MARKER)) {
    voiceText = voiceText.slice(VOICE_SECTION_START_MARKER.length).trim()
  }
  const chatText = fullText.slice(markerIndex + VOICE_SECTION_END_MARKER.length).trim()
  return { voiceText, chatText }
}

// A real, compliant 1-3 sentence paraphrase has run up to ~226 characters in practice.
// This is comfortably above that — generous headroom for a normal paraphrase
// that happens to run a bit long — but well short of an entire multi-paragraph chat answer.
// Exists specifically for when the model never produces a </voice> marker at all
const MAX_VOICE_CHARS = 350

/**
 * From an ordered list of sentence-sized pieces, keeps whichever leading run of them stays
 * within budget — always keeping at least the first piece, even if it alone exceeds the budget
 * (speaking something slightly long beats speaking nothing), and otherwise stopping before
 * whichever piece would push the running total over. Never truncates inside a piece.
 */
function takeWithinBudget(pieces: string[], budget: number): string[] {
  const kept: string[] = []
  let total = 0
  for (const piece of pieces) {
    if (kept.length > 0 && total + piece.length > budget) break
    kept.push(piece)
    total += piece.length
  }
  return kept
}

/**
 * Strips link markup before a piece of text is actually spoken. VOICE_OUTPUT_RULES already
 * tells the model never to put a URL/link in the spoken section, so this is purely a defense
 * for the degraded paths below: when `</voice>` never appears, they end up speaking from the
 * unconstrained chat answer instead, which is explicitly allowed to have links. A Markdown
 * link keeps its label text; a bare URL has no label to fall back to, so it's dropped entirely.
 */
// No trim here: callers that stream live rely on a chunk's own leading/trailing whitespace
// (e.g. a space carried over between two chunks) being preserved verbatim. Callers decide
// for themselves, via a trimmed truthiness check, whether a cleaned piece is worth forwarding.
function stripLinksForSpeech(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)\s]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[ \t]{2,}/g, ' ')
}

/**
 * Bounds a complete (already fully-generated, not streamed) piece of voice text to
 * MAX_VOICE_CHARS, keeping only whole sentences — see MAX_VOICE_CHARS' own doc comment for why.
 * Used by the no-tools path's single fallback chunk, which — like the live filter below — can
 * otherwise end up speaking an entire, unbounded chat answer when no </voice> marker was ever
 * found.
 */
export function boundVoiceText(text: string): string {
  const { sentences, remainder } = extractCompleteSentences(text)
  const wholeSentences = remainder.trim() ? [...sentences, remainder.trim()] : sentences
  const pieces = wholeSentences.length > 0 ? wholeSentences : [text]
  return takeWithinBudget(pieces, MAX_VOICE_CHARS)
    .map(stripLinksForSpeech)
    .filter((piece) => piece.trim())
    .join(' ')
}

/**
 * Wraps a live per-sentence onChunk callback (see streamAgentAndReportChunks) so only the
 * spoken-paraphrase section ever reaches it: strips a leading `<voice>` tag from the first
 * chunk if present, forwards text up to `</voice>` (which may land mid-chunk, since sentence
 * boundaries don't know about the marker), then silently discards that chunk's remainder
 * and every chunk after it. If `</voice>` never appears, every chunk is forwarded (minus any
 * link markup, see stripLinksForSpeech) — up to MAX_VOICE_CHARS, stopping cleanly after a whole
 * sentence rather than indefinitely (the "speak everything" fallback this feature had before now
 * has a floor, not an unbounded reading of the entire eventual chat answer).
 */
export function createVoiceChunkFilter(onVoiceChunk: (text: string) => void): (chunk: string) => void {
  let started = false
  let ended = false
  let forwardedChars = 0

  function forward(piece: string) {
    const cleaned = stripLinksForSpeech(piece)
    if (!cleaned.trim()) return
    if (forwardedChars > 0 && forwardedChars + cleaned.length > MAX_VOICE_CHARS) {
      ended = true
      return
    }
    onVoiceChunk(cleaned)
    forwardedChars += cleaned.length
  }

  return (chunk: string) => {
    if (ended) return
    let text = chunk
    if (!started) {
      started = true
      if (text.startsWith(VOICE_SECTION_START_MARKER)) text = text.slice(VOICE_SECTION_START_MARKER.length)
    }
    const markerIndex = text.indexOf(VOICE_SECTION_END_MARKER)
    if (markerIndex === -1) {
      if (text) forward(text)
      return
    }
    const before = text.slice(0, markerIndex)
    if (before) forward(before)
    ended = true
  }
}

/**
 * Standard evaluate result for voice-triggered agents.
 *
 * Returns CONTRIBUTE when a question is ready, OK (with normalized body) for a bare
 * "hey <botName>" trigger, or OK (unchanged) when no trigger is detected.
 * Agents with additional pre-checks should handle those
 * before calling this.
 */
export function evaluateVoiceTrigger(userMessage: IMessage, botName: string, conversationMessages: IMessage[]) {
  const questionText = extractVoiceQuestion(userMessage, conversationMessages, botName)
  if (questionText) {
    const modifiedMessage = { ...userMessage, body: normalizeBotMention(userMessage.body as string, botName, false) }
    return {
      userMessage: modifiedMessage,
      action: AgentMessageActions.CONTRIBUTE,
      userContributionVisible: true,
      suggestion: undefined
    }
  }

  const messageText = extractMessageText(userMessage)
  const { matched } = matchHeyDirective(messageText, botName)
  if (matched) {
    const modifiedMessage = { ...userMessage, body: normalizeBotMention(userMessage.body as string, botName, false) }
    return {
      userMessage: modifiedMessage,
      action: AgentMessageActions.OK,
      userContributionVisible: true,
      suggestion: undefined
    }
  }

  return { userMessage, action: AgentMessageActions.OK, userContributionVisible: true, suggestion: undefined }
}
