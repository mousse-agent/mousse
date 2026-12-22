/**
 * An HTML card's words, for everywhere its layout isn't drawn: a notification, the journal, a phone. They must hold what
 * the card says and none of its code, and reading them must stay quick however the source is written.
 */
import { describe, expect, it } from 'vitest'
import { cardHtmlText } from '../../src/shared/bots/personal/cardHtml'

describe('the words of an HTML card', () => {
  it.each([
    ['blocks on lines of their own, and words inside a line together', '<div><p>One <b>bold</b> word</p><p>two</p></div>', 'One bold word\ntwo'],
    ['a table by its rows', '<table><tr><th>City</th><th>Days</th></tr><tr><td>Rome</td><td>3</td></tr></table>', 'City Days\nRome 3'],
    ['a list, and line breaks', '<ul><li>a<li>b</ul>c<br>d', 'a\nb\nc\nd'],
    ['a picture by what it shows', '<p>See <img src="https://a.example/x.png" alt="The Forum">now</p><img src="x">', 'See The Forum now'],
    ['a drawing by its text', '<svg><title>Sales</title><rect width="1"/><text x="1">Mon</text><text>Tue</text></svg>', 'Sales\nMon\nTue'],
    ['no style, script or comment', '<style>p > b{color:red}</style><p>a</p><script>let x = "<p>no</p>"</script><!-- <p>no</p> --><p>b</p>', 'a\nb'],
    ['a value with > in it', '<p title="a > b">c</p>', 'c'],
    ['signs written as codes', '5 &lt; 6 &amp; 7&nbsp;&gt; 3 &#8364;&#x41; &what; &amp;lt;', '5 < 6 & 7 > 3 €A &what; &lt;'],
    ['a sign that is no tag', 'x < 5 and y > 3', 'x < 5 and y > 3'],
    ['a page left unfinished', '<p>a</p><style>p{', 'a'],
    ['nothing to read', '<svg><circle r="1"/></svg>', '']
  ])('%s', (_what, html, words) => expect(cardHtmlText(html)).toBe(words))

  it.each([['<a '.repeat(8_000)], [`<a ${'x="'.repeat(8_000)}`], ['<!--'.repeat(6_000)], ['<style>'.repeat(3_400)], [`<img ${'alt '.repeat(6_000)}`], [' '.repeat(24_000)], ['&'.repeat(24_000)]])('is quick for %#', (html) => {
    const from = performance.now()
    cardHtmlText(html)
    expect(performance.now() - from).toBeLessThan(250)
  })
})
