import { describe, expect, it, vi } from 'vitest'
import { runsWithoutAi, runSlashCommand, type SlashCommandEnv } from '../src/renderer/lib/slashCommands'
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
    sideChat: vi.fn(async () => {}),
    sideChatsShown: true,
    rename: vi.fn(async () => {}),
    openRename: vi.fn(() => true),
    archive: vi.fn(async () => true),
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

  it.each(['/archive', '/settle'])('%s archives the thread, during a turn too, and never one it was given text about', async (name) => {
    const e = env({ turnActive: true })
    expect(await runSlashCommand(name, e)).toEqual({ kind: 'done' })
    expect(e.archive).toHaveBeenCalledWith('thread-1')
    const other = env()
    expect(await runSlashCommand(`${name} the old logs`, other)).toMatchObject({ kind: 'refused' })
    expect(other.archive).not.toHaveBeenCalled()
  })

  it('keeps the failure a refusal came from, so the composer can offer to update a computer too old for the command', async () => {
    const outdated = { name: 'AppError', code: 'computer_outdated', message: 'Update Mousse on Laptop to do this.', details: { node: 'node-laptop', name: 'Laptop' } }
    const result = await runSlashCommand('/goal Ship it', env({ goal: vi.fn(async () => { throw outdated }) }))
    expect(result).toEqual({ kind: 'refused', message: 'Update Mousse on Laptop to do this.', cause: outdated })
    expect(composerFailure((result as { message: string }).message, (result as { cause?: unknown }).cause)).toEqual({ message: 'Update Mousse on Laptop to do this.', update: 'Laptop' })
  })
})

it('with no AI, takes the commands that need none, and nothing that would go out as a message', () => {
  expect(['/new', '/new Trip plan', '/usage', '/rename Trip', '/fork', '/stop', '/archive', '/settle'].filter((text) => !runsWithoutAi(text))).toEqual([])
  expect(['Hello', '/usage of the car', '/goal Ship it', '/steer left', '/compact', '/sidechat why', '/unknown', '/skills'].filter(runsWithoutAi)).toEqual([])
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

describe('/sidechat', () => {
  const noRun = () => { throw Object.assign(new Error('no run'), { code: 'no_forkable_run' }) }
  it.each([
    { case: 'a question', text: '/sidechat what does X mean?', over: {}, outcome: { kind: 'done' }, asked: 'what does X mean?' },
    { case: 'no question', text: '/sidechat', over: {}, outcome: { kind: 'done' }, asked: undefined },
    { case: 'a running turn', text: '/sidechat why?', over: { turnActive: true }, outcome: { kind: 'done' }, asked: 'why?' },
    { case: 'a blank new chat', text: '/sidechat why?', over: { threadId: null }, outcome: { kind: 'refused', message: 'Send a message first, then /sidechat.' } },
    { case: 'a composer in the side panel', text: '/sidechat why?', over: { sideChatsShown: false }, outcome: { kind: 'refused', message: 'Open this thread in the main view to start a side chat.' } },
    { case: 'nothing finished to fork', text: '/sidechat why?', over: { sideChat: vi.fn(noRun) }, outcome: { kind: 'refused', message: 'Nothing to fork yet: send this thread a message first.' } },
    { case: 'the first turn still running', text: '/sidechat why?', over: { turnActive: true, sideChat: vi.fn(noRun) }, outcome: { kind: 'refused', message: 'Nothing to fork yet: wait for the first reply to finish.' } }
  ])('with $case', async ({ text, over, outcome, asked }) => {
    const e = env(over as Partial<SlashCommandEnv>)
    expect(await runSlashCommand(text, e)).toEqual(outcome)
    if (outcome.kind === 'done') expect(e.sideChat).toHaveBeenCalledExactlyOnceWith('thread-1', asked)
  })
})
