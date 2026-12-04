import * as cheerio from 'cheerio'

/* Caps cheerio.load's two full tree traversals below against an oversized/adversarial payload;
   generous for any real email (HTML emails rarely exceed a few hundred KB). */
const MAX_HTML_CHARS = 500_000

/* Common techniques for hiding "preheader"/injected text from a human reader while leaving it in
   the DOM text nodes cheerio reads regardless of how the markup would render. Not exhaustive. */
const isHiddenStyle = (style: string) => {
  const normalized = style.toLowerCase().replace(/\s+/g, '')
  return ['display:none', 'visibility:hidden', 'opacity:0', 'font-size:0', 'max-height:0', 'mso-hide:all'].some((hidden) =>
    normalized.includes(hidden)
  )
}

/**
 * Converts HTML to plain text for LLM extraction: drops script/style/hidden elements and inlines
 * link targets as "text (href)" so a link isn't lost when its href isn't repeated in visible text.
 */
export default function htmlToPlainText(html: string) {
  const $ = cheerio.load(html.slice(0, MAX_HTML_CHARS))
  $('script, style, head').remove()
  $('[hidden]').remove()
  $('*').each((_, el) => {
    const style = $(el).attr('style')
    if (style && isHiddenStyle(style)) $(el).remove()
  })

  // A href already visible anywhere in the document (this link's own text, a sibling link, a plain-
  // text fallback URL) doesn't need repeating; .text() as the setter (not replaceWith on a string)
  // keeps the href literal instead of having cheerio re-parse it as HTML/entities.
  const originalText = $.root().text()
  const alreadyShown = new Set<string>()
  $('a[href]').each((_, el) => {
    const $link = $(el)
    const href = $link.attr('href')
    if (!href || originalText.includes(href) || alreadyShown.has(href)) return
    $link.text(`${$link.text().trim()} (${href})`)
    alreadyShown.add(href)
  })

  return $.root()
    .text()
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
