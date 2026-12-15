/**
 * Copy link and a link click at the service, with networking off (`docs/plans/computer-ids.md`, slice 6): the link
 * names this computer by its id, and the same text opens the thread here, from a window and from the command line.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import type { ProtocolClientType } from '../../src/mms/protocol/types'
import { parseThreadLink } from '../../src/shared/threadLink'

describe('a link copied with networking off', () => {
  let home: string
  let mms: MousseMainService

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-thread-refs-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
  })

  afterEach(async () => {
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  const as = (clientType: ProtocolClientType) => (method: string, params: Record<string, unknown>) =>
    dispatchMethod({ mms, globalSequence: () => 0, connection: { id: `c-${clientType}`, clientType } } as unknown as HandlerContext, method, params)

  it('pastes and opens on this computer, from a window and the command line', async () => {
    const window = as('gui')
    const thread = mms.threads.createThread('Copied', undefined, undefined, { started: true })
    const self = mms.computer.id()!
    expect(self).toMatch(/^cmp_/)
    const { link } = (await window('refs.threadLink', { thread: thread.id })) as { link: string }
    expect(link).toBe(`mousse://thread/${self}:${thread.id}`)

    // Pasted into a message and clicked: the window asks where it opens, then opens the thread here.
    const ref = parseThreadLink(link)!
    expect(await window('refs.openThread', { ref })).toEqual({ threadId: thread.id })
    // The command line reads it by the same reference, as any call that names a thread does.
    expect(await as('cli')('threads.get', { threadId: ref })).toMatchObject({ thread: { id: thread.id, name: 'Copied' } })
  }, 60_000)

  it('says a thread here was deleted, and that a computer it never paired with is not one it is connected to', async () => {
    const window = as('gui')
    const self = mms.computer.id()!
    expect(await window('refs.openThread', { ref: `${self}:never-here` })).toEqual({
      failed: { reason: 'deleted_here', sentence: 'This thread was deleted.' }
    })
    const other = `cmp_${'a'.repeat(26)}:thread-1`
    const notConnected = "This is on a computer this device isn't connected to."
    expect(await window('refs.openThread', { ref: other })).toEqual({ failed: { reason: 'unknown_computer', sentence: notConnected } })
    await expect(as('cli')('threads.get', { threadId: other })).rejects.toMatchObject({ code: 'unknown_computer', message: notConnected })
  }, 60_000)
})
