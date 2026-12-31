import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { GIT_OPERATIONS_CAPABILITY } from '../src/mms/protocol/types'
import { NET_LOCAL_CAPABILITY } from '../src/shared/net/local'

// Adding a bot to a Group changes about ten things at once. A refused change makes the window start its Groups over.
it('brings a window every Group change of a burst, in order, and still paces the other connection events', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-group-bursts-')))
  const home = join(root, 'home')
  const main = await MousseMainService.create({ homeDir: home, repoRoot: root, headless: true })
  main.domains.register<{ type: 'groups.watch' | 'git.operation' }>({
    refs: 'none', method: 'fixture.burst', scope: 'profile', requiredCapabilities: [NET_LOCAL_CAPABILITY],
    validate: (params) => params as { type: 'groups.watch' },
    handle: async ({ connection }, { type }) => {
      const sent = await Promise.allSettled(Array.from({ length: 200 }, (_, n) => connection!.emitConnectionEvent!(type, { n })))
      return { refused: sent.filter((one) => one.status === 'rejected').length }
    }
  })
  const server = new MmsProtocolServer({ mms: main, ownerToken: 'fixture-owner' })
  const endpoint = await server.start()
  const window = new LocalMmsClient({
    homeDir: home, endpoint, ownerToken: 'fixture-owner', clientType: 'gui',
    requestedCapabilities: ['profiles-v1', NET_LOCAL_CAPABILITY, GIT_OPERATIONS_CAPABILITY]
  })
  try {
    await window.connect()
    await window.request('profiles.bind', { profile: main.getInstallationHost()!.getDefaultProfileId() })
    const heard: unknown[] = []
    window.onConnectionEvent((event) => heard.push((event.data as { n: number }).n))
    await expect(window.request('fixture.burst', { type: 'groups.watch' })).resolves.toEqual({ refused: 0 })
    expect(heard).toEqual(Array.from({ length: 200 }, (_, n) => n))
    await expect(window.request('fixture.burst', { type: 'git.operation' })).resolves.toEqual({ refused: 192 })
  } finally {
    await window.close()
    await server.stop()
    await main.stop()
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
