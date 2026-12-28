import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/**
 * Confirming a Group change with the system. What is lost here is a change taken from a window nobody looks at, or one
 * the person confirmed and Mousse then refused.
 * Inputs: focus that comes back at once, late or never, a window that closes meanwhile, and a prompt that is refused.
 */
const prompt = vi.hoisted(() => vi.fn(async () => {}))
const dialog = vi.hoisted(() => ({ showMessageBox: vi.fn() }))
vi.mock('electron', () => ({ dialog, systemPreferences: { canPromptTouchID: () => true, promptTouchID: prompt } }))
const { confirmGroupChange } = await import('../src/main/ipc/groupConsent')

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
class FakeWindow extends EventEmitter {
  focused = true
  gone = false
  isFocused = () => this.focused
  isDestroyed = () => this.gone
}
beforeEach(() => {
  dialog.showMessageBox.mockReset()
  prompt.mockReset()
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  vi.useFakeTimers()
})
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.useRealTimers()
})

it.each<[string, (window: FakeWindow) => void, boolean]>([
  ['is in front at once', (w) => void (w.focused = true), true],
  ['comes back in front a moment later', (w) => void setTimeout(() => (w.focused = true, w.emit('focus')), 300), true],
  ['stays behind', () => {}, false],
  ['comes back too late', (w) => void setTimeout(() => (w.focused = true, w.emit('focus')), 60_000), false],
  ['closes', (w) => void setTimeout(() => (w.gone = true, w.emit('closed')), 300), false]
])('takes a confirmed change from a window that %s', async (_name, after, taken) => {
  const window = new FakeWindow()
  prompt.mockImplementationOnce(async () => {
    window.focused = false
    after(window)
  })
  const answer = confirmGroupChange(window as never)
  await vi.advanceTimersByTimeAsync(10_000)
  await expect(answer).resolves.toBe(taken)
  expect([window.listenerCount('focus'), window.listenerCount('closed')]).toEqual([0, 0])
})

it('never asks another way when the person did not confirm', async () => {
  prompt.mockRejectedValueOnce(new Error('canceled'))
  await expect(confirmGroupChange(new FakeWindow() as never)).resolves.toBe(false)
  expect(dialog.showMessageBox).not.toHaveBeenCalled()
})

it.each(['public', 'private'] as const)('shows the reviewed %s network and defaults to Cancel', async network => {
  const window = new FakeWindow()
  const server = { host: 'groups.example', fingerprint: '1'.repeat(64), network, expires: Date.now() + 60000 }
  dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
  await expect(confirmGroupChange(window as never, server)).resolves.toBe(false)
  expect(dialog.showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({
    defaultId: 0, cancelId: 0, buttons: ['Cancel', 'Trust server'],
    detail: expect.stringContaining(network === 'private' ? 'private network' : 'public internet')
  }))
  expect(dialog.showMessageBox.mock.calls[0][1].detail).toContain(server.fingerprint)
  expect(prompt).not.toHaveBeenCalled()
})

it('refuses a review that expires while the network confirmation is open', async () => {
  const server = { host: 'groups.example', fingerprint: '1'.repeat(64), network: 'private' as const, expires: Date.now() + 100 }
  dialog.showMessageBox.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(101)
    return { response: 1 }
  })
  await expect(confirmGroupChange(new FakeWindow() as never, server)).resolves.toBe(false)
  expect(prompt).not.toHaveBeenCalled()
})
