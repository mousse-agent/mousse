import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ThreadRunsOn } from '../../src/shared/types'

vi.mock('../../src/renderer/lib/openThread', () => ({ openThread: vi.fn() }))
import { RemoteSubagentNotice } from '../../src/renderer/components/RemoteSubagentNotice'

const shown = (runsOn: ThreadRunsOn, threadId = 't0') => renderToStaticMarkup(createElement(RemoteSubagentNotice, { threadId, runsOn })).replace(/<[^>]+>/g, '')

describe('the line above the composer of a subagent on another computer', () => {
  const on: ThreadRunsOn = { node: 'n1', computerName: 'Laptop', ref: 'n1:t1' }

  it('says the stricter mode that computer\'s limit gave it, and where that is changed', () => {
    expect(shown({ ...on, modeLimit: { asked: 'full', mode: 'accept_edits' } }))
      .toContain('It runs in Auto-accept edits, not Full access: the most Laptop lets this computer use. You can change that on Laptop, in Settings → Devices.')
  })

  it('names the computer that started it, when its thread is of another computer\'s list', () => {
    const modeLimit = { asked: 'full', mode: 'accept_edits' } as const
    const elsewhere = `nod_${'a'.repeat(26)}:t0`
    const others = shown({ ...on, modeLimit }, elsewhere)
    expect(others).toContain('the most Laptop lets the computer that started it use. You can change that on Laptop, in Settings → Devices.')
    const here = shown({ ...on, ref: 't1', local: true, modeLimit }, elsewhere)
    expect(here).toContain('the most this computer lets the computer that started it use. You can change that in Settings → Devices.')
  })

  it('says nothing about a mode when it got what was asked', () => {
    expect(shown(on)).toBe('This subagent runs on Laptop. Open its thread there to follow it or write to it.')
  })
})
