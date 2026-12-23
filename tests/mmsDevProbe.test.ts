import { mkdtempSync, rmSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { probeMmsActiveTurn } from '../scripts/mms-dev-probe.mjs'
import { acquireMmsOwnerLease } from '../src/mms/ownership/MmsOwnerLease'
import { MMS_PROTOCOL_VERSION } from '../src/mms/protocol/types'
import { resolveLocalEndpoint } from '../src/mms/protocol/endpoint'
import { PROFILES_V1_CAPABILITY } from '../src/shared/profiles/types'
import { encodeFrame, FrameDecoder } from '../src/mms/protocol/framing'

describe('MMS dev restart probe against a daemon with several profiles', () => {
  /** A daemon that refuses personal methods until the connection is bound, like one with two profiles. */
  async function withProfilesDaemon(activeIn: Record<string, string | undefined>, run: (home: string) => Promise<void>, serverVersion = MMS_PROTOCOL_VERSION) {
    const home = mkdtempSync(join(tmpdir(), 'mousse-dev-probe-profiles-'))
    const endpoint = resolveLocalEndpoint(home).path
    const lease = await acquireMmsOwnerLease(home, { kind: 'test' })
    lease.setEndpoint(endpoint)
    const server = createServer((socket) => {
      const decoder = new FrameDecoder()
      let bound: string | undefined
      socket.on('data', (chunk) => {
        decoder.push(chunk)
        for (const frame of decoder.shiftAll() as Array<{ kind: string; id?: string; method?: string; params?: { profile?: string; threadId?: string }; requestedCapabilities?: string[]; protocolVersion?: number }>) {
          if (frame.kind === 'hello') {
            const capabilities = frame.requestedCapabilities?.includes(PROFILES_V1_CAPABILITY) ? [PROFILES_V1_CAPABILITY] : []
            socket.write(encodeFrame(frame.protocolVersion === serverVersion
              ? { kind: 'hello_ok', protocolVersion: serverVersion, instanceId: 'profiles-daemon', capabilities, globalSequence: 0 }
              : { kind: 'hello_err', code: 'protocol_version', message: `Unsupported protocol version ${frame.protocolVersion}; server is ${serverVersion}` }))
            continue
          }
          if (frame.kind !== 'req') continue
          const reply = (result: unknown) => socket.write(encodeFrame({ kind: 'res', id: frame.id, ok: true, result }))
          if (frame.method === 'profiles.list') {
            reply({ defaultProfileId: 'p1', profiles: [{ id: 'p1', status: 'active' }, { id: 'p2', status: 'active' }, { id: 'p3', status: 'archived' }] })
          } else if (frame.method === 'profiles.bind') {
            bound = frame.params!.profile
            reply({ profile: { id: bound }, epoch: 1 })
          } else if (!bound) {
            socket.write(encodeFrame({ kind: 'res', id: frame.id, ok: false, error: { code: 'upgrade_required', message: 'Multiple profiles exist; upgrade the client and bind a profile' } }))
          } else if (frame.method === 'threads.list') {
            reply({ threads: [{ id: `${bound}-thread` }] })
          } else {
            reply({ active: activeIn[bound] === frame.params!.threadId })
          }
        }
      })
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) => server.listen(endpoint, resolve))
    try {
      await run(home)
    } finally {
      await new Promise((resolve) => server.close(resolve))
      lease.release()
      rmSync(home, { recursive: true, force: true })
    }
  }

  it('finds a turn running in a profile other than the default', async () => {
    await withProfilesDaemon({ p2: 'p2-thread' }, async (home) => {
      expect(await probeMmsActiveTurn(home)).toEqual({ active: true, threadId: 'p2-thread' })
    })
  })

  it('reports that the daemon is idle after checking every active profile', async () => {
    await withProfilesDaemon({ p3: 'p3-thread' }, async (home) => {
      expect(await probeMmsActiveTurn(home)).toEqual({ active: false })
    })
  })

  it('refuses to declare the daemon idle when the protocol version differs', async () => {
    await withProfilesDaemon({}, async (home) => {
      await expect(probeMmsActiveTurn(home)).rejects.toMatchObject({ code: 'protocol_version' })
    }, MMS_PROTOCOL_VERSION - 1)
  })
})
