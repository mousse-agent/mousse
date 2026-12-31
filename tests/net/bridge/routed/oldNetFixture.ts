/**
 * Two real daemons linked over a session of the older networking, for the tests of that networking itself. Every other
 * test of two computers uses `linked` of `./routerFixture`. This file goes with the older networking.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import type { NodeId } from '../../../../src/shared/net'
import { allow, modesOf } from '../../../access/modes'
import { cleanups, linkOf, type ProtocolEvent } from './routerFixture'

async function profile(): Promise<MousseMainService> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-router-')))
  const mms = await MousseMainService.create({
    homeDir: home,
    repoRoot: home,
    headless: true,
  })
  cleanups.push(
    () => { try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* a database file the system still holds is left to the temp folder */ } },
    () => mms.stop()
  )
  return mms
}

export async function linkedOverOldNet() {
  const owner = await profile(),
    caller = await profile()
  await owner.net.request('net.init', { listen: true })
  await owner.net.request('net.protect', { passphrase: 'bridge-router-owner' })
  const invite = (await owner.net.request('bridge.invite', {})) as { invite: string }
  await caller.net.request('bridge.join', { invite: invite.invite })
  await caller.net.request('net.protect', { passphrase: 'bridge-router-caller' })
  const node = owner.net.runtime().identity.self()!.node as NodeId,
    callerNode = caller.net.runtime().identity.self()!.node as NodeId
  await vi.waitFor(() => expect(caller.net.session(node).state()).toBe('open'), { timeout: 15_000 })
  allow(modesOf(owner), callerNode, 'full')
  allow(modesOf(caller), node, 'full')

  // The sequence of the caller's event ring, as the protocol server numbers it.
  let sequence = 0
  caller.protocolSequence = () => sequence
  const events: ProtocolEvent[] = []
  caller.events.on('protocol:event', ((event: ProtocolEvent) => {
    sequence += 1
    events.push(event)
  }) as (data: unknown) => void)
  return linkOf({ owner, caller, node, callerNode, events })
}
