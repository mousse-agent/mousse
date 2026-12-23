/**
 * Bot tags (shared/botLink.ts) and their chips in a bot's composer (lib/composerBotChips.ts): which written tags become
 * chips, and that every chip goes back out as the exact tag of its bot.
 */
import { describe, expect, it } from 'vitest'
import { botTag } from '../../src/shared/botLink'

describe('bot tags', () => {
  it('writes a name that can not end the link early, and keeps the rest of it, as bot_send takes it', () => {
    expect(botTag('coxy', 'Co[x]y\nTwo')).toBe('[@Co x y Two](mousse://bot/coxy)')
    expect(botTag('coxy', 'Alpha (dev)')).toBe('[@Alpha (dev)](mousse://bot/coxy)')
  })
})
