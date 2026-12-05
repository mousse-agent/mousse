import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createWindowsLanFirewall } from '../src/main/ipc/windowsLanFirewall'

const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile }))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
type Finish = (error: Error | null, output: { stdout: string }) => void
const pending: Finish[] = []

beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  pending.length = 0
  execFile.mockReset().mockImplementation((_file, _args, _options, finish: Finish) => {
    pending.push(finish)
  })
})

afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
})

it('shares each pending system operation across desktop callers and lets later requests run', async () => {
  const firewall = createWindowsLanFirewall('C:\\Program Files\\Mousse\\Mousse.exe')
  const status = [firewall.status(), firewall.status()]
  const settings = [firewall.openSettings(), firewall.openSettings()]
  expect(execFile).toHaveBeenCalledTimes(2)
  pending[0](null, { stdout: 'blocked' })
  pending[1](null, { stdout: '' })
  await expect(Promise.all(status)).resolves.toEqual(['blocked', 'blocked'])
  await expect(Promise.all(settings)).resolves.toEqual([true, true])

  const next = [firewall.status(), firewall.openSettings()]
  expect(execFile).toHaveBeenCalledTimes(4)
  pending[2](null, { stdout: 'clear' })
  pending[3](null, { stdout: '' })
  await expect(Promise.all(next)).resolves.toEqual(['clear', true])
})
