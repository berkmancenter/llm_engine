import { AgentMessageActions, Announcement } from '../../../../src/types/index.types.js'
import {
  evaluateVoiceTrigger,
  extractVoiceQuestion,
  matchAnnouncementTrigger,
  VOICE_OUTPUT_RULES,
  parseVoiceSection,
  createVoiceChunkFilter,
  boundVoiceText
} from '../../../../src/agents/helpers/voiceDirectives.js'

function announcement(name: string): Announcement {
  return { name, body: 'placeholder body' } as Announcement
}

function msg(body: string, channels = ['transcript']) {
  return { body, bodyType: 'text', channels } as never
}

const botName = 'Berkie'

describe('VOICE_OUTPUT_RULES', () => {
  it('is a non-empty string', () => {
    expect(typeof VOICE_OUTPUT_RULES).toBe('string')
    expect(VOICE_OUTPUT_RULES.length).toBeGreaterThan(0)
  })

  it('contains the no-Markdown constraint', () => {
    expect(VOICE_OUTPUT_RULES.toLowerCase()).toContain('markdown')
  })

  it('contains the no-URL constraint', () => {
    expect(VOICE_OUTPUT_RULES.toLowerCase()).toMatch(/url|link/)
  })

  it('contains the regardless override so it wins over tool citation guidance', () => {
    expect(VOICE_OUTPUT_RULES.toLowerCase()).toContain('regardless')
  })

  it('tells the model to close the spoken paraphrase with a literal </voice> marker', () => {
    expect(VOICE_OUTPUT_RULES).toContain('</voice>')
  })

  it('includes a worked example showing the marker in context, not just a described rule', () => {
    expect(VOICE_OUTPUT_RULES.toLowerCase()).toContain('example')
    expect(VOICE_OUTPUT_RULES).toMatch(/<voice>.*<\/voice>/s)
  })

  it('tells the model the full answer after the marker is unconstrained', () => {
    expect(VOICE_OUTPUT_RULES.toLowerCase()).toMatch(/no constraints|any length/)
  })
})

describe('evaluateVoiceTrigger', () => {
  it('contributes when message contains an inline hey trigger with a question', () => {
    const result = evaluateVoiceTrigger(msg(`hey ${botName} what is going on?`), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe(`hey ${botName} what is going on?`)
  })

  it('returns OK when no hey trigger is present', () => {
    const result = evaluateVoiceTrigger(msg('part-time work is interesting'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.OK)
    expect(result.userMessage.body).toBe('part-time work is interesting')
  })

  it('returns OK for a bare hey trigger with no question, waiting for next message', () => {
    const result = evaluateVoiceTrigger(msg(`hey ${botName}`), botName, [])
    expect(result.action).toEqual(AgentMessageActions.OK)
    expect(result.userMessage.body).toBe(`hey ${botName}`)
  })

  it('normalizes misspelled bot name for inline hey trigger', () => {
    const result = evaluateVoiceTrigger(msg('hey Burkie what is part-time work?'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe(`hey ${botName} what is part-time work?`)
  })

  it('normalizes misspelled bot name for bare hey trigger', () => {
    const result = evaluateVoiceTrigger(msg('hey berkey'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.OK)
    expect(result.userMessage.body).toBe(`hey ${botName}`)
  })

  it('contributes for a deferred question when previous transcript message was a bare hey trigger', () => {
    const prevMsg = msg(`hey ${botName}`)
    const currMsg = msg('what did Jessica say about flexible work?')
    const result = evaluateVoiceTrigger(currMsg, botName, [prevMsg])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe('what did Jessica say about flexible work?')
  })

  it('returns OK when previous transcript message had an inline question, not a bare trigger', () => {
    const prevMsg = msg(`hey ${botName} what is part-time work?`)
    const currMsg = msg('tell me more')
    const result = evaluateVoiceTrigger(currMsg, botName, [prevMsg])
    expect(result.action).toEqual(AgentMessageActions.OK)
    expect(result.userMessage.body).toBe('tell me more')
  })

  it('matches hey trigger anywhere in the message, not just at the start', () => {
    const result = evaluateVoiceTrigger(msg(`so hey ${botName} what is this talk about?`), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
  })

  it('returns OK for bare hey trigger mid-message with no question after it', () => {
    const result = evaluateVoiceTrigger(msg(`okay so hey ${botName}`), botName, [])
    expect(result.action).toEqual(AgentMessageActions.OK)
  })

  it('handles punctuation on hey and bot name (hey, Berkie,)', () => {
    const result = evaluateVoiceTrigger(msg('hey, Berkie, what is part-time work?'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
  })

  // Fuzzy bot name matching — fuzzball scores vs 'Berkie'
  it('fuzzy matches "Burkie" (~83, passes threshold)', () => {
    const result = evaluateVoiceTrigger(msg('hey Burkie what is part-time work?'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe(`hey ${botName} what is part-time work?`)
  })

  it('fuzzy matches "Birkie" (~83, passes threshold)', () => {
    const result = evaluateVoiceTrigger(msg('hey Birkie what is part-time work?'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe(`hey ${botName} what is part-time work?`)
  })

  it('fuzzy matches "Berkee" (~83, passes threshold)', () => {
    const result = evaluateVoiceTrigger(msg('hey Berkee what is part-time work?'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe(`hey ${botName} what is part-time work?`)
  })

  it('fuzzy matches "Berkye" (~83, passes threshold)', () => {
    const result = evaluateVoiceTrigger(msg('hey Berkye what is part-time work?'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe(`hey ${botName} what is part-time work?`)
  })

  it('fuzzy matches "Berk" (~80, passes threshold)', () => {
    const result = evaluateVoiceTrigger(msg('hey Berk what is part-time work?'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe(`hey ${botName} what is part-time work?`)
  })

  it('fuzzy matches "Berky" (~73, passes nameMatchThreshold of 70)', () => {
    const result = evaluateVoiceTrigger(msg('hey Berky what is part-time work?'), botName, [])
    expect(result.action).toEqual(AgentMessageActions.CONTRIBUTE)
    expect(result.userMessage.body).toBe(`hey ${botName} what is part-time work?`)
  })
})

describe('extractVoiceQuestion', () => {
  it('returns null when no hey trigger is present', () => {
    expect(extractVoiceQuestion(msg('part-time work is interesting'), [], botName)).toBeNull()
  })

  it('returns null for a bare hey trigger with no inline question', () => {
    expect(extractVoiceQuestion(msg(`hey ${botName}`), [], botName)).toBeNull()
  })

  it('returns the inline question text', () => {
    expect(extractVoiceQuestion(msg(`hey ${botName} what is part-time work?`), [], botName)).toBe('What is part-time work?')
  })

  it('capitalizes the first letter of the extracted question', () => {
    expect(extractVoiceQuestion(msg(`hey ${botName} what is this?`), [], botName)).toBe('What is this?')
  })

  it('returns current message text when previous transcript message was a bare hey trigger', () => {
    const prevMsg = msg(`hey ${botName}`)
    const currMsg = msg('what did Jessica say about flexible work?')
    expect(extractVoiceQuestion(currMsg, [prevMsg], botName)).toBe('what did Jessica say about flexible work?')
  })

  it('returns null when previous transcript message had an inline question', () => {
    const prevMsg = msg(`hey ${botName} what is part-time work?`)
    const currMsg = msg('tell me more')
    expect(extractVoiceQuestion(currMsg, [prevMsg], botName)).toBeNull()
  })

  it('only uses the previous transcript message for deferred lookback, ignoring non-transcript messages', () => {
    const nonTranscriptMsg = msg(`hey ${botName}`, ['chat'])
    const currMsg = msg('what did Jessica say?')
    // non-transcript messages should not act as a bare trigger
    expect(extractVoiceQuestion(currMsg, [nonTranscriptMsg], botName)).toBeNull()
  })
})

describe('matchAnnouncementTrigger', () => {
  it('matches when the question text names an announcement exactly', () => {
    const kudos = announcement('kudos')
    expect(matchAnnouncementTrigger('read the kudos', [kudos])).toBe(kudos)
  })

  it('matches on a natural phrasing variant, not just a fixed "read <name>" verb', () => {
    const kudos = announcement('kudos')
    expect(matchAnnouncementTrigger('can you give us the kudos', [kudos])).toBe(kudos)
    expect(matchAnnouncementTrigger('share kudos please', [kudos])).toBe(kudos)
  })

  it('tolerates ASR-style mis-transcription of the announcement name', () => {
    const kudos = announcement('kudos')
    expect(matchAnnouncementTrigger('read the cuedos', [kudos])).toBe(kudos)
  })

  it('returns undefined when nothing matches', () => {
    const kudos = announcement('kudos')
    expect(matchAnnouncementTrigger('what time does the keynote start', [kudos])).toBeUndefined()
  })

  it('returns undefined for an empty announcements list', () => {
    expect(matchAnnouncementTrigger('read the kudos', [])).toBeUndefined()
  })

  it('picks the best-scoring match when multiple announcements are present', () => {
    const kudos = announcement('kudos')
    const sponsors = announcement('sponsors')
    expect(matchAnnouncementTrigger('read the sponsors', [kudos, sponsors])).toBe(sponsors)
    expect(matchAnnouncementTrigger('read the kudos', [kudos, sponsors])).toBe(kudos)
  })
})

describe('parseVoiceSection', () => {
  it('splits a well-formed response into the spoken paraphrase and the chat text', () => {
    const result = parseVoiceSection('<voice>Short version.</voice>Full detailed answer.')
    expect(result).toEqual({ voiceText: 'Short version.', chatText: 'Full detailed answer.' })
  })

  it('tolerates a missing opening tag, keyed only on the closing marker', () => {
    const result = parseVoiceSection('Short version.</voice>Full detailed answer.')
    expect(result).toEqual({ voiceText: 'Short version.', chatText: 'Full detailed answer.' })
  })

  it('trims surrounding whitespace on both sides of the marker', () => {
    const result = parseVoiceSection('<voice>  Short version.  </voice>\n\nFull detailed answer.\n')
    expect(result).toEqual({ voiceText: 'Short version.', chatText: 'Full detailed answer.' })
  })

  it('returns voiceText null and the full text unchanged when the marker is missing', () => {
    const result = parseVoiceSection('Just one plain answer, no marker at all.')
    expect(result).toEqual({ voiceText: null, chatText: 'Just one plain answer, no marker at all.' })
  })

  it('strips a leading <voice> tag from chatText when opened but never closed, so it never leaks into chat', () => {
    const result = parseVoiceSection('<voice>Started the paraphrase but never closed it.')
    expect(result).toEqual({ voiceText: null, chatText: 'Started the paraphrase but never closed it.' })
  })

  it('splits on the first closing marker when one appears more than once', () => {
    const result = parseVoiceSection('<voice>Short.</voice>Detail mentions a literal </voice> string.')
    expect(result).toEqual({ voiceText: 'Short.', chatText: 'Detail mentions a literal </voice> string.' })
  })
})

describe('createVoiceChunkFilter', () => {
  it('forwards every chunk unchanged when the marker never appears', () => {
    const spoken: string[] = []
    const filter = createVoiceChunkFilter((text) => spoken.push(text))

    filter('This is the first sentence.')
    filter(' This is the second.')

    expect(spoken).toEqual(['This is the first sentence.', ' This is the second.'])
  })

  it('strips a leading <voice> tag from the first chunk', () => {
    const spoken: string[] = []
    const filter = createVoiceChunkFilter((text) => spoken.push(text))

    filter('<voice>Short paraphrase.')

    expect(spoken).toEqual(['Short paraphrase.'])
  })

  it('forwards only the portion before the marker, even when it lands mid-chunk', () => {
    const spoken: string[] = []
    const filter = createVoiceChunkFilter((text) => spoken.push(text))

    filter('<voice>Short paraphrase.</voice>Full detailed answer begins here.')

    expect(spoken).toEqual(['Short paraphrase.'])
  })

  it('discards every chunk after the one containing the marker', () => {
    const spoken: string[] = []
    const filter = createVoiceChunkFilter((text) => spoken.push(text))

    filter('<voice>Short paraphrase.</voice>')
    filter('Full detailed answer, sentence one.')
    filter(' Sentence two.')

    expect(spoken).toEqual(['Short paraphrase.'])
  })

  it('never calls onVoiceChunk for an empty remainder before the marker', () => {
    const spoken: string[] = []
    const filter = createVoiceChunkFilter((text) => spoken.push(text))

    filter('<voice></voice>Full detailed answer.')

    expect(spoken).toEqual([])
  })

  // Regression coverage for a real failure: when the model never produces </voice> at all, the
  // designed fallback ("speak everything") used to mean reading an entire, unbounded chat
  // answer aloud — confirmed live. These pin down that the budget actually stops it.
  describe('when no </voice> marker is ever found (the degraded "speak everything" case)', () => {
    it('stops forwarding once the budget is spent, across many separate calls', () => {
      const spoken: string[] = []
      const filter = createVoiceChunkFilter((text) => spoken.push(text))

      // A long sentence each, no marker anywhere — simulates an entire multi-sentence chat
      // answer streaming in with no </voice> to cut it off.
      const sentence = 'This is one reasonably long sentence of a much longer eventual answer.'
      for (let i = 0; i < 10; i++) filter(`${sentence} `)

      const totalSpoken = spoken.join('').length
      expect(totalSpoken).toBeLessThan(sentence.length * 10)
      expect(totalSpoken).toBeGreaterThan(0)
      // Never cut mid-sentence: every forwarded piece is one of the whole repeated sentences.
      spoken.forEach((piece) => expect(piece.trim()).toBe(sentence))
    })

    it('still forwards a single very long piece in full rather than producing nothing', () => {
      const spoken: string[] = []
      const filter = createVoiceChunkFilter((text) => spoken.push(text))

      const veryLong = `${'A'.repeat(500)}.`
      filter(veryLong)

      expect(spoken).toEqual([veryLong])
    })

    it('strips a Markdown link down to its label, and drops a bare URL entirely', () => {
      const spoken: string[] = []
      const filter = createVoiceChunkFilter((text) => spoken.push(text))

      filter('See [the transcript](https://example.com/t) for more. Also https://example.com/raw here.')

      expect(spoken.join('')).toBe('See the transcript for more. Also here.')
      expect(spoken.join('')).not.toMatch(/https?:\/\//)
    })

    it('emits nothing for a chunk that is only a bare URL', () => {
      const spoken: string[] = []
      const filter = createVoiceChunkFilter((text) => spoken.push(text))

      filter('https://example.com/only-a-link')

      expect(spoken).toEqual([])
    })
  })
})

describe('boundVoiceText', () => {
  it('leaves short text unchanged', () => {
    expect(boundVoiceText('Lunch is at noon.')).toBe('Lunch is at noon.')
  })

  it('strips a Markdown link down to its label, and drops a bare URL entirely', () => {
    const result = boundVoiceText('See [the transcript](https://example.com/t) for more. Also https://example.com/raw here.')
    expect(result).toBe('See the transcript for more. Also here.')
    expect(result).not.toMatch(/https?:\/\//)
  })

  it('bounds a long, unbounded fallback answer to whole sentences within the budget', () => {
    const sentence = 'This is one reasonably long sentence of a much longer eventual answer.'
    const longAnswer = Array(10).fill(sentence).join(' ')

    const bounded = boundVoiceText(longAnswer)

    expect(bounded.length).toBeLessThan(longAnswer.length)
    expect(bounded.length).toBeGreaterThan(0)
    expect(longAnswer).toContain(bounded.split(' ').slice(0, 5).join(' '))
  })
})
