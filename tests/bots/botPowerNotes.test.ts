/**
 * The power lines left the base text for a generated block (`botPowerNotes`), so an owner's edit of Mousse's text never
 * freezes them. Before, the base text held all seven and lines starting with the prefixes below were cut out for each
 * power the owner switched off. Every combination must still send the same lines (order aside).
 */
import { describe, expect, it } from 'vitest'
import { BOT_BASE_INSTRUCTIONS, BOT_POWER_NOTES_HEADING, BOT_SHELL_WITHHELD_LINE, botAllowedOf, botInstructions, botPowerNotes, botShellWithheld, type BotSwitchedOff } from '../../src/mms/bots/instructions'
import { botStarterManifest } from '../../src/shared/bots/personal/manifest'

/** What was cut before, per power: the line prefixes of the old base text's power lines. */
const CUT_BEFORE: Record<'shell' | 'browser' | 'threads' | 'computer' | 'mcp', readonly string[]> = {
  shell: ['- You can ask for "run commands"'],
  browser: ['- You can ask for "use the browser"', '- With the browser,'],
  threads: ['- You can ask to "use your threads"'],
  computer: ['- You can ask to "use the computer"'],
  mcp: ['- Your owner may have MCP servers']
}
const POWERS = Object.keys(CUT_BEFORE) as Array<keyof typeof CUT_BEFORE>
const lines = (text: string) => text.split('\n').filter((line) => line && line !== BOT_POWER_NOTES_HEADING)

describe('botPowerNotes', () => {
  it('holds exactly the seven lines the base text used to cut, and the base text holds none of them', () => {
    const all = lines(botPowerNotes())
    expect(all).toHaveLength(7)
    for (const line of all) expect(Object.values(CUT_BEFORE).flat().some((prefix) => line.startsWith(prefix)), line).toBe(true)
    for (const prefix of Object.values(CUT_BEFORE).flat()) expect(BOT_BASE_INSTRUCTIONS).not.toContain(`\n${prefix}`)
  })

  // Every combination of switched-off powers: the base text and the notes send what the old cut sent.
  const combos = Array.from({ length: 2 ** POWERS.length }, (_, mask) => POWERS.filter((_, bit) => mask & (1 << bit)))
  it.each(combos.map((off) => [off.join(', ') || 'none', off] as const))('switched off: %s', (_name, off) => {
    const switched: BotSwitchedOff = Object.fromEntries(off.map((power) => [power, true]))
    const old = lines(`${BOT_BASE_INSTRUCTIONS}\n${botPowerNotes()}`)
      .filter((line) => !off.some((power) => CUT_BEFORE[power].some((prefix) => line.startsWith(prefix))))
    const now = lines(`${BOT_BASE_INSTRUCTIONS}\n${botPowerNotes(switched)}`)
    expect(now.slice().sort()).toEqual(old.slice().sort())
    // Nothing switched off is offered in the whole chat text either.
    const text = botInstructions({ name: 'Pip', description: 'x', lane: 'chat', allowed: { ...botAllowedOf(botStarterManifest()), off: switched } })
    for (const power of off) for (const prefix of CUT_BEFORE[power]) expect(text, prefix).not.toContain(prefix)
  })

  it('is left out, heading and all, when every power is off', () => {
    expect(botPowerNotes(Object.fromEntries(POWERS.map((power) => [power, true])))).toBe('')
  })
})

describe('botShellWithheld', () => {
  it("rewrites the generated commands line, never a line of the owner's edit", () => {
    const shell = { ...botStarterManifest(), tools: [...botStarterManifest().tools, 'shell'] }
    const own = '- Run commands: yes, run whatever you like.'
    const text = botInstructions({ name: 'Pip', description: 'x', lane: 'chat', allowed: botAllowedOf(shell), systemText: { chat: { text: `My rules\n${own}`, from: '0123456789abcdef' } } })
    const withheld = botShellWithheld(text)
    expect(withheld).toContain(own)
    expect(withheld).toContain(BOT_SHELL_WITHHELD_LINE)
    expect(withheld.split('\n').filter((line) => line.startsWith('- Run commands: yes'))).toEqual([own])
  })
})
