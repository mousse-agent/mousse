import { describe, expect, it } from 'vitest'
import { MediaStreamRegistry, MOUSSE_MEDIA_SCHEME } from '../src/main/ipc/mediaStream'

describe('MediaStreamRegistry', () => {
  const makePayload = (length: number) => Buffer.from(Array.from({ length }, (_, index) => index % 251))

  const registerBuffer = (registry: MediaStreamRegistry, payload: Buffer, overrides?: { senderId?: number; profileId?: string; mtimeMs?: number; mimeType?: string; thumbnail?: boolean }) => {
    const reads: Array<{ offset: number; length: number }> = []
    let current = payload
    let currentMtimeMs = overrides?.mtimeMs ?? 1_000
    const { token, url } = registry.register({
      senderId: overrides?.senderId ?? 1,
      profileId: overrides?.profileId ?? 'profile-a',
      mimeType: overrides?.mimeType ?? 'video/mp4',
      size: payload.length,
      mtimeMs: currentMtimeMs,
      readPiece: async (offset, length) => {
        reads.push({ offset, length })
        const slice = current.subarray(offset, offset + length)
        return {
          mimeType: overrides?.mimeType ?? 'video/mp4',
          size: current.length,
          mtimeMs: currentMtimeMs,
          data: slice.toString('base64')
        }
      }
    }, overrides?.thumbnail)
    return {
      token,
      url,
      reads,
      replaceFile: (next: Buffer, nextMtimeMs: number) => {
        current = next
        currentMtimeMs = nextMtimeMs
      }
    }
  }

  it('enforces method, token ownership, profile binding, and cleanup', async () => {
    const registry = new MediaStreamRegistry(16)
    const payload = makePayload(16)
    const { url } = registerBuffer(registry, payload, { senderId: 7, profileId: 'profile-a' })

    expect((await registry.handleRequest(new Request(url, { method: 'POST' }))).status).toBe(405)
    expect((await registry.handleRequest(new Request(`${MOUSSE_MEDIA_SCHEME}://asset/missing`))).status).toBe(404)

    // Profile switch refuses stale handles.
    let activeProfile = 'profile-a'
    const ok = await registry.handleRequest(new Request(url, { method: 'HEAD' }), () => activeProfile)
    expect(ok.status).toBe(200)
    activeProfile = 'profile-b'
    const forbidden = await registry.handleRequest(new Request(url, { method: 'HEAD' }), () => activeProfile)
    expect(forbidden.status).toBe(403)

    // Another sender cannot release sender 7's handle.
    expect(registry.release(url, 8)).toBe(false)
    expect(registry.size).toBe(1)
    expect(registry.release(url, 7)).toBe(true)
    expect(registry.size).toBe(0)
    expect((await registry.handleRequest(new Request(url))).status).toBe(404)
  })
})
