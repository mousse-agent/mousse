import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ThreadRunsOn } from '../../src/shared/types'

vi.mock('../../src/renderer/lib/openThread', () => ({ openThread: vi.fn() }))
import { RemoteSubagentNotice } from '../../src/renderer/components/RemoteSubagentNotice'

const shown = (runsOn: ThreadRunsOn, threadId = 't0') => renderToStaticMarkup(createElement(RemoteSubagentNotice, { threadId, runsOn })).replace(/<[^>]+>/g, '')

describe('the line above the composer of a subagent on another computer', () => {
  const on: ThreadRunsOn = { node: 'n1', computerName: 'Laptop', ref: 'n1:t1' }

  it('says where it runs', () => {
    expect(shown(on)).toBe('This subagent runs on Laptop. Open its thread there to follow it or write to it.')
  })
})
