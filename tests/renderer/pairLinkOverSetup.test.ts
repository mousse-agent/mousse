// @vitest-environment jsdom
/** A pairing link opened during first-run setup asks "Which profile joins?" outside the app, above the setup page. */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { PairLinkHost } from '../../src/renderer/components/netEngine/PairLinkHost'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const layer = (file: string, selector: string) => Number(new RegExp(`${selector.replace(/\./g, '\\.')} \\{[^}]*z-index: (\\d+)`).exec(readFileSync(file, 'utf8'))?.[1])

const host = document.createElement('div')
const root = createRoot(host)
afterEach(() => act(() => root.unmount()))

it('is a layer of the page above setup, not of the app under it', async () => {
  const profile = (id: string) => ({ id, displayName: id, status: 'active', networked: true })
  ;(window as unknown as { mousse: unknown }).mousse = {
    netEngine: { takePairLink: async () => 'mousse://pair?x=1' },
    profiles: { list: async () => ({ profiles: [profile('Home'), profile('Work')] }) }
  }
  document.body.append(host)
  await act(async () => root.render(createElement(PairLinkHost)))
  await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
  const dialog = document.querySelector('.pair-link-overlay')
  expect(dialog?.textContent).toContain('Which profile joins?')
  expect(dialog?.parentElement).toBe(document.body)
  expect(layer('src/renderer/components/netEngine/engine.css', '.modal-overlay.pair-link-overlay'))
    .toBeGreaterThan(layer('src/renderer/components/onboarding/onboarding.css', '.onb-page'))
})
