import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { GROUP_CHAT_METHODS, GROUP_EDIT_METHODS } from '../../../src/shared/groups'

class Child extends EventEmitter {
  stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      const req = JSON.parse(bytes.subarray(5).toString())
      done()
      queueMicrotask(() =>
        this.stdout.emit(
          'data',
          Buffer.from(jsonFrame({ re: req.id, result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS] } }))
        )
      )
    }
  })
  stdout = new PassThrough()
  kill = vi.fn(() => this.emit('close'))
}

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
async function offered(address?: string, servers?: string[], plusIssuers?: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'reach-'))
  homes.push(home)
  mkdirSync(join(home, 'groups'))
  writeFileSync(join(home, 'groups', 'profile.json'), JSON.stringify({ version: 1, address, servers: servers?.map((address) => ({ address })), plusIssuers }))
  const groups = new GroupService('p', home, vi.fn(), () => new Child())
  try {
    return await groups.capabilities()
  } finally {
    await groups.close()
  }
}

describe('invitations need an address others can reach', () => {
  it.each(['127.0.0.1:8463', '[::1]:8443', '[0:0:0:0:0:0:0:1]:8443', '169.254.10.2:8443', '[fe80::1]:8443', '[FE80:0:0:0:0:0:0:1]:8443'])(
    'are not offered for a server at %s',
    async (address) => {
      const caps = await offered(address)
      expect(caps).not.toContain('groups.invite')
      expect(caps).toContain('groups.pending.list')
    }
  )

  it('keeps invitations available if another server is reachable', async () => {
    expect(await offered('127.0.0.1:8463', ['192.168.1.12:8443'])).toContain('groups.invite')
    expect(await offered('127.0.0.1:8463', [], ['issuer'])).toContain('groups.invite')
    expect(await offered(undefined, ['127.0.0.1:8463', '[::1]:8443'])).not.toContain('groups.invite')
  })

  it('are offered for a server others can reach', async () => {
    expect(await offered('192.168.1.12:8443')).toContain('groups.invite')
    expect(await offered('spaces.example.com:443')).toContain('groups.invite')
  })
})
