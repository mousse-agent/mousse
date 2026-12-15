/**
 * A minimal list of a thread browser's pages for store tests: each page a button (Show), its Close, and New or Open tab,
 * offered as the host offers them (`offeredTabOperations`). The app shows these pages in its panel's one strip; this
 * stands in for it so the store's tab operations can be driven by clicks without that strip.
 */
import { createElement as h } from 'react'
import { offeredTabOperations } from '../../../src/shared/browser/watched'
import { useThreadBrowserStore } from '../../../src/renderer/stores/threadBrowserStore'

export function ThreadBrowserTestStrip({ threadId, host = 'This computer' }: { threadId: string; host?: string }) {
  const view = useThreadBrowserStore((state) => state.views[threadId])
  const busy = useThreadBrowserStore((state) => state.busy)
  if (view?.tabOperations === undefined) return null
  const operations = offeredTabOperations(view, true)
  const tab = (request: Parameters<ReturnType<typeof useThreadBrowserStore.getState>['tab']>[1]) => { void useThreadBrowserStore.getState().tab(threadId, request) }
  const tabs = view.open ? view.tabs ?? [] : []
  return h('div', { className: 'watched-browser-tabs' },
    h('div', { role: 'tablist', 'aria-label': `Tabs on ${host}` }, ...tabs.map((entry) => {
      const name = entry.title || entry.url || 'New tab'
      const active = entry.id === view.tabId
      return h('span', { key: entry.id },
        h('button', { type: 'button', role: 'tab', 'aria-selected': active, 'aria-disabled': !operations.has('show') || busy || undefined,
          onClick: () => { if (!active && operations.has('show') && !busy) tab({ op: 'show', tabId: entry.id }) } }, name),
        operations.has('close') ? h('button', { type: 'button', 'aria-label': `Close ${name}`, disabled: busy, onClick: () => tab({ op: 'close', tabId: entry.id }) }) : null)
    })),
    operations.has('new') ? (tabs.length
      ? h('button', { type: 'button', 'aria-label': `New tab on ${host}`, disabled: busy, onClick: () => tab({ op: 'new' }) })
      : h('button', { type: 'button', disabled: busy, onClick: () => tab({ op: 'new' }) }, 'Open tab')) : null)
}
