// @vitest-environment jsdom
/**
 * A component that throws while the window draws used to empty React's root and leave the window blank, with no
 * trace. Now the window shows one line with Reload, and the error goes to main's log with its stack and the
 * components that were drawing. Mounted through `createAppRoot` and `RootErrorBoundary`, as `main.tsx` mounts the app.
 */
import { act, createElement as h } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAppRoot, RootErrorBoundary } from '../../src/renderer/lib/appRoot'
import { resetRendererErrorReportsForTests } from '../../src/renderer/services/rendererErrors'
import type { RendererErrorReport } from '../../src/shared/diagnostics/rendererError'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let reportError: ReturnType<typeof vi.fn<(report: RendererErrorReport) => void>>

function BrokenView(): never {
  throw new TypeError("Cannot read properties of undefined (reading 'title')")
}

beforeEach(() => {
  resetRendererErrorReportsForTests()
  reportError = vi.fn()
  ;(window as unknown as { mousse: unknown }).mousse = { diagnostics: { reportError } }
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  container = document.createElement('div')
  document.body.append(container)
  root = createAppRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

describe('a component that throws while drawing', () => {
  it('Reload does not reload while an editor has unsaved edits, and says so', async () => {
    const keepEdits = (event: Event) => event.preventDefault()
    window.addEventListener('beforeunload', keepEdits)
    try {
      act(() => root.render(h(RootErrorBoundary, null, h(BrokenView))))
      await act(async () => { container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click() })
      expect(container.textContent).toContain('Save or close unsaved files first.')
    } finally {
      window.removeEventListener('beforeunload', keepEdits)
    }
  })
})
