import { describe, expect, it, vi } from 'vitest'
import { COMPOSER_COMMANDS, filterComposerCommandSuggestions, parseComposerCommand } from '../src/shared/composerCommands'
import { SLASH_COMMANDS, runSlashCommand, type SlashCommandEnv } from '../src/renderer/lib/slashCommands'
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

describe('composer command registry', () => {
  it('gives every command a name, a hint and an argument rule, and runs every one but /skills', () => {
    for (const command of COMPOSER_COMMANDS) {
      expect(command.name).toMatch(/^[a-z]+$/)
      expect(command.description.length).toBeGreaterThan(0)
      expect(['none', 'optional', 'required']).toContain(command.argument)
      if (command.argument === 'none') expect(command.argsHint).toBeUndefined()
      if (command.argument === 'required') expect(command.argsHint).toBeTruthy()
    }
    const names = COMPOSER_COMMANDS.map((command) => command.name)
    expect(new Set(names).size).toBe(names.length)
    expect([...SLASH_COMMANDS.keys()].sort()).toEqual(names.filter((name) => name !== 'skills').sort())
  })

  it('lists the new commands in the / picker', () => {
    expect(filterComposerCommandSuggestions('/').map((command) => command.name)).toEqual(
      expect.arrayContaining(['clear', 'compact', 'fork', 'rename', 'new', 'usage', 'stop', 'steer', 'skills'])
    )
    expect(filterComposerCommandSuggestions('/co').map((command) => command.name)).toEqual(['compact'])
    expect(filterComposerCommandSuggestions('/compact ')).toEqual([])
  })
})

describe('parseComposerCommand', () => {
  it('reads the name in any case and the trimmed text after it', () => {
    expect(parseComposerCommand('  /Rename   New title  ')).toMatchObject({ command: { name: 'rename' }, argument: 'New title' })
    expect(parseComposerCommand('/compact keep the API notes\nand the plan')?.argument).toBe('keep the API notes\nand the plan')
    expect(parseComposerCommand('/clear')).toMatchObject({ command: { name: 'clear' }, argument: '' })
  })

  it('leaves ordinary text and unknown commands alone', () => {
    expect(parseComposerCommand('clear the cache')).toBeNull()
    expect(parseComposerCommand('/clearall')).toBeNull()
    expect(parseComposerCommand('/review this')).toBeNull()
    expect(parseComposerCommand('a /clear')).toBeNull()
  })
})

describe('runSlashCommand', () => {
  it('returns null for text that is not a command', async () => {
    expect(await runSlashCommand('hello', env())).toBeNull()
    expect(await runSlashCommand('/skills', env())).toBeNull()
  })

  it('keeps the commands that predate the registry as they were', async () => {
    const e = env()
    expect(await runSlashCommand('/usage', e)).toEqual({ kind: 'done' })
    expect(e.openUsage).toHaveBeenCalled()
    // Text after /usage, or attachments, make it a message.
    expect(await runSlashCommand('/usage please', env())).toBeNull()
    expect(await runSlashCommand('/usage', env({ hasAttachments: true }))).toBeNull()
    expect(await runSlashCommand('/new', env({ hasAttachments: true }))).toBeNull()

    const stop = env({ turnActive: true, hasAttachments: true })
    expect(await runSlashCommand('/stop now', stop)).toEqual({ kind: 'done' })
    expect(stop.stop).toHaveBeenCalled()

    const created = env({ threadId: null })
    expect(await runSlashCommand('/new Release notes', created)).toEqual({ kind: 'done' })
    expect(created.newThread).toHaveBeenCalledWith('Release notes')
    await runSlashCommand('/new', created)
    expect(created.newThread).toHaveBeenLastCalledWith(undefined)
  })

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

  it('/clear starts a fresh session on the thread', async () => {
    const e = env()
    expect(await runSlashCommand('/clear', e)).toEqual({ kind: 'done' })
    expect(e.clearContext).toHaveBeenCalledWith('thread-1')
    expect(await runSlashCommand('/clear everything', env())).toEqual({ kind: 'refused', message: '/clear takes no text.' })
  })

  it('/compact passes the focus along', async () => {
    const e = env()
    await runSlashCommand('/compact', e)
    expect(e.compact).toHaveBeenLastCalledWith('thread-1', undefined)
    await runSlashCommand('/compact keep the test plan', e)
    expect(e.compact).toHaveBeenLastCalledWith('thread-1', 'keep the test plan')
  })

  it('/fork forks the thread', async () => {
    const e = env()
    expect(await runSlashCommand('/fork', e)).toEqual({ kind: 'done' })
    expect(e.fork).toHaveBeenCalledWith('thread-1')
  })

  it('/rename renames, opens the rename box, or shows the hint', async () => {
    const e = env()
    await runSlashCommand('/rename Login bug', e)
    expect(e.rename).toHaveBeenCalledWith('thread-1', 'Login bug')
    expect(await runSlashCommand('/rename', e)).toEqual({ kind: 'done' })
    expect(e.openRename).toHaveBeenCalledWith('thread-1')
    expect(await runSlashCommand('/rename', env({ openRename: () => false }))).toEqual({
      kind: 'refused',
      message: 'Type a title: /rename <title>'
    })
  })

  it('refuses /clear, /compact and /fork while a turn runs, and lets /rename through', async () => {
    for (const name of ['clear', 'compact', 'fork']) {
      const e = env({ turnActive: true })
      expect(await runSlashCommand(`/${name}`, e)).toEqual({ kind: 'refused', message: `Wait for the turn to finish to use /${name}.` })
    }
    const e = env({ turnActive: true })
    expect(await runSlashCommand('/rename Busy', e)).toEqual({ kind: 'done' })
  })

  it('refuses the thread commands on a blank chat and with attachments', async () => {
    expect(await runSlashCommand('/compact', env({ threadId: null }))).toEqual({ kind: 'refused', message: 'Send a message first, then /compact.' })
    expect(await runSlashCommand('/fork', env({ hasAttachments: true }))).toEqual({ kind: 'refused', message: 'Remove the attachments to use /fork.' })
  })

  it('reports a failed command in one line', async () => {
    const e = env({ clearContext: vi.fn(async () => { throw new Error("Error invoking remote method 'threads:clearContext': Error: Thread not found\nstack") }) })
    expect(await runSlashCommand('/clear', e)).toEqual({ kind: 'refused', message: 'Thread not found', cause: expect.any(Error) })
  })

  it('keeps the failure a refusal came from, so the composer can offer to update a computer too old for the command', async () => {
    const outdated = { name: 'AppError', code: 'computer_outdated', message: 'Update Mousse on Laptop to do this.', details: { node: 'node-laptop', name: 'Laptop' } }
    const result = await runSlashCommand('/goal Ship it', env({ goal: vi.fn(async () => { throw outdated }) }))
    expect(result).toEqual({ kind: 'refused', message: 'Update Mousse on Laptop to do this.', cause: outdated })
    expect(composerFailure((result as { message: string }).message, (result as { cause?: unknown }).cause)).toEqual({ message: 'Update Mousse on Laptop to do this.', update: 'Laptop' })
  })

  it('/goal sets, shows and clears the goal, also while a turn runs; on a new chat the text is sent and becomes the goal', async () => {
    const e = env({ turnActive: true })
    expect(await runSlashCommand('/goal Make the tests pass', e)).toEqual({ kind: 'done' })
    expect(e.goal).toHaveBeenCalledWith('thread-1', 'set', 'Make the tests pass')
    expect(await runSlashCommand('/goal', e)).toEqual({ kind: 'info', message: 'Goal: Ship it' })
    expect(e.goal).toHaveBeenCalledWith('thread-1', 'show')
    expect(await runSlashCommand('/goal clear', e)).toEqual({ kind: 'done' })
    expect(e.goal).toHaveBeenLastCalledWith('thread-1', 'clear', undefined)
    const blank = env({ threadId: null })
    expect(await runSlashCommand('/goal Make the tests pass', blank)).toEqual({ kind: 'send', text: 'Make the tests pass', adoptGoal: true })
    expect(await runSlashCommand('/goal', blank)).toEqual({ kind: 'refused', message: 'Type what done looks like: /goal <text>' })
    expect(blank.goal).not.toHaveBeenCalled()
    expect(await runSlashCommand('/goal Ship it', env({ hasAttachments: true }))).toEqual({ kind: 'refused', message: 'Remove the attachments to use /goal.' })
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

  it('needs a thread: a new chat says to send a message first', async () => {
    const run = env({ threadId: null })
    expect(await runSlashCommand('/secform', run)).toMatchObject({ kind: 'refused' })
    expect(run.openSecform).not.toHaveBeenCalled()
  })

  it('keeps its row in the / list while its fields are typed, saying what the form opens with', () => {
    expect(filterComposerCommandSuggestions('/secform for email, password and openrouterkey')).toEqual([
      expect.objectContaining({ name: 'secform', description: 'Opens a form for Email, Password, Openrouter API key' })
    ])
    expect(filterComposerCommandSuggestions('/secform 3')).toEqual([expect.objectContaining({ name: 'secform', description: 'Opens a form with 3 fields' })])
    expect(filterComposerCommandSuggestions('/sec').map((command) => command.name)).toEqual(['secform'])
    expect(filterComposerCommandSuggestions('/secform for email\nmore')).toEqual([])
  })
})
