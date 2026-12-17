import { describe, expect, it } from 'vitest'
import { fillReadBack } from '../src/browser-worker/action/outcome'

describe('a fill is read back as the field shows it', () => {
  // [asked, what the field shows, a rich editor, matched]
  const matches: Array<[string, string, boolean, boolean]> = [
    ['Ada Lovelace', 'Ada Lovelace', false, true],
    ['Ada', 'Ada ', false, false],
    ['', '', false, true],
    // A rich editor's text, as it reads: no-break spaces, paragraphs and zero-width marks aside.
    ['Hello world', 'Hello\u00a0world\n', true, true],
    ['First\nSecond', 'First\n\nSecond', true, true],
    ['Hi', '\ufeffHi\u200b', true, true],
    ['Hello', 'Hello Hello', true, false],
    ['', '\n', true, true]
  ]
  it.each(matches)('%j shown as %j (editor: %s) matches: %s', (asked, shown, editor, matched) => {
    expect(fillReadBack(asked, { value: shown, editor }).matched).toBe(matched)
  })

  it('says what a field the page rewrote shows and what was asked, and does not fail', () => {
    const read = fillReadBack('5551234567', { value: '(555) 123-4567', editor: false })
    expect(read.matched).toBe(false)
    expect(read.message).toBe('The field shows "(555) 123-4567"; asked "5551234567".')
    expect(fillReadBack('', { value: 'kept', editor: false }).message).toContain('"kept"')
    expect(fillReadBack('x', { value: 'y'.repeat(500), editor: false }).message).toContain(`"${'y'.repeat(200)}…"`)
  })

  it('says nothing of a password field, and does not fail or match it', () => {
    expect(fillReadBack('hunter2', { value: '', editor: false, secret: true })).toEqual({ matched: false })
  })

  it('fails a fill that left the field empty', () => {
    expect(() => fillReadBack('Ada', { value: '', editor: false })).toThrow(/did not stick/)
    expect(() => fillReadBack('Hello', { value: '\n', editor: true })).toThrow(/did not stick/)
  })
})
