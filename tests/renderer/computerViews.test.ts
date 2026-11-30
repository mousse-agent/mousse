import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { AlsoOnBadge, ComputerBadgeView, ThreadComputerBadge, alsoOnTitle, computerBadgeTitle } from '../../src/renderer/components/ComputerBadge'
import { composerFailure, computerNotice } from '../../src/renderer/components/ComputerNotice'
import { ComposerNotice } from '../../src/renderer/components/ComposerNotice'
import { ComputerSurfaceNote, surfaceNoteFor } from '../../src/renderer/components/ComputerSurfaceNote'
import { ThreadComputerBarView } from '../../src/renderer/components/ThreadComputerBar'
import { OpenInEditorView } from '../../src/renderer/components/sideCard/EditorMenuButton'
import { noRouteHelp } from '../../src/renderer/components/sideCard/openInEditor'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { outdatedComputerName } from '../../src/shared/bridge/computerErrors'
import { isComputerOffline, sendErrorLine } from '../../src/renderer/lib/errorText'
import type { Thread } from '../../src/shared/types'

const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element)

describe('the computer badge', () => {
  it('says where a thread runs, by its icon alone in a row and with the name in a card', () => {
    const row = html(createElement(ComputerBadgeView, { name: 'Studio', state: 'online' }))
    expect(row).toContain('title="Runs on Studio"')
    expect(row).not.toContain('computer-badge-name')
    const card = html(createElement(ComputerBadgeView, { name: 'Studio', state: 'online', withName: true }))
    expect(card).toContain('<span class="computer-badge-name">Studio</span>')
    expect(card).not.toContain('computer-badge-state')
  })

  it('marks a computer that cannot be reached by its state, struck through, and says which in the tooltip', () => {
    expect(computerBadgeTitle('Studio', 'offline', 'Offline · last seen 5m ago')).toBe('Runs on Studio · Offline · last seen 5m ago')
    expect(computerBadgeTitle('Studio', 'not-shared')).toBe('Runs on Studio · Studio is not sharing its threads with this computer')
    const card = html(createElement(ComputerBadgeView, { name: 'Studio', state: 'offline', withName: true, offline: 'Offline · last seen 5m ago' }))
    expect(card).toContain('data-state="offline"')
    expect(card).toContain('title="Runs on Studio · Offline · last seen 5m ago"')
    // The name alone beside the icon: no word after it.
    expect(card.replace(/<[^>]*>/g, '')).toBe('Studio')
    const css = readFileSync('src/renderer/styles/computers.css', 'utf8')
    expect(css).toMatch(/\.computer-badge:not\(\[data-state='online'\]\) \.computer-badge-icon::after \{/)
  })

  it('marks the other computers a project is also on with one icon, listing each on hover', () => {
    const computers = [
      { name: 'Studio', state: 'online' as const },
      { name: 'Desk', state: 'offline' as const, offline: 'Offline · last seen 5m ago' }
    ]
    expect(alsoOnTitle(computers)).toBe('Also on\n• Studio\n• Desk · Offline · last seen 5m ago')
    const badge = html(createElement(AlsoOnBadge, { computers }))
    expect(badge.match(/class="computer-badge-icon"/g)).toHaveLength(1)
    expect(badge).toContain('data-state="online"')
    // Struck through only when none of them can be reached.
    expect(html(createElement(AlsoOnBadge, { computers: [computers[1]] }))).toContain('data-state="offline"')
    expect(html(createElement(AlsoOnBadge, { computers: [] }))).toBe('')
  })

  it('shows nothing for a thread of this computer, and the node-less fallback name for an unknown one', () => {
    expect(html(createElement(ThreadComputerBadge, { thread: {} }))).toBe('')
    expect(html(createElement(ThreadComputerBadge, { thread: { node: 'nod_unknown' }, withName: true }))).toContain('Another computer')
    expect(html(createElement(ThreadComputerBadge, { thread: { node: 'nod_unknown', offline: true } }))).toContain('data-state="offline"')
  })
})

describe('the bar above a thread of another computer', () => {
  const view = (props: Partial<Parameters<typeof ThreadComputerBarView>[0]> = {}) =>
    html(createElement(ThreadComputerBarView, { name: 'Studio', state: 'online', onRetry: () => undefined, ...props }))

  it('shows nothing while the computer is connected, as for a chat on this computer', () => {
    expect(view()).toBe('')
  })

  it('says the computer is offline, when it was last seen, and offers Retry', () => {
    const bar = view({ state: 'offline', offline: 'Offline · last seen 5m ago' })
    expect(bar).toContain('Studio · Offline · last seen 5m ago')
    expect(bar).toContain('Retry')
    expect(bar).toContain('role="status"')
    expect(bar).not.toContain('disabled')
    expect(view({ state: 'offline', retrying: true })).toContain('disabled')
  })

  it('says a computer that stopped sharing is not sharing, and still offers Retry', () => {
    const bar = view({ state: 'not-shared' })
    expect(bar).toContain('Studio is not sharing its threads with this computer right now')
    expect(bar).toContain('Retry')
  })
})

describe('the line above the composer', () => {
  it('shows what the other computer said as it said it', () => {
    const notice = html(createElement(ComposerNotice, computerNotice(composerFailure('Studio refused this device.'))))
    expect(notice).toContain('Studio refused this device.')
    expect(notice).not.toContain('<button')
  })

  it('can be dismissed when the composer gives it a dismiss', () => {
    expect(html(createElement(ComposerNotice, computerNotice(composerFailure('Studio refused this device.'), () => undefined)))).toContain('aria-label="Dismiss"')
  })

  it('offers to open Devices for a failure that needs that computer updated, by its code, and for nothing else', () => {
    const outdated = { code: 'computer_outdated', message: 'Update Mousse on Build Linux to do this.', details: { node: 'nod_b', name: 'Build Linux' } }
    const notice = html(createElement(ComposerNotice, computerNotice(composerFailure(outdated.message, outdated))))
    expect(notice).toContain('Update Build Linux…')
    expect(notice).toContain('Update Mousse on Build Linux to do this.')
    const cutOff = { code: 'computer_needs_update', message: 'Build Linux needs a Mousse update.', details: { node: 'nod_b', name: 'Build Linux', needsUpdate: 'there' } }
    expect(html(createElement(ComposerNotice, computerNotice(composerFailure(cutOff.message, cutOff))))).toContain('Update Build Linux…')
    // This computer is the older one: nothing offers to update Build Linux.
    const cutOffHere = { code: 'computer_needs_update', message: 'Update Mousse here to use Build Linux.', details: { node: 'nod_b', name: 'Build Linux', needsUpdate: 'here' } }
    expect(html(createElement(ComposerNotice, computerNotice(composerFailure(cutOffHere.message, cutOffHere))))).not.toContain('Update Build Linux…')
    const offline = { code: 'computer_offline', message: 'Build Linux is offline.', details: { node: 'nod_b', name: 'Build Linux' } }
    expect(html(createElement(ComposerNotice, computerNotice(composerFailure(offline.message, offline))))).not.toContain('Update')
    // The words alone name no computer: only the failure's code and details do.
    expect(html(createElement(ComposerNotice, computerNotice(composerFailure(outdated.message))))).not.toContain('Update Build Linux…')
  })

  it('reads the computer to update from the failure’s details', () => {
    expect(outdatedComputerName({ code: 'computer_outdated', message: 'Update Mousse on Studio to do this.', details: { name: 'Studio' } })).toBe('Studio')
    expect(outdatedComputerName({ code: 'computer_offline', message: 'Studio is offline.', details: { name: 'Studio' } })).toBeUndefined()
    expect(outdatedComputerName(new Error('Update Mousse on Studio to do this.'))).toBeUndefined()
    expect(outdatedComputerName(undefined)).toBeUndefined()
  })

  it('shows a refusal of the other computer without a code in front of it', () => {
    for (const code of ['computer_offline', 'computer_forbidden', 'computer_outdated', 'outcome_uncertain', 'permission_mode_above_ceiling', 'workflow_not_available_remotely'])
      expect(sendErrorLine({ code, message: 'Words for a person.' })).toBe('Words for a person.')
    // The owner's other refusals read as they do for a thread of this computer.
    expect(sendErrorLine({ code: 'queue_conflict', message: 'The queue changed.' })).toBe('[queue_conflict] The queue changed.')
  })
})

describe('what the app panel says for a thread of another computer', () => {
  it('says that a thread without a project has no folder to browse', () => {
    expect(surfaceNoteFor('files', { node: 'nod_a' }, 'Studio')?.title).toBe('This thread has no folder on Studio')
  })

  it('says nothing where the surface works: files of a project, Git, the terminal, the Browser (this computer’s, for every thread), and every surface of this computer', () => {
    expect(surfaceNoteFor('files', { node: 'nod_a', projectId: 'nod_a:p' }, 'Studio')).toBeUndefined()
    expect(surfaceNoteFor('git', { node: 'nod_a' }, 'Studio')).toBeUndefined()
    expect(surfaceNoteFor('terminal', { node: 'nod_a' }, 'Studio')).toBeUndefined()
    expect(surfaceNoteFor('browser', { node: 'nod_a' }, 'Studio')).toBeUndefined()
    expect(surfaceNoteFor('files', {}, 'Studio')).toBeUndefined()
    expect(surfaceNoteFor('files', undefined, 'Studio')).toBeUndefined()
  })

  describe('as mounted', () => {
    const initial = useAppStore.getInitialState()
    const seed = (state: Partial<ReturnType<typeof useAppStore.getState>>) => { useAppStore.setState(state); Object.assign(initial, state) }
    afterEach(() => seed({ activeThreadId: null, threads: [], mainView: 'files' }))
    const thread = (patch: Partial<Thread>) => ({ id: 't', name: 'T', createdAt: '', updatedAt: '', ...patch }) as Thread

    it('covers Files for a thread of another computer with no project, and not for a local one', () => {
      seed({ activeThreadId: 'nod_a:t', mainView: 'files', threads: [thread({ id: 'nod_a:t', node: 'nod_a' } as Partial<Thread>)] })
      expect(html(createElement(ComputerSurfaceNote))).toContain('This thread has no folder on Another computer')
      seed({ activeThreadId: 't', threads: [thread({})] })
      expect(html(createElement(ComputerSurfaceNote))).toBe('')
    })
  })
})

describe('opening the thread folder in an editor', () => {
  it('keeps the editor button for a thread of another computer and says what is missing, with no "on <computer>" button', () => {
    const code = { id: 'vscode', label: 'VS Code', kind: 'editor', remote: true } as const
    const item = html(createElement(OpenInEditorView, {
      path: 'Studio',
      editors: [code],
      lastId: null,
      onOpen: async () => {},
      blocked: { message: noRouteHelp(code, 'Studio').message, action: { label: 'Set up…', onClick: () => {} } }
    }))
    expect(item).toContain('Open in VS Code')
    expect(item).not.toContain('Open in editor on')
    expect(item).toContain('No connection to Studio')
    expect(item).toContain('Set up…')
  })
})

describe('a computer that is away', () => {
  it('is told apart from other failures by its code: offline, still connecting, or cut off for its version', () => {
    expect(isComputerOffline({ code: 'computer_offline', message: 'x' })).toBe(true)
    expect(isComputerOffline({ code: 'computer_connecting', message: 'x' })).toBe(true)
    expect(isComputerOffline({ code: 'computer_needs_update', message: 'x' })).toBe(true)
    expect(isComputerOffline({ code: 'computer_forbidden', message: 'Computer B refused this device.' })).toBe(false)
    expect(isComputerOffline(undefined)).toBe(false)
  })
})

describe('the computer a project is on', () => {
  it('is named "On <computer>", not "Runs on", and keeps the offline wording', () => {
    expect(computerBadgeTitle('Studio', 'online', 'Offline', 'project')).toBe('On Studio')
    expect(computerBadgeTitle('Studio', 'offline', 'Offline · last seen 5m ago', 'project')).toBe('On Studio · Offline · last seen 5m ago')
    expect(computerBadgeTitle('Studio', 'online')).toBe('Runs on Studio')
    const row = html(createElement(ThreadComputerBadge, { thread: { node: 'nod_unknown' }, withName: true, of: 'project' }))
    expect(row).toContain('title="On Another computer"')
    expect(row).toContain('computer-badge-name">Another computer<')
  })
})
