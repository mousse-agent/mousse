/**
 * What a bot is told about its browser matches how it works: it shares one tab list with its owner, `browser_open`
 * with no url picks up the tab in front, tabs stay open across turns, a tab the owner took back is off limits, and
 * each turn starts with no browser session.
 */
import { describe, expect, it } from 'vitest'
import { botCatalogueGroup } from '../../src/shared/bots/personal/catalogue'
import { botPowerNotes } from '../../src/mms/bots/instructions'
import { askText } from '../../src/shared/bots/personal/askText'

describe("a bot's browser guidance", () => {
  const texts = {
    'the browser group': botCatalogueGroup('browser')!.guidance!,
    'the power notes': botPowerNotes()
  }

  it.each(Object.entries(texts))('%s: one shared tab list, picked up with browser_open with no url, each turn', (_name, text) => {
    expect(text).toMatch(/share/i)
    expect(text).toMatch(/one tab list/)
    expect(text).toContain('browser_open with no url')
    expect(text).toMatch(/each turn starts with no browser session; call browser_open with no url to pick your tab up again/i)
    expect(text).not.toMatch(/apart from the owner's tabs/i)
    expect(text).not.toMatch(/the tabs you opened close/i)
  })

  it('the browser group, loaded when the bot looks it up: the tab in front, tabs kept across turns, a taken-back tab left alone', () => {
    const text = texts['the browser group']
    expect(text).toMatch(/browser_open with no url picks up the tab in front, the one your owner has open/)
    expect(text).toMatch(/tabs stay open across turns/i)
    expect(text).toMatch(/A tab your owner took back is theirs alone/)
  })

  it("the owner's permission card says the tabs are shared", () => {
    const { note } = askText({ tool: 'browser' } as never)
    expect(note).not.toMatch(/apart from your tabs/i)
    expect(note).toMatch(/shares with you/)
  })
})
