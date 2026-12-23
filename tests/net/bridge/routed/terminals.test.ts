/**
 * Terminals over Bridge, on the computer that runs the thread: where a shell starts, numbered input, how many,
 * what ends a device's terminals, the audit and the output stream. The terminal switch and the
 * owner's switch are checked where they live, over a real session (`terminalsBridge.test.ts`).
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThreadWorkspaceManager } from '../../../../src/mms/workspace/ThreadWorkspaceManager'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import {
  TERMINAL_INPUT_BURST_BYTES,
  TERMINAL_INPUT_BURST_CALLS
} from '../../../../src/mms/bridge/routed/terminals'
import type { PtyUse } from '../../../../src/mms/terminals/PtyManager'
import { PROJECT_SHELL_AGENT_ID } from '../../../../src/shared/types'
import { cleanup, resources } from '../hub/fixture'
import { fakeShells } from './terminalFixture'
import { repo, routedOwner } from './routedFixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

type Owner = Awaited<ReturnType<typeof routedOwner>>

/** A thread with a folder of its own on the owner. */
function folderThread(o: Owner) {
  const path = repo()
  const project = o.f.mms.projects.openProject(path)
  const t = o.thread('Terminal thread', project.id, path)
  return { t, project, path }
}

const agentId = `${PROJECT_SHELL_AGENT_ID}:tab-1`
const create = (o: Owner, threadId: string, extra: Record<string, unknown> = {}) =>
  o.call('pty.create', { threadId, agentId, ...extra })

/** The folder the owner's own window would start a terminal for the thread in. */
function threadFolder(o: Owner, threadId: string, projectPath: string): string {
  const manager = new ThreadWorkspaceManager(o.f.mms.threads.getThreadDir(threadId))
  const stored = manager.load()
  return manager.workingFolder(projectPath, stored ?? undefined)
}

async function opened(o: Owner) {
  const spawned = fakeShells(o.f.mms.ptyManager, resources)
  o.policy.set(o.f.callerNode, { terminal: true })
  const { t, path } = folderThread(o)
  const reply = await create(o, t.id)
  if (!reply.ok) throw new Error(`pty.create refused: ${reply.error.code}: ${reply.error.message}`)
  return { spawned, t, path, ptyId: (reply.result as { ptyId: string }).ptyId }
}

/** Closes a terminal, and waits for it to give its thread's lease back. */
const close = (o: Owner, threadId: string, ptyId: string) => o.call('pty.kill', { threadId, ptyId })

/** A numbered input call; `seq` is the caller's own. */
const type = (o: Owner, threadId: string, ptyId: string, seq: number, data: string) =>
  o.call('pty.write', { threadId, ptyId, seq, data })

describe('where a routed terminal starts', () => {
  it('takes a folder inside the thread’s own, and never starts in one outside it', async () => {
    const o = await routedOwner()
    const spawned = fakeShells(o.f.mms.ptyManager, resources)
    o.policy.set(o.f.callerNode, { terminal: true })
    const { t, path } = folderThread(o)
    mkdirSync(join(path, 'sub'))
    const home = threadFolder(o, t.id, path)
    // Outside: refused, or started in the thread's own folder instead. A drive or share path is outside only on Windows;
    // elsewhere `C:\Windows` is a name inside the folder, so there it is a root path.
    const outside = process.platform === 'win32' ? ['C:\\Windows', '\\\\host\\share'] : ['/', '/etc']
    for (const cwd of ['..', '../..', ...outside]) {
      let reply: Awaited<ReturnType<typeof create>> | undefined
      try {
        reply = await create(o, t.id, { cwd })
      } catch {
        continue
      }
      if (!reply.ok) continue
      expect(resolve(spawned.at(-1)!.options.cwd), cwd).toBe(resolve(home))
      await close(o, t.id, (reply.result as { ptyId: string }).ptyId)
    }
    const inside = await create(o, t.id, { cwd: join(home, 'sub') })
    expect(inside.ok).toBe(true)
    expect(resolve(spawned.at(-1)!.options.cwd)).toBe(resolve(home, 'sub'))
    await close(o, t.id, (inside.result as { ptyId: string }).ptyId)
    // A folder inside that is not there is refused: a shell started in it would end at once.
    const count = spawned.length
    expect(await create(o, t.id, { cwd: join(home, 'gone') })).toMatchObject({ ok: false, error: { code: 'folder_missing' } })
    expect(spawned).toHaveLength(count)
  }, 180_000)
})

describe('a terminal another device follows', () => {
  it('may still be opened once it ended while its output is kept, and only through its own thread', async () => {
    const o = await routedOwner()
    const { spawned, t, ptyId } = await opened(o)
    const other = o.thread('Another thread')
    const may = (threadId: string, id = ptyId) =>
      o.routes.admitTerminalView(o.f.callerNode, { kind: 'terminal', threadId, ptyId: id })
    await may(t.id)
    spawned[0]!.pty.say('bye')
    spawned[0]!.pty.exit(0)
    await may(t.id)
    await expect(may(other.id)).rejects.toMatchObject({ code: 'stream_unknown' })
    await expect(may(t.id, 'pty-never')).rejects.toMatchObject({ code: 'stream_unknown' })
  })
})

describe('input and resizes', () => {
  it('reach every terminal of the thread, one a window of the owner opened included, and none of another thread', async () => {
    const o = await routedOwner()
    const { spawned, t, ptyId } = await opened(o)
    expect(await type(o, t.id, ptyId, 1, 'ls\r')).toMatchObject({ ok: true })
    expect(
      await o.call('pty.resize', { threadId: t.id, ptyId, seq: 2, cols: 100, rows: 40 })
    ).toMatchObject({ ok: true })
    expect(spawned[0].pty.written).toEqual(['ls\r'])
    expect(spawned[0].pty.resizes).toEqual([[100, 40]])

    // A terminal the owner's own window opened in a thread the device works on: listed, read, typed into and stopped,
    // as from a window here.
    const second = folderThread(o)
    const own = await dispatchMethod(
      {
        mms: o.f.mms,
        globalSequence: () => 0,
        connection: {
          id: 'window-1',
          clientType: 'gui',
          capabilities: new Set(),
          binding: { profileId: o.f.mms.getProfileId(), epoch: 1 },
          lifetime: new AbortController().signal
        }
      },
      'pty.create',
      { threadId: second.t.id, agentId: `${PROJECT_SHELL_AGENT_ID}:own` }
    )
    const ownId = (own as { ptyId: string }).ptyId
    for (const [method, params] of [
      ['pty.isAlive', {}],
      ['pty.lookup', {}],
      ['pty.outputSince', { afterSequence: 0 }]
    ] as const)
      expect(await o.call(method, { threadId: second.t.id, ptyId: ownId, ...params }), method).toMatchObject({ ok: true })
    // It is told what each terminal is: its shell here, and the folder.
    spawned.at(-1)!.pty.say('\u001b]0;website\u0007$ ')
    expect((await o.ok('pty.list', { threadId: second.t.id })).ptys)
      .toMatchObject([{ ptyId: ownId, program: expect.any(String), title: 'website', cwd: spawned.at(-1)!.options.cwd }])
    // The device numbers its own input into it, from 1.
    expect(await type(o, second.t.id, ownId, 1, 'pwd\r')).toMatchObject({ ok: true })
    expect(spawned.at(-1)!.pty.written).toEqual(['pwd\r'])
    expect(await o.call('pty.kill', { threadId: second.t.id, ptyId: ownId })).toMatchObject({ ok: true })
    expect(spawned.at(-1)!.pty.killed).toBe(true)
    // A terminal id of another thread is not this thread's.
    const other = o.thread('Another')
    expect(await type(o, other.id, ptyId, 3, 'x')).toMatchObject({
      ok: false,
      error: { code: 'pty_not_found' }
    })
  }, 180_000)

  it('give a terminal the size of the screen in use, and that of the one before once a device leaves it', async () => {
    const o = await routedOwner()
    const { spawned, t, ptyId } = await opened(o)
    const { ptyManager } = o.f.mms
    const sizes = () => spawned[0].pty.resizes.splice(0)
    const { callerNode } = o.f
    const used: unknown[] = []
    // Told also when only the size changes: the screen not in use draws what comes at that size.
    ptyManager.on('used', ({ size }: PtyUse) => {
      const [here, there] = [ptyManager.usedOn(ptyId), ptyManager.usedOn(ptyId, callerNode)]
      expect([here.size, there.size]).toEqual([size, size])
      used.push([here.here, there.here, size.cols, size.rows])
    })
    let seq = 0
    const phone = (cols: number, rows: number, use = false) => o.call('pty.resize', { threadId: t.id, ptyId, seq: ++seq, cols, rows, use })
    // No other screen has shown it: a size is enough, and it stays as it is without one.
    await phone(45, 40)
    ptyManager.left(ptyId, callerNode)
    expect(sizes()).toEqual([[45, 40]])
    expect(used.splice(0)).toEqual([[false, true, 45, 40], [undefined, undefined, 45, 40]])
    ptyManager.resize(ptyId, 120, 30)
    // Laid out there, also anew, it is still used here.
    await phone(45, 40)
    await phone(45, 41)
    ptyManager.resize(ptyId, 110, 30)
    expect(sizes()).toEqual([[120, 30], [110, 30]])
    await phone(45, 40, true)
    await phone(45, 20)
    ptyManager.resize(ptyId, 100, 30)
    expect(sizes()).toEqual([[45, 40], [45, 20]])
    ptyManager.left(ptyId, callerNode)
    expect(sizes()).toEqual([[100, 30]])
    expect(used.splice(0)).toEqual([[true, false, 120, 30], [true, false, 110, 30], [false, true, 45, 40], [false, true, 45, 20], [true, false, 100, 30]])
    // Used here again while the device still shows it: its leaving changes nothing then.
    await phone(45, 40, true)
    ptyManager.resize(ptyId, 100, 30, undefined, true)
    ptyManager.left(ptyId, callerNode)
    expect(sizes()).toEqual([[45, 40], [100, 30]])
    // Two screens of one size: which is used is told all the same.
    used.length = 0
    await phone(100, 30, true)
    expect(sizes()).toEqual([])
    expect(used).toEqual([[false, true, 100, 30]])
    expect(await o.call('pty.outputSince', { threadId: t.id, ptyId, afterSequence: 0 })).toMatchObject({ result: { here: true, size: { cols: 100, rows: 30 } } })
  }, 180_000)

  it('applies each number once: a resend is answered and not typed again, and an older one is a resend', async () => {
    const o = await routedOwner()
    const { spawned, t, ptyId } = await opened(o)
    const written = () => spawned[0].pty.written
    expect(await type(o, t.id, ptyId, 10, 'a')).toMatchObject({ ok: true, result: { ok: true } })
    expect(await type(o, t.id, ptyId, 11, 'b')).toMatchObject({ ok: true })
    // The reply to 11 was lost, so it is sent again, and later still the caller sends 12.
    expect(await type(o, t.id, ptyId, 11, 'b')).toMatchObject({
      ok: true,
      result: { ok: true, duplicate: true }
    })
    expect(await type(o, t.id, ptyId, 10, 'a')).toMatchObject({ result: { duplicate: true } })
    expect(await type(o, t.id, ptyId, 12, 'c')).toMatchObject({ ok: true })
    expect(written()).toEqual(['a', 'b', 'c'])
    // A resize shares the numbers: it is not applied twice either.
    await o.call('pty.resize', { threadId: t.id, ptyId, seq: 13, cols: 90, rows: 30 })
    await o.call('pty.resize', { threadId: t.id, ptyId, seq: 13, cols: 90, rows: 30 })
    expect(spawned[0].pty.resizes).toEqual([[90, 30]])
  }, 180_000)
})
