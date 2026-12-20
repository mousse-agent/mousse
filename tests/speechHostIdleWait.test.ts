import { realpathSync, rmSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
