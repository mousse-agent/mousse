// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentEditor } from '../../src/renderer/components/agentDefinitions/AgentEditor'
import type { AgentEditorCatalogs } from '../../src/renderer/components/agentDefinitions/client'
import { AUTOSAVE_DELAY_MS } from '../../src/renderer/components/automations/editorState'
import { WorkflowEditor } from '../../src/renderer/components/workflows/WorkflowEditor'
import type { WorkflowLeaveGuard } from '../../src/renderer/components/workflows/client'
import { confirmNavigation } from '../../src/renderer/services/navigationGuards'
import { IsolatedAgentDefinitionsClient } from '../fixtures/agent-platform/agent-editor-client'
import { IsolatedWorkflowDefinitionsClient } from '../fixtures/agent-platform/workflow-editor-client'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The orb preview draws on a canvas jsdom does not have; the editor's header is what these tests read.
// Toasts are read from here: what a finished action says, and its Undo.
const toasts: Array<{ message?: string; action?: { label: string; run: () => void } }> = []
vi.mock('../../src/renderer/components/ui/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/components/ui/Toast')>()),
  showToast: (input: (typeof toasts)[number]) => { toasts.push(input); return toasts.length }
}))
vi.mock('../../src/renderer/components/orb/OrbAppearanceEditor', () => ({ OrbAppearanceEditor: () => null }))
// The graph canvas and the code editor need layout jsdom does not have; the source is a plain textarea here.
vi.mock('../../src/renderer/components/workflows/WorkflowCanvas', () => ({ WorkflowCanvas: () => null }))
vi.mock('../../src/renderer/components/workflows/WorkflowSourceEditor', async () => {
  const { createElement: h } = await import('react')
  return {
    WorkflowSourceEditor: ({ value, diagnosticsText, onChange }: { value: string; diagnosticsText?: string; onChange: (text: string) => void }) =>
      h('textarea', { 'data-test-source': '', 'data-error': diagnosticsText ?? '', value, onChange: (event: { target: { value: string } }) => onChange(event.target.value) })
  }
})

let root: Root
let host: HTMLElement

beforeEach(() => {
  toasts.length = 0
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  window.matchMedia ??= ((query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('button')]
const button = (text: string) => buttons().find((item) => item.textContent?.trim() === text)
const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
/** Waits out the autosave delay, then lets the save settle. */
const autosaved = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_DELAY_MS + 20)) }); await flush() }

const catalogs: AgentEditorCatalogs = {
  providers: [{ id: 'xai', label: 'xAI', models: [{ id: 'grok-4', label: 'Grok 4' }] }],
  skills: [],
  mcpServers: [],
  builtinTools: [],
  childDefinitions: [],
  browserWorkspaces: []
}

describe('agent editor header', () => {
  const openEditor = async (client: IsolatedAgentDefinitionsClient, id: string, onBack = vi.fn()) => {
    await act(async () => root.render(createElement(AgentEditor, { profileId: 'p', definitionId: id, client, catalogs, onBack })))
    await flush()
    return onBack
  }

  it('an edit saves itself, disables Export until it has, and never publishes', async () => {
    const client = new IsolatedAgentDefinitionsClient()
    const created = await client.create({ profileId: 'p', settings: { identity: { name: 'Helper', slug: 'helper', purpose: '', tags: [] } } })
    const publish = vi.spyOn(client, 'publish')
    await openEditor(client, created.id)
    await act(async () => document.querySelector<HTMLButtonElement>('[data-action="favorite"]')!.click())
    expect(document.querySelector('[data-editor-status]')?.textContent).toBe('Changes not live')
    expect(document.querySelector('[data-agent-editor]')?.getAttribute('data-dirty')).toBe('true')
    expect(document.querySelector<HTMLButtonElement>('[data-action="publish"]')!.title).toBe('Saving your edits…')
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Agent actions"]')!.click())
    expect(document.querySelector<HTMLButtonElement>('[role="menu"] [data-action="export"]')!.disabled).toBe(true)
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Agent actions"]')!.click())
    expect(document.querySelector('[data-action="save-draft"]')).toBeNull()
    await autosaved()
    expect(document.querySelector('[data-agent-editor]')?.getAttribute('data-dirty')).toBe('false')
    expect(publish).not.toHaveBeenCalled()
  })

  it('says plainly when a save fails, and Retry saves', async () => {
    const client = new IsolatedAgentDefinitionsClient()
    const created = await client.create({ profileId: 'p', settings: { identity: { name: 'Helper', slug: 'helper', purpose: '', tags: [] } } })
    const saveDraft = vi.spyOn(client, 'saveDraft').mockRejectedValueOnce({ code: 'UNAVAILABLE', message: 'daemon offline' })
    await openEditor(client, created.id)
    await act(async () => document.querySelector<HTMLButtonElement>('[data-action="favorite"]')!.click())
    await autosaved()
    expect(document.querySelector('[data-testid="editor-save-error"]')?.textContent).toContain('Not saved: daemon offline')
    expect(document.querySelector<HTMLButtonElement>('[data-action="publish"]')!.title).toBe('Your edits did not save. Retry first.')
    await act(async () => document.querySelector<HTMLButtonElement>('[data-action="retry-save"]')!.click())
    await flush()
    expect(saveDraft).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[data-testid="editor-save-error"]')).toBeNull()
    expect(document.querySelector('[data-agent-editor]')?.getAttribute('data-dirty')).toBe('false')
  })

  it('Archive of a clean draft acts at once; Undo puts it back as it was and opens it again', async () => {
    const client = new IsolatedAgentDefinitionsClient()
    const created = await client.create({ profileId: 'p', settings: { identity: { name: 'Helper', slug: 'helper', purpose: '', tags: [] } } })
    const archive = vi.spyOn(client, 'archive')
    const unarchive = vi.fn(async () => created)
    client.unarchive = unarchive
    const onBack = vi.fn()
    const onOpenDefinition = vi.fn()
    await act(async () => root.render(createElement(AgentEditor, { profileId: 'p', definitionId: created.id, client, catalogs, onBack, onOpenDefinition })))
    await flush()
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Agent actions"]')!.click())
    await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"] [data-action="archive"]')!.click())
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(archive).toHaveBeenCalledWith({ profileId: 'p', id: created.id })
    expect(onBack).toHaveBeenCalled()
    expect(toasts.at(-1)).toMatchObject({ message: 'Archived Helper', action: { label: 'Undo' } })
    await act(async () => toasts.at(-1)!.action!.run())
    await flush()
    expect(unarchive).toHaveBeenCalledWith({ profileId: 'p', id: created.id, enabled: created.flags.enabled })
    expect(onOpenDefinition).toHaveBeenCalledWith(created.id)
  })

  it('a failed archive keeps the unsaved edits and the leave guard; a retry that succeeds leaves without asking', async () => {
    const client = new IsolatedAgentDefinitionsClient()
    const created = await client.create({ profileId: 'p', settings: { identity: { name: 'Helper', slug: 'helper', purpose: '', tags: [] } } })
    const archive = vi.spyOn(client, 'archive').mockRejectedValueOnce({ code: 'UNAVAILABLE', message: 'daemon offline' })
    const onBack = await openEditor(client, created.id)
    const name = () => document.querySelector<HTMLInputElement>('[data-field="name"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name(), 'Helper  edited ')
      name().dispatchEvent(new Event('input', { bubbles: true }))
    })
    const confirmArchive = async () => {
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Agent actions"]')!.click())
      await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"] [data-action="archive"]')!.click())
      expect(document.body.textContent).toContain('Your unsaved edits are discarded.')
      await act(async () => document.querySelector<HTMLButtonElement>('[data-action="confirm-archive"]')!.click())
      await flush()
    }
    await confirmArchive()
    expect(archive).toHaveBeenCalledTimes(1)
    expect(onBack).not.toHaveBeenCalled()
    expect(name().value).toBe('Helper  edited ')
    expect(document.querySelector('[data-editor-status]')?.textContent).toBe('Changes not live')
    expect(document.querySelector('[data-agent-editor]')?.getAttribute('data-dirty')).toBe('true')
    expect(document.querySelector('.agent-banner--error')?.textContent).toBe("Couldn't archive: daemon offline")
    // The ordinary leave guard still asks about the kept edits.
    let left: boolean | undefined
    await act(async () => { void confirmNavigation().then((allowed) => { left = allowed }) })
    expect(button('Discard changes')).toBeDefined()
    await act(async () => button('Keep editing')!.click())
    await flush()
    expect(left).toBe(false)
    expect(name().value).toBe('Helper  edited ')
    // Retry: Archive is offered again and, once it succeeds, leaving does not ask a second time.
    await confirmArchive()
    expect(archive).toHaveBeenCalledTimes(2)
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(await confirmNavigation()).toBe(true)
    expect(button('Discard changes')).toBeUndefined()
  })
})

describe('workflow editor archive', () => {
  it('a failed archive keeps the source text, its error and the unsaved state; a retry that succeeds leaves without asking', async () => {
    const client = new IsolatedWorkflowDefinitionsClient()
    const created = await client.create({ profileId: 'p', name: 'Nightly' })
    const archive = vi.spyOn(client, 'archive').mockRejectedValueOnce({ code: 'UNAVAILABLE', message: 'daemon offline' })
    const onBack = vi.fn()
    let guard: WorkflowLeaveGuard | null = null
    await act(async () => root.render(createElement(WorkflowEditor, {
      profileId: 'p',
      definitionId: created.id,
      client,
      catalogs: { ...client.catalogs, models: [] },
      onBack,
      onRegisterLeaveGuard: (next: WorkflowLeaveGuard | null) => { guard = next }
    })))
    await flush()
    await act(async () => document.querySelector<HTMLButtonElement>('[data-action="view-source"]')!.click())
    const source = () => document.querySelector<HTMLTextAreaElement>('[data-test-source]')!
    const broken = `${source().value}\n{ not valid`
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(source(), broken)
      source().dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sourceError = source().getAttribute('data-error')
    expect(sourceError).toBeTruthy()
    const confirmArchive = async () => {
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Workflow actions"]')!.click())
      await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"] [data-action="archive"]')!.click())
      expect(document.body.textContent).toContain('Your unsaved edits are discarded.')
      await act(async () => document.querySelector<HTMLButtonElement>('[data-action="confirm-archive"]')!.click())
      await flush()
    }
    await confirmArchive()
    expect(archive).toHaveBeenCalledTimes(1)
    expect(onBack).not.toHaveBeenCalled()
    expect(source().value).toBe(broken)
    expect(source().getAttribute('data-error')).toBe(sourceError)
    expect(document.querySelector('[data-workflow-editor]')?.getAttribute('data-dirty')).toBe('true')
    expect(document.querySelector('[data-editor-status]')?.textContent).toBe('Changes not live · Invalid source')
    expect(document.querySelector('.wf-banner--error')?.textContent).toBe("Couldn't archive: daemon offline")
    // The ordinary leave guard still asks about the kept edits.
    let left: boolean | undefined
    await act(async () => { void guard!('navigate').then((allowed) => { left = allowed }) })
    expect(button('Discard changes')).toBeDefined()
    await act(async () => button('Keep editing')!.click())
    await flush()
    expect(left).toBe(false)
    expect(source().value).toBe(broken)
    await confirmArchive()
    expect(archive).toHaveBeenCalledTimes(2)
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(await guard!('navigate')).toBe(true)
    expect(button('Discard changes')).toBeUndefined()
  })
})
