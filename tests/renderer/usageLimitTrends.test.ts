// @vitest-environment jsdom
/** The Limits chart plots the share left: one account's own limits, or the average across several accounts. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { LimitTrend } from '../../src/shared/limitTrends'
import { UsageLimitTrends } from '../../src/renderer/components/UsageLimitTrends'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = new Date(2026, 11, 3, 12, 0).getTime()
const account = (id: string, fiveHour: number, weekly: number): LimitTrend => ({ id, label: id, windows: [
  { id: 'five_hour', label: '5-hour', points: [[NOW - 60_000, fiveHour]], resets: [] },
  { id: 'seven_day', label: 'Weekly', points: [[NOW - 60_000, weekly]], resets: [] }
] })

let root: Root | null = null
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = '' })

/** The tooltip's rows at the last step (now). */
function tipAtNow(trends: LimitTrend[], accounts: boolean): string[] {
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() => root!.render(createElement(UsageLimitTrends, { trends, range: '24h', empty: 'None', accounts, now: NOW })))
  const plot = document.querySelector<HTMLElement>('.usage-history-plot')!
  plot.getBoundingClientRect = () => ({ left: 0, width: 960 }) as DOMRect
  act(() => { plot.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 959 })) })
  return [...document.querySelectorAll('.usage-history-tip-row')].map((row) => row.textContent ?? '')
}

describe('the Limits chart', () => {
  it('averages the share left across accounts; the 5-hour average leaves out accounts out of weekly limit', () => {
    const rows = tipAtNow([account('a', 0, 100), account('b', 10, 40), account('c', 30, 80)], true)
    // Weekly: (0 + 60 + 20) / 3 left. 5-hour: a's weekly is used up, so (90 + 70) / 2.
    expect(rows).toEqual(['Weekly27% left on average · 3 accounts', '5-hour80% left on average · 2 accounts'])
    expect(document.querySelector('[data-testid="usage-limit-trends"]')!.textContent).toContain('Average left across reported accounts')
  })

  it('reads 0% left for the 5-hour limit when every account is out of weekly limit', () => {
    expect(tipAtNow([account('a', 10, 100), account('b', 20, 100)], true)).toEqual(['Weekly0% left on average · 2 accounts', '5-hour0% left · weekly limits used up'])
  })

  it('averages different providers together, proxy accounts and own sign-ins alike', () => {
    const rows = tipAtNow([account('claude-subscription#proxy-1', 0, 50), account('claude-code#me', 40, 70), account('codex', 20, 0)], false)
    expect(rows).toEqual(['Weekly60% left on average · 3 limits', '5-hour80% left on average · 3 limits'])
  })

  it('shows one account its own share left', () => {
    expect(tipAtNow([account('a', 25, 60)], false)).toEqual(['Weekly40% left', '5-hour75% left'])
  })
})
