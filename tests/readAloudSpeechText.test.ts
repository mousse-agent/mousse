import { describe, expect, it } from 'vitest'
import { CODE_BLOCK_PLACEHOLDER, createStreamSegmenter, FIRST_SENTENCE_CHARS, MAX_SEGMENT_CHARS, markdownToSpeechText } from '../src/renderer/readAloud/speechText'

describe('markdownToSpeechText', () => {
  it('keeps plain prose and collapses whitespace', () => {
    expect(markdownToSpeechText('Hello   there.\nSecond line.\n\n\nNew paragraph.')).toBe('Hello there. Second line.\n\nNew paragraph.')
  })

  it('replaces fenced code blocks with a placeholder', () => {
    const text = markdownToSpeechText('Run this:\n\n```ts\nconst a = 1\n\nconsole.log(a)\n```\n\nThen done.')
    expect(text).toBe(`Run this:\n\n${CODE_BLOCK_PLACEHOLDER}\n\nThen done.`)
    expect(text).not.toContain('console')
  })

  it('treats an unclosed fence as code to the end and honors tilde fences', () => {
    expect(markdownToSpeechText('Before\n```\nnever closed\nmore')).toBe(`Before\n\n${CODE_BLOCK_PLACEHOLDER}`)
    expect(markdownToSpeechText('~~~\n```\ninner\n```\n~~~\nAfter')).toBe(`${CODE_BLOCK_PLACEHOLDER}\n\nAfter`)
  })

  it('drops images and keeps link text without the URL', () => {
    expect(markdownToSpeechText('See ![diagram](a.png) the [docs](https://example.com/x) now.')).toBe('See the docs now.')
    expect(markdownToSpeechText('Visit https://example.com/page today')).toBe('Visit link today')
  })

  it('strips inline code, emphasis and strikethrough markers', () => {
    expect(markdownToSpeechText('Use `npm test` and **bold** with *italic* and ~~gone~~ plus _under_ text.')).toBe(
      'Use npm test and bold with italic and gone plus under text.'
    )
    expect(markdownToSpeechText('Keep snake_case_name and 2*3*4 intact.')).toBe('Keep snake_case_name and 2*3*4 intact.')
  })

  it('removes heading, quote and list markers and ends items as sentences', () => {
    const text = markdownToSpeechText('# Title\n\n> quoted line\n\n- first\n- [x] second item.\n1. numbered')
    expect(text).toBe('Title.\n\nquoted line\n\nfirst.\n\nsecond item.\n\nnumbered.')
  })

  it('flattens tables and drops dividers and rules', () => {
    const text = markdownToSpeechText('| Name | Size |\n| --- | :---: |\n| a | 1 |\n\n---\n\nEnd')
    expect(text).toBe('Name, Size.\n\na, 1.\n\nEnd')
  })

  it('removes HTML tags and decodes common entities', () => {
    expect(markdownToSpeechText('<div>Fish &amp; chips</div><br/>Done')).toBe('Fish & chips Done')
  })

  it('returns an empty string when nothing is speakable', () => {
    expect(markdownToSpeechText('')).toBe('')
    expect(markdownToSpeechText('   \n\n')).toBe('')
    expect(markdownToSpeechText('![only](image.png)')).toBe('')
    expect(markdownToSpeechText('---')).toBe('')
  })
})

describe('createStreamSegmenter', () => {
  it('keeps a short first sentence whole and voices later sentences as they arrive', () => {
    const next = createStreamSegmenter()
    expect(next({ text: 'Sure.' })).toEqual([{ text: 'Sure.', startsMidSentence: false, endsMidSentence: false }])
    expect(next({ text: 'Paris is the capital of France.' })).toEqual([
      { text: 'Paris is the capital of France.', startsMidSentence: false, endsMidSentence: false }
    ])
  })

  it('cuts a long first sentence early so audio can start, then lets later segments grow', () => {
    const next = createStreamSegmenter()
    const segments = next({
      text: 'Paris is the capital of France, and it sits on the Seine in the north of the country, close to many other old towns and quiet villages.'
    })
    expect(segments[0]).toEqual({ text: 'Paris is the capital of France,', startsMidSentence: false, endsMidSentence: true })
    expect(segments[0].text.length).toBeLessThanOrEqual(FIRST_SENTENCE_CHARS)
    expect(segments.at(-1)?.endsMidSentence).toBe(false)
    expect(segments.slice(1).every((segment) => segment.startsMidSentence)).toBe(true)
    // Nothing is added at the cut, and the rest of the sentence stays whole.
    expect(segments.map((segment) => segment.text).join(' ')).toBe(
      'Paris is the capital of France, and it sits on the Seine in the north of the country, close to many other old towns and quiet villages.'
    )
  })

  it('keeps later sentences whole once segments have grown, and cuts longer ones without adding a comma', () => {
    const next = createStreamSegmenter()
    for (const text of ['Sure, this opening sentence is about sixty characters long.', 'A second one.', 'A third one.', 'A fourth.']) next({ text })
    const whole = 'This later sentence runs well past the old ramp limits, with a colon here: and more words after it until it ends.'
    expect(whole.length).toBeLessThanOrEqual(MAX_SEGMENT_CHARS)
    expect(next({ text: whole })).toEqual([{ text: whole, startsMidSentence: false, endsMidSentence: false }])
    const huge = `${'one more clause of a very long sentence, '.repeat(8)}and the end.`
    const parts = next({ text: huge })
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.map((part) => part.text).join(' ')).toBe(huge.trim())
    for (const part of parts) expect(part.text.length).toBeLessThanOrEqual(MAX_SEGMENT_CHARS)
  })

  it('carries a sentence that goes on in the next piece across both pieces', () => {
    const next = createStreamSegmenter()
    expect(next({ text: 'Paris is lovely in spring', continues: true })).toEqual([
      { text: 'Paris is lovely in spring', startsMidSentence: false, endsMidSentence: true }
    ])
    expect(next({ text: 'when the trees bloom.' })).toEqual([
      { text: 'when the trees bloom.', startsMidSentence: true, endsMidSentence: false }
    ])
  })
})
