import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { NetService } from '../../../src/mms/net/NetService'
import { NET_LOCAL_METHODS } from '../../../src/shared/net/local'
import { NET_ERRORS } from '../../../src/shared/net/errors'
import { systemClock } from '../../../src/mms/net/clock'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function directory(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'net-default-off-')))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

it('rejects every non-opt-in Net method without composing runtime or creating any net files', async () => {
  const path = directory()
  const composeRuntime = vi.fn()
  const setTimeout = vi.fn(systemClock.setTimeout)
  const net = new NetService({
    profileDir: path,
    composeRuntime,
    clock: { ...systemClock, setTimeout }
  })
  const runtime = vi.spyOn(net, 'runtime')
  cleanup.push(() => net.shutdown())
  await net.start()
  expect(net.request('net.status', {})).toMatchObject({ enabled: false, routes: [], peers: [] })
  expect(net.request('net.transport.list', {})).toMatchObject({ transports: [], records: {} })
  expect(existsSync(join(path, 'net'))).toBe(false)
  expect(runtime).not.toHaveBeenCalled()
  expect(composeRuntime).not.toHaveBeenCalled()
  for (const method of NET_LOCAL_METHODS) {
    // The editor ssh methods, the add-on list and add-on undo only read or undo, so they answer while networking is off.
    // Making or pasting a connect link opts in, like net init and bridge join; checking one reads the link alone.
    if (
      [
        'net.status',
        'net.init',
        'bridge.join',
        'net.link.make',
        'net.link.check',
        'net.link.paste',
        'net.transport.list',
        'net.transport.action.undo',
        'net.editor.ssh.status',
        'net.editor.ssh.disable',
        'net.editor.ssh.ack',
        // The computer reset: the computer's own key, which exists with networking off too (no net files).
        'net.computer.reset'
      ].includes(method)
    )
      continue
    await expect(Promise.resolve().then(() => net.request(method, {}))).rejects.toMatchObject({
      code: 'disabled',
      message: NET_ERRORS.disabled.message
    })
    expect(existsSync(join(path, 'net'))).toBe(false)
  }
  expect(runtime).not.toHaveBeenCalled()
  expect(composeRuntime).not.toHaveBeenCalled()
  expect(setTimeout).not.toHaveBeenCalled()
  expect(net.getActiveCount()).toBe(0)
})
