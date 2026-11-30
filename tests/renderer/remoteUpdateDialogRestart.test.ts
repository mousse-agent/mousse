// @vitest-environment jsdom
/**
 * Settings → Devices → Update: a computer whose restart failed comes back on its previous version and answers the
 * request with why. The dialog, waiting for it to come back, shows that reason instead of waiting out its time.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { RemoteUpdateDialog } = await import('../../src/renderer/components/devices/RemoteUpdateDialog')

let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('the update dialog after the other computer restarts', () => {
  it('shows the reason a failed restart reports for the request', async () => {
    vi.useFakeTimers()
    let afterRestart = false
    const request = vi.fn(async (_method: string, params: { step: string }) => {
      switch (params.step) {
        case 'prepare':
          return { job: 'job-1', phase: 'ready', runningTurns: 0 }
        case 'install':
          return { job: 'job-1', phase: 'countdown', runningTurns: 0, installAt: Date.now() + 10_000 }
        case 'status':
          return afterRestart
            ? { job: 'job-1', phase: 'failed', error: 'install_failed', detail: 'Mousse 0.2.0 did not report ready within 180 s.', runningTurns: 0 }
            : { job: 'job-1', phase: 'installing', step: 'restarting', runningTurns: 0 }
        default:
          return {}
      }
    })
    ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request } }
    const host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => {
      root!.render(createElement(RemoteUpdateDialog, { node: 'n1', name: 'Studio', version: '0.2.0', runs: '0.1.0', onClose: () => undefined }))
    })
    await act(async () => vi.advanceTimersByTimeAsync(10))
    const install = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Install')
    expect(install).toBeDefined()
    await act(async () => install!.click())
    // It counts down, then installs: the dialog waits for Studio to come back.
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(document.body.textContent).toContain('Installing on Studio…')
    // Studio is back on 0.1.0 and answers the request with the reason.
    afterRestart = true
    await act(async () => vi.advanceTimersByTimeAsync(6_000))
    expect(document.body.textContent).toContain('The install failed on Studio: Mousse 0.2.0 did not report ready within 180 s.')
  })
})
