// @vitest-environment jsdom
// Settings → General → Your reports: Revoke on an anonymous report, with and without the key Mousse keeps to revoke it.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FiledReportsList } from '../../src/renderer/components/bugReports/FiledReports'
import type { FiledBugReportView } from '../../src/shared/bugReports'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const report = (patch: Partial<FiledBugReportView>): FiledBugReportView => ({
  number: 2400, url: 'https://github.com/mousse-agent/mousse/issues/2400', title: 'Pane blank', signature: 'mousse-sig-0123456789ab',
  filedAt: '2026-11-01T00:00:00Z', anonymous: true, state: 'open', ...patch
})

let reports: FiledBugReportView[] = []
let requests: Array<[string, unknown]> = []
let root: Root
let host: HTMLElement

async function settle(): Promise<void> {
  await act(async () => { await Promise.resolve() })
}

async function pressRevoke(): Promise<HTMLElement> {
  await act(async () => { root.render(createElement(FiledReportsList)) })
  await settle()
  const revoke = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Revoke')!
  await act(async () => { revoke.click() })
  return host.querySelector('[role="dialog"]') as HTMLElement
}

describe('Revoke in Your reports', () => {
  beforeEach(() => {
    requests = []
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: {
        request: async (method: string, params: unknown) => {
          requests.push([method, params])
          return method === 'bugReports.revoke' ? { report: { ...reports[0], revokedAt: '2026-12-17T00:00:00Z' } } : { reports }
        }
      }
    }
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('on a report sent before Mousse kept its key, says it can’t be revoked here and links the issue, without asking to revoke', async () => {
    reports = [report({ revocable: false })]
    const dialog = await pressRevoke()
    expect(dialog.textContent).toContain('can’t be revoked')
    const link = [...dialog.querySelectorAll('a')].find((anchor) => anchor.textContent?.includes('#2400'))
    expect(link?.getAttribute('href')).toBe('https://github.com/mousse-agent/mousse/issues/2400')
    expect([...dialog.querySelectorAll('button')].some((button) => button.textContent === 'Revoke')).toBe(false)
    expect(requests.map(([method]) => method)).toEqual(['bugReports.list'])
  })

  it('on a report with its key, asks first and then revokes it', async () => {
    reports = [report({})]
    const dialog = await pressRevoke()
    const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Revoke')!
    await act(async () => { confirm.click() })
    await settle()
    expect(requests).toContainEqual(['bugReports.revoke', { number: 2400 }])
  })
})
