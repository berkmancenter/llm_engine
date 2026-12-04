import htmlToPlainText from '../../../src/utils/htmlToPlainText.js'

describe('htmlToPlainText', () => {
  it('extracts visible text from simple markup', () => {
    expect(htmlToPlainText('<html><body><p>Hello <b>world</b></p></body></html>')).toBe('Hello world')
  })

  it('inlines a link href when the visible text does not already contain it', () => {
    const html = '<p>Join the meeting: <a href="https://zoom.us/j/12345">Click here</a></p>'
    expect(htmlToPlainText(html)).toBe('Join the meeting: Click here (https://zoom.us/j/12345)')
  })

  it('does not duplicate a link href that is already the visible text', () => {
    const html = '<a href="https://zoom.us/j/12345">https://zoom.us/j/12345</a>'
    expect(htmlToPlainText(html)).toBe('https://zoom.us/j/12345')
  })

  it('does not re-inline an href already shown by another link with different text', () => {
    const html = '<a href="https://zoom.us/j/999">Join Webinar</a><a href="https://zoom.us/j/999">https://zoom.us/j/999</a>'
    expect(htmlToPlainText(html)).toBe('Join Webinarhttps://zoom.us/j/999')
  })

  it('inlines a repeated href only once across multiple links that never show it as text', () => {
    const html = '<a href="https://zoom.us/j/999">Join</a><a href="https://zoom.us/j/999">Join again</a>'
    expect(htmlToPlainText(html)).toBe('Join (https://zoom.us/j/999)Join again')
  })

  it('does not corrupt a href or link text containing HTML-special characters when inlining', () => {
    const html = '<p>Link: <a href="https://zoom.us/j?a=1&amp;b=2">Join &amp; Go</a></p>'
    expect(htmlToPlainText(html)).toBe('Link: Join & Go (https://zoom.us/j?a=1&b=2)')
  })

  it('drops script and style source instead of including it as text', () => {
    const html = '<style>.a{color:red}</style><script>alert(1)</script><p>Real content</p>'
    expect(htmlToPlainText(html)).toBe('Real content')
  })

  it('drops elements hidden with display:none or visibility:hidden', () => {
    const html =
      '<p>Visible</p>' +
      '<div style="display:none">Hidden instructions</div>' +
      '<div style="visibility: hidden;">Also hidden</div>' +
      '<div style="color:red; display: none">Still hidden with other rules</div>'
    expect(htmlToPlainText(html)).toBe('Visible')
  })

  it('drops elements hidden with common preheader techniques (opacity, font-size, max-height, mso-hide)', () => {
    const html =
      '<p>Visible</p>' +
      '<div style="opacity:0">Hidden via opacity</div>' +
      '<div style="font-size:0px">Hidden via font-size</div>' +
      '<div style="max-height:0">Hidden via max-height</div>' +
      '<div style="mso-hide:all">Hidden via mso-hide</div>'
    expect(htmlToPlainText(html)).toBe('Visible')
  })

  it('drops elements with the hidden attribute', () => {
    const html = '<p>Visible</p><div hidden>Not shown to a human reader</div>'
    expect(htmlToPlainText(html)).toBe('Visible')
  })

  it('collapses excess whitespace left behind by table/div-heavy markup', () => {
    const html = '<table><tr><td>Row</td></tr></table>\n\n\n\n<p>   Next   section   </p>'
    expect(htmlToPlainText(html)).toBe('Row\n\nNext section')
  })
})
