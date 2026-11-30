/**
 * A sign-in started from another computer (Settings → Providers of that computer) runs here for that computer: its
 * link, device code and outcome go there only (`ProviderEventRelay`), never to this computer's windows or the event
 * replay they read. A sign-in started here still reaches them. Over this computer's real service and protocol server;
 * the provider operation events are the gateway's own, emitted as a sign-in would.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import type { HarnessGatewayEvent } from '../src/mms/harness/gateway'

let home: string
let mms: MousseMainService
let server: MmsProtocolServer

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-remote-signin-'))
  process.env.MOUSSE_HOME = home
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
  await mms.start()
  server = new MmsProtocolServer({ mms, ownerToken: mms.getOwnerLease()!.owner.token, version: 'test' })
  await server.start()
})

afterEach(async () => {
  await server.stop()
  await mms.stop()
  rmSync(home, { recursive: true, force: true })
  delete process.env.MOUSSE_HOME
})

it("keeps a sign-in started from another computer off this computer's windows and their replay; its own sign-ins still reach them", async () => {
  const profile = await mms.getProfileServices(mms.profileId)
  const emit = (event: HarnessGatewayEvent) => (profile.harness as unknown as { emit(event: HarnessGatewayEvent): void }).emit(event)
  const pushed = vi.spyOn((server as unknown as { ring: { push: (type: string, data: unknown) => unknown } }).ring, 'push')
  const prompt = (operationId: string, userCode: string, remote: boolean): HarnessGatewayEvent => ({
    type: 'operation',
    data: { operationId, instanceId: 'codex', kind: 'sign_in', ...(remote ? { remoteSignIn: true as const } : {}), phase: 'prompt', prompt: { promptId: `${operationId}:1`, type: 'device_code', userCode, verificationUri: 'https://auth.example/device' } }
  })
  emit(prompt('op-there', 'CODE-THERE', true))
  emit({ type: 'operation', data: { operationId: 'op-there', instanceId: 'codex', kind: 'sign_in', remoteSignIn: true, phase: 'failed', error: { code: 'signed_out', message: 'Sign-in timed out.' } } })
  emit(prompt('op-here', 'CODE-HERE', false))
  const operations = pushed.mock.calls.filter(([type]) => type === 'providers.operation').map(([, data]) => JSON.stringify(data))
  expect(operations.some((data) => data.includes('CODE-HERE'))).toBe(true)
  expect(operations.filter((data) => data.includes('op-there'))).toEqual([])
})
