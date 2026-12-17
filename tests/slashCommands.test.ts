import { describe, expect, it, vi } from 'vitest'
import { runSlashCommand, type SlashCommandEnv } from '../src/renderer/lib/slashCommands'
import { composerFailure } from '../src/renderer/components/ComputerNotice'

function env(overrides: Partial<SlashCommandEnv> = {}): SlashCommandEnv {
  return {
    threadId: 'thread-1',
    turnActive: false,
    hasAttachments: false,
    openUsage: vi.fn(),
    stop: vi.fn(async () => {}),
    steer: vi.fn(async () => true),
    newThread: vi.fn(async () => {}),
    clearContext: vi.fn(async () => {}),
    compact: vi.fn(async () => {}),
    fork: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    openRename: vi.fn(() => true),
    goal: vi.fn(async () => ({ text: 'Goal: Ship it' })),
    openSecform: vi.fn(),
    ...overrides
  }
}

describe('runSlashCommand', () => {
  it('/steer steers, keeps an empty one, sends when no turn takes it, and reports refusals or unconfirmed outcomes', async () => {
    const e = env({ turnActive: true })
    expect(await runSlashCommand('/steer use the other file', e)).toEqual({ kind: 'done' })
    expect(e.steer).toHaveBeenCalledWith('use the other file')
    expect(await runSlashCommand('/steer', e)).toEqual({ kind: 'keep' })
    expect(await runSlashCommand('/steer later', env({ steer: vi.fn(async () => false) }))).toEqual({ kind: 'send', text: 'later' })
    expect(await runSlashCommand('/steer nope', env({ steer: vi.fn(async () => ({ refused: true as const, code: 'computer_offline', message: 'Mac mini is offline.' })) }))).toEqual({
      kind: 'refused',
      message: 'Mac mini is offline.'
    })
    expect(await runSlashCommand('/steer maybe', env({ steer: vi.fn(async () => 'uncertain' as const) }))).toMatchObject({ kind: 'refused' })
  })

  it('refuses /clear, /compact and /fork while a turn runs, and lets /rename through', async () => {
    for (const name of ['clear', 'compact', 'fork']) {
      const e = env({ turnActive: true })
      expect(await runSlashCommand(`/${name}`, e)).toEqual({ kind: 'refused', message: `Wait for the turn to finish to use /${name}.` })
    }
    const e = env({ turnActive: true })
    expect(await runSlashCommand('/rename Busy', e)).toEqual({ kind: 'done' })
  })

  it('keeps the failure a refusal came from, so the composer can offer to update a computer too old for the command', async () => {
    const outdated = { name: 'AppError', code: 'computer_outdated', message: 'Update Mousse on Laptop to do this.', details: { node: 'node-laptop', name: 'Laptop' } }
    const result = await runSlashCommand('/goal Ship it', env({ goal: vi.fn(async () => { throw outdated }) }))
    expect(result).toEqual({ kind: 'refused', message: 'Update Mousse on Laptop to do this.', cause: outdated })
    expect(composerFailure((result as { message: string }).message, (result as { cause?: unknown }).cause)).toEqual({ message: 'Update Mousse on Laptop to do this.', update: 'Laptop' })
  })
})

describe('/secform', () => {
  it('opens the form with the fields read from what was typed, during a turn too, and never sends the text', async () => {
    const run = env({ turnActive: true })
    expect(await runSlashCommand('/secform for email, password and openrouterkey', run)).toEqual({ kind: 'done' })
    expect(run.openSecform).toHaveBeenCalledWith('thread-1', { fields: [
      { label: 'Email', name: 'EMAIL', masked: false },
      { label: 'Password', name: 'PASSWORD', masked: true },
      { label: 'Openrouter API key', name: 'OPENROUTER_API_KEY', masked: true }
    ] })
    const blank = env()
    await runSlashCommand('/secform 3', blank)
    expect((blank.openSecform as ReturnType<typeof vi.fn>).mock.calls[0]![1].fields).toHaveLength(3)
  })
})
