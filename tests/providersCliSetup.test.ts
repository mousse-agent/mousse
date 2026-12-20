import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ProviderModelsSection, bulkVisibility } from '../src/renderer/components/providers/ProviderModelsSection'
import { model, snapshot } from './providerSnapshotFixture'

const noop = async () => undefined

describe('models section switches', () => {
  const section = (entries: ReturnType<typeof model>[]) =>
    renderToStaticMarkup(createElement(ProviderModelsSection, { snapshot: snapshot({ models: { entries, source: 'live' } }), allowCustom: true, onSave: noop, onRefresh: noop }))
  const shown = (html: string, label: string) => {
    const match = html.match(new RegExp(`<button[^>]*role="switch"[^>]*aria-checked="(true|false)"[^>]*aria-label="Show ${label} in the model picker"`))
    return match?.[1]
  }

  it('"Hide all" and "Show all" change the built-in models only, leaving a hidden custom model hidden', () => {
    const custom = model('mine', { source: 'custom', hidden: true })
    expect(bulkVisibility([model('a'), model('b', { hidden: true }), custom])?.patch).toEqual({ hide: ['a', 'b'] })
    expect(bulkVisibility([model('a', { hidden: true }), model('b', { hidden: true }), custom])?.patch).toEqual({ unhide: ['a', 'b'] })
  })
})
