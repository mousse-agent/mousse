/**
 * Mousse's hosted file tools for a bot (`files_read`, `files_list`, `files_write`): they reach the bot's own folders and
 * the folders its owner allowed on this computer, decided on the real path of what is opened, and a refusal names the
 * folder to ask for. Real temporary folders throughout; only the owner's saved choice is kept in memory, not `bots.db`.
 *
 * Inputs, as rows below:
 * - where: the files folder, scratch, a granted read folder, a readWrite folder nested in it, a folder not granted;
 * - kind: a plain file, a junction (Windows) or folder link inside a granted folder pointing out, a file link pointing out
 *   (needs symlink rights on Windows, issue #2251), Git metadata;
 * - when: before and after the owner removes the folder (the store changes between two reads).
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { BotFileAccess, listChecked, openReadChecked, withOwnFolders, writeChecked } from '../../src/mms/bots/files/BotFileAccess'
import { botManifestDigest, compileBotThread } from '../../src/mms/bots/grants/compile'
import { openInside } from '../../src/mms/bridge/remote/botFiles'
import { readRefusal } from '../../src/mms/run/mcp/appTools'
import { RunCounters } from '../../src/mms/harness/budget'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import type { BotFileAccessScope, BotFileAccessSetting, BotFileScope } from '../../src/shared/bots/personal/fileAccess'
import type { BotManifest } from '../../src/shared/bots/personal/definition'
import { BOT_FILE_TOOLS } from '../../src/shared/bots/personal/manifest'
import type { NeutralTool } from '../../src/shared/harness/tools'
import { wallMessage } from '../../src/shared/bots/personal/walls'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'

let base: string
let profile: string
let files: string
let scratch: string
let shared: string
let drafts: string
let other: string
let outside: string
let access: BotFileAccess

/** The owner's saved choice, as `BotStore` keeps it: a revision that moves with each change. */
function memoryStore() {
  let setting: BotFileAccessSetting = { scope: { kind: 'folders', folders: [] }, revision: 0 }
  return {
    fileAccess: () => setting,
    setFileAccess<T>(_botId: string, expected: number, next: (before: BotFileAccessSetting) => BotFileAccessScope, also?: (setting: BotFileAccessSetting, changed: boolean) => T) {
      if (expected !== setting.revision) return { stale: setting }
      setting = { scope: next(setting), revision: setting.revision + 1 }
      return { setting, changed: true, ...(also ? { also: also(setting, true) } : {}) }
    }
  }
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-file-tools-')))
  profile = join(base, 'profile')
  files = join(profile, 'bots', 'files', 'b1')
  scratch = join(profile, 'bots', 'scratch', 'act-1')
  shared = join(base, 'Shared')
  drafts = join(shared, 'Drafts')
  other = join(base, 'Other')
  outside = join(base, 'Outside')
  for (const dir of [files, scratch, drafts, other, outside, join(files, '.git')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(shared, 'plan.md'), 'line one\nline two\nline three\n')
  writeFileSync(join(other, 'b.txt'), 'other')
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  writeFileSync(join(files, 'notes.md'), 'mine')
  access = new BotFileAccess({ store: memoryStore(), profileHome: profile, home: join(base, 'home') })
  access.change('b1', { add: { path: shared, access: 'read' } }, 0)
  access.change('b1', { add: { path: drafts, access: 'readWrite' } }, 1)
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

const scopeOf = (): BotFileScope => withOwnFolders([files, scratch], access.scopeOf('b1'))

async function read(path: string): Promise<string> {
  const opened = await openReadChecked(scopeOf(), path)
  if (!('handle' in opened)) return `refused ${'ok' in opened ? `${opened.reason} ${opened.folder}` : opened.unusable}`
  try {
    return (await opened.handle.readFile()).toString('utf8')
  } finally {
    await opened.handle.close()
  }
}

async function write(path: string, text: string): Promise<string> {
  const written = await writeChecked(scopeOf(), path, Buffer.from(text))
  return 'ok' in written ? `refused ${written.reason} ${written.folder}` : 'unusable' in written ? `refused ${written.unusable}` : 'written'
}

describe('the hosted file tools decide on the real path, the deepest granted folder first', () => {
  it.each([
    // [what, run, expected]
    ['a granted read folder reads', () => read(join(shared, 'plan.md')), 'line one\nline two\nline three\n'],
    ['a granted read folder refuses a write, naming it', () => write(join(shared, 'plan.md'), 'x'), () => `refused read_only ${shared}`],
    ['a folder not granted is refused, naming it', () => read(join(other, 'b.txt')), () => `refused outside ${other}`],
    ['a readWrite folder inside a read folder writes', () => write(join(drafts, 'new.md'), 'draft'), 'written'],
    ['the files folder reads and writes', async () => `${await read(join(files, 'notes.md'))} ${await write(join(files, 'report.md'), 'r')}`, 'mine written'],
    ['scratch writes', () => write(join(scratch, 'tmp.txt'), 't'), 'written'],
    ['Git metadata is never written, even in the files folder', () => write(join(files, '.git', 'config'), 'x'), () => `refused protected ${join(files, '.git')}`],
    ['a missing file is said to be missing, not outside', () => read(join(shared, 'gone.md')), 'refused missing']
  ] as const)('%s', async (_what, run, expected) => {
    expect(await run()).toBe(typeof expected === 'function' ? expected() : expected)
  })

  it('a write lands whole, and the nested folder\'s file is really there', async () => {
    expect(await write(join(drafts, 'new.md'), 'first version, longer')).toBe('written')
    expect(await write(join(drafts, 'new.md'), 'second')).toBe('written')
    expect(readFileSync(join(drafts, 'new.md'), 'utf8')).toBe('second')
  })

  it('a folder link (a junction on Windows) inside a granted folder that points outside is refused, and its target folder named', async () => {
    symlinkSync(outside, join(shared, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await read(join(shared, 'link', 'secret.txt'))).toBe(`refused outside ${outside}`)
    expect(await write(join(drafts, '..', 'link', 'secret.txt'), 'x')).toBe(`refused outside ${outside}`)
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret')
    // Listing the granted folder shows the link by its name only; listing through it is refused.
    const listed = await listChecked(scopeOf(), shared)
    expect('entries' in listed && listed.entries).toEqual(['Drafts/', 'link', 'plan.md'])
    expect(await listChecked(scopeOf(), join(shared, 'link'))).toMatchObject({ ok: false, reason: 'outside', folder: outside })
  })

  it('a file link inside a granted folder that points outside is refused', async (ctx) => {
    try {
      symlinkSync(join(outside, 'secret.txt'), join(drafts, 'secret.txt'), 'file')
    } catch (error) {
      // Windows without the right to make symbolic links (issue #2251): the junction case above covers folders.
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return ctx.skip()
      throw error
    }
    expect(await read(join(drafts, 'secret.txt'))).toBe(`refused outside ${outside}`)
    expect(await write(join(drafts, 'secret.txt'), 'x')).toBe(`refused outside ${outside}`)
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret')
  })

  it('a folder the owner removes is refused at the next read', async () => {
    expect(await read(join(shared, 'plan.md'))).toContain('line one')
    access.change('b1', { remove: shared }, access.setting('b1').revision)
    expect(await read(join(shared, 'plan.md'))).toBe(`refused outside ${shared}`)
  })
})

describe('openInside', () => {
  it('opens a file under a drive root (F:\\ on Windows, / elsewhere), whose root already ends with the separator', async () => {
    const file = join(base, 'at-root.txt')
    writeFileSync(file, 'root')
    const real = realpathSync.native(file)
    const opened = await openInside(parse(real).root, real)
    expect(opened).toBeDefined()
    await opened!.handle.close()
    // Its own folder still works, and a path outside it is still refused.
    const inFolder = await openInside(realpathSync.native(base), real)
    expect(inFolder).toBeDefined()
    await inFolder!.handle.close()
    expect(await openInside(realpathSync.native(other), real)).toBeUndefined()
  })
})

const piNames = (tools: readonly NeutralTool[]) => ({ ok: true as const, names: tools.flatMap((tool) => [...(PI_NATIVE_TOOLS[tool] ?? [])]) })
const grant: BotManifest = { tools: [], appTools: ['web_search'], mcp: [], skills: [], workspace: null, budget: { maxTurns: 40 }, audience: 'owner' }
const compile = (botTools: Parameters<typeof compileBotThread>[0]['botTools']) => {
  const compiled = compileBotThread({ grant, digest: botManifestDigest(grant), thread: {}, scratch, filesFolder: files, profileHome: profile, nativeNames: piNames, remaining: { maxTurns: 40, deadlineMs: 600_000 }, botTools })
  if (!compiled.ok) throw new Error(compiled.error.message)
  return compiled
}

describe('the file tools on a bot\'s turn', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  it('come with memory on main turns and consults, never on a subagent', () => {
    for (const tool of BOT_FILE_TOOLS) {
      expect(compile({ escalate: true, consult: false, memory: true, frontDesk: true }).permissions.appTools).toContain(tool)
      expect(compile({ escalate: true, consult: false, memory: true }).permissions.appTools).toContain(tool)
      expect(compile({ escalate: false, consult: false, subagent: true }).permissions.appTools).not.toContain(tool)
    }
  })

  it('read a granted folder, refuse a write there and a folder not granted with the ask, and stop reading once revoked', async () => {
    fx = delegationFixture()
    const run = await fx.runningRun('thread-a')
    const { registry, turns, request } = appToolRegistry(fx.engine, fakeAppToolHost().host)
    const compiled = compile({ escalate: true, consult: false, memory: true })
    turns.register(appTurn({
      threadId: 'thread-a',
      runId: run.runId,
      bot: createBotAuthority({
        activationId: 'act-1',
        role: 'activation',
        permissions: compiled.permissions,
        sandbox: { kind: 'open' } as never,
        files: access.scopeOf('b1'),
        waiting: () => false,
        counters: new RunCounters(),
        time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
        spend: null
      })
    }))
    const call = async (tool: string, args: Record<string, unknown>) => {
      const outcome = await registry.call(tool, args, request({ threadId: 'thread-a', runId: run.runId }))
      return { isError: outcome.isError === true, text: readRefusal(outcome.text)?.message ?? outcome.text }
    }

    const plan = await call('files_read', { path: join(shared, 'plan.md'), offset: 2, limit: 1 })
    expect(plan.isError).toBeFalsy()
    expect(plan.text).toContain('line two')
    expect(plan.text).not.toContain('line one')

    const refusedWrite = await call('files_write', { path: join(shared, 'plan.md'), content: 'x', clientRequestId: 'w1' })
    expect(refusedWrite).toMatchObject({ isError: true, text: wallMessage({ kind: 'path', tool: 'files_write', path: join(shared, 'plan.md'), access: 'write', folder: shared, readOnly: true }) })
    expect(readFileSync(join(shared, 'plan.md'), 'utf8')).toContain('line one')

    const notGranted = await call('files_list', { path: other })
    expect(notGranted).toMatchObject({ isError: true, text: wallMessage({ kind: 'path', tool: 'files_list', path: other, access: 'read', folder: other }) })

    const wrote = await call('files_write', { path: join(drafts, 'out.md'), content: 'done', clientRequestId: 'w2' })
    expect(wrote.isError).toBeFalsy()
    expect(readFileSync(join(drafts, 'out.md'), 'utf8')).toBe('done')

    access.change('b1', { remove: shared }, access.setting('b1').revision)
    const revoked = await call('files_read', { path: join(shared, 'plan.md') })
    expect(revoked).toMatchObject({ isError: true, text: expect.stringContaining(`permission_ask, folder ${shared}`) })
  })

  it('refuses binary files and paths that are not full', async () => {
    fx = delegationFixture()
    const run = await fx.runningRun('thread-a')
    const { registry, turns, request } = appToolRegistry(fx.engine, fakeAppToolHost().host)
    const compiled = compile({ escalate: true, consult: false, memory: true })
    turns.register(appTurn({
      threadId: 'thread-a',
      runId: run.runId,
      bot: createBotAuthority({
        activationId: 'act-1', role: 'activation', permissions: compiled.permissions, sandbox: { kind: 'open' } as never, files: access.scopeOf('b1'),
        waiting: () => false, counters: new RunCounters(), time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null
      })
    }))
    writeFileSync(join(shared, 'picture.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]))
    const call = async (tool: string, args: Record<string, unknown>) => {
      const outcome = await registry.call(tool, args, request({ threadId: 'thread-a', runId: run.runId }))
      return { isError: outcome.isError === true, text: readRefusal(outcome.text)?.message ?? outcome.text }
    }
    expect(await call('files_read', { path: join(shared, 'picture.png') })).toMatchObject({ isError: true, text: expect.stringContaining('not a text file') })
    expect(await call('files_read', { path: 'Shared/plan.md' })).toMatchObject({ isError: true, text: expect.stringContaining('full path') })
    expect(await call('files_read', { path: '~/plan.md' })).toMatchObject({ isError: true, text: expect.stringContaining('full path') })
  })
})
