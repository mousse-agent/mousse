import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DeviceActivityView, type DeviceActivityViewProps } from '../../src/renderer/components/devices/DeviceActivityRows'
import { turnSendersFrom } from '../../src/renderer/hooks/useTurnSenders'
import { showsActivity } from '../../src/renderer/lib/deviceActivity'
import type { Device } from '../../src/renderer/lib/netDevices'
import type { DeviceActivity, DeviceRuleView } from '../../src/shared/bridge/deviceActivity'
import type { ChatMessage } from '../../src/shared/types'

const NOW = Date.UTC(2026, 9, 28, 12, 0, 0)
const NODE = 'nod_build' as DeviceActivity['node']

const rule = (patch: Partial<DeviceRuleView['rule']> = {}, view: Partial<DeviceRuleView> = {}): DeviceRuleView => ({
  threadId: 'thread-1',
  threadName: 'Fix the build',
  rule: { id: 'fp-1', permissionKey: 'bash', action: 'command', summary: 'npm run build', grantedUnder: 'full', active: true, createdAt: '2026-10-28T10:00:00Z', ...patch },
  ...view
})

const activity = (patch: Partial<DeviceActivity> = {}): DeviceActivity => ({
  node: NODE,
  since: NOW - 7 * 86_400_000,
  counts: [
    { method: 'orchestrator.send', count: 3 },
    { method: 'orchestrator.answerQuestions', count: 2 },
    { method: 'git.push', count: 1 },
    { method: 'pty.create', count: 1 },
    { method: 'thread.first_use', count: 1 }
  ],
  uncertain: 0,
  refused: 0,
  entries: [
    { at: NOW - 5 * 60_000, method: 'git.push', kind: 'change', outcome: 'ok', thread: { id: 'thread-1', name: 'Fix the build' } },
    { at: NOW - 3_600_000, method: 'files.write', kind: 'refused', outcome: 'thread_not_found', thread: { id: 'gone', name: null } },
    { at: NOW - 2 * 3_600_000, method: 'projects.open', kind: 'change', outcome: 'ok', project: { name: 'docs-site' } },
    { at: NOW - 3 * 3_600_000, method: 'pty.first_open', kind: 'change', outcome: 'first_terminal', thread: { id: 'thread-1', name: 'Fix the build' } }
  ],
  reads: { calls: 120, bytes: 3_500_000, hours: [] },
  rules: [rule()],
  ...patch
})

const view = (patch: Partial<DeviceActivityViewProps> = {}) =>
  renderToStaticMarkup(createElement(DeviceActivityView, {
    name: 'Build Mac', activity: activity(), now: NOW, open: true, busy: false, blocked: false,
    onToggle: () => undefined, onOpenThread: () => undefined, onClearRule: () => undefined, onClearAll: () => undefined,
    onLimits: () => undefined, onBlock: () => undefined, ...patch
  }))

describe('which devices get an Activity row', () => {
  const computer = (patch: Partial<Device> = {}): Pick<Device, 'kind' | 'policy' | 'caps'> => ({
    kind: 'computer', caps: ['read', 'chat', 'write', 'settings'], policy: { blocked: false, maxPermissionMode: 'accept_edits', terminal: false, editor: false }, ...patch
  })
  const quiet = activity({ entries: [], rules: [], counts: [] })

  it('leaves out a phone, a daemon that cannot say, and a daemon that predates limits', () => {
    expect(showsActivity(computer({ kind: 'phone' }), activity())).toBe(false)
    expect(showsActivity(computer(), undefined)).toBe(false)
    expect(showsActivity(computer({ policy: undefined }), activity())).toBe(false)
  })
})

describe('turns sent from another computer are marked in the transcript', () => {
  const message = (patch: Partial<ChatMessage>): ChatMessage => ({ id: 'm', role: 'user', content: 'hello', timestamp: '2026-10-28T10:00:00Z', ...patch })
  const senders = turnSendersFrom({ runs: { 'run-1': { node: NODE, name: 'Build Mac' } } })

  it('reads an unexpected answer as no senders', () => {
    expect(turnSendersFrom(undefined)).toEqual({})
    expect(turnSendersFrom({ runs: { x: { node: NODE, name: '' }, y: null as never } })).toEqual({})
  })
})
