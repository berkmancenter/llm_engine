/* Words of four or more letters, for the cheap similarity the fold fallback and the repair pass rank by. */
const STOPWORDS = new Set([
  'about',
  'their',
  'there',
  'these',
  'those',
  'which',
  'when',
  'they',
  'have',
  'been',
  'more',
  'than',
  'such',
  'also'
])

export const tokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4 && !STOPWORDS.has(t))
  )

export const overlap = (a: Set<string>, b: Set<string>) => [...a].filter((x) => b.has(x)).length
