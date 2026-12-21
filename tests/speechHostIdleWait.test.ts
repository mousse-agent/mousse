import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'

const roots: string[] = []
const previousHome = process.env.MOUSSE_HOME

afterEach(() => {
  vi.restoreAllMocks()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  for (const root of roots.splice(0)) {
    const path = relative(realpathSync(tmpdir()), realpathSync(root))
    if (isAbsolute(path) || !path.startsWith('mousse-speech-idle-') || path.includes('..'))
      throw new Error('Unexpected fixture root')
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

describe('speech relay shutdown', () => {
  it('ends later waits, while a plain close lets the relay serve again', async () => {
    const { SpeechRelay } = await import('../src/mms/speech/SpeechRelay')
    const timers: Array<() => void> = []
    const clock = {
      now: () => 0,
      setTimeout: (callback: () => void) => {
        timers.push(callback)
        return { cancel: () => undefined }
      }
    }
    const reused = new SpeechRelay(clock as never)
    reused.close()
    let served = false
    void reused.wait('window-1').then(() => (served = true))
    await Promise.resolve()
    expect(served).toBe(false)

    const ended = new SpeechRelay(clock as never)
    ended.shutdown()
    await expect(ended.wait('window-1')).resolves.toBeDefined()
  })
})

describe('open speech host waits', () => {
  // A window keeps `speech.host.wait` open all the time, and `speech.host.audio` open while a phone dictates. Neither
  // holds profile state, so a delete must not wait for them and fail with profile_busy.
  it('a delete is not refused while a host wait is open', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = mkdtempSync(join(tmpdir(), 'mousse-speech-idle-'))
    roots.push(root)
    process.env.MOUSSE_HOME = root
    const main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!
    const profile = host.manager.create({ displayName: 'Speech idle', slug: 'speech-idle' })
    const services = await host.getProfileServices(profile.id)
    try {
      for (const method of ['speech.host.wait', 'speech.host.audio']) {
        let release!: () => void
        const open = services.runOwnedRequest(method, () => new Promise<void>((resolve) => (release = resolve)))
        try {
          await expect(services.runOwnedRequest('threads.delete', () => 'deleted'), method).resolves.toBe('deleted')
        } finally {
          release()
          await open
        }
      }
    } finally {
      await main.stop()
    }
  }, 20_000)
})
