import PLAIN_LANGUAGE_TERM_RULES from '../../../src/agents/helpers/plainLanguageRules.js'
import { UNPACK_PASSAGE_SYSTEM_PROMPT } from '../../../src/agents/helpers/unpackPassage.js'
import { CATCH_UP_SYSTEM_PROMPT } from '../../../src/agents/eventAssistant/unpackHandler.js'

describe('PLAIN_LANGUAGE_TERM_RULES', () => {
  it('pitches explanations at a high school student and bans words that make the reader feel slow', () => {
    expect(PLAIN_LANGUAGE_TERM_RULES).toContain('high school student')
    expect(PLAIN_LANGUAGE_TERM_RULES).toContain('"simply"')
  })

  // Prompts are LangChain templates, where a single brace starts a variable
  it('contains no braces, so it can be dropped into any prompt template', () => {
    expect(PLAIN_LANGUAGE_TERM_RULES).not.toMatch(/[{}]/)
  })

  it.each([
    ['passage explanation', UNPACK_PASSAGE_SYSTEM_PROMPT],
    ['catch-up summary', CATCH_UP_SYSTEM_PROMPT]
  ])('is part of the Unpacker %s prompt', (_name, prompt) => {
    expect(prompt).toContain(PLAIN_LANGUAGE_TERM_RULES)
  })
})
