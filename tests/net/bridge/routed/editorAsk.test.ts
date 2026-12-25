/**
 * `editor.ask`: a computer that cannot open its editor on another one asks for it. The ask changes nothing by
 * itself. A person on the owner answers it: Allow turns "Editor connections from this device" on there, Not now
 * is recorded and the same computer is told so for a while. Every ask that reaches a person, and its answer, is
 * a row of the owner's audit, and a blocked device never gets as far as asking.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EDITOR_ASK_TTL_MS, type EditorAskReply, type EditorAskView } from '../../../../src/shared/bridge/editorAsk'
import { EditorAsks } from '../../../../src/mms/bridge/routed/editorAsks'
import { cleanDeviceName } from '../../../../src/shared/bridge/editorAsk'
import { SqliteBridgeAudit } from '../../../../src/mms/net/store/audit'
import { type NodeId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { routedOwner, testClock } from './routedFixture'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo()
  await cleanup()
})

/** The owner's asks, with a clock the test moves, a notice log and the owner's real policy and audit. */
async function owner(options: { name?: string; stillAsking?: (node: NodeId) => Promise<boolean>; allow?: (node: NodeId) => Promise<void> } = {}) {
  const clock = testClock()
  const o = await routedOwner({ clock })
  const audit = new SqliteBridgeAudit(o.f.targetDb, clock)
  const asked: EditorAskView[] = []
  const changed = vi.fn()
  const asks = new EditorAsks({
    policy: o.policy,
    audit,
    clock,
    name: () => options.name ?? 'Laptop',
    onAsked: (view) => asked.push(view),
    onChanged: changed,
    ...(options.stillAsking ? { stillAsking: options.stillAsking } : {}),
    ...(options.allow ? { allow: options.allow } : {})
  })
  cleanups.push(o.policy.onChange(({ node }) => asks.accessChanged(node)), () => asks.close())
  o.f.mms.editorAsks = asks
  const node = o.f.callerNode
  const rows = () => audit.recent(100, node).filter((row) => row.method.startsWith('editor.ask'))
  const ask = async () => (await o.ok('editor.ask', {})) as unknown as EditorAskReply
  return { o, clock, audit, asks, asked, changed, node, rows, ask }
}

describe('asking', () => {
  it('reaches the owner as a routed call, asks a person once, and changes no setting', async () => {
    const { o, asked, changed, node, rows, ask, clock } = await owner({ name: 'Studio laptop' })
    expect(o.policy.get(node).editor).toBe(false)

    const first = await ask()
    expect(first).toEqual({ state: 'asked', expiresAt: clock.now() + EDITOR_ASK_TTL_MS })
    // A person is told, by the name the owner knows the device by.
    expect(asked).toEqual([
      { node, name: 'Studio laptop', at: clock.now(), expiresAt: clock.now() + EDITOR_ASK_TTL_MS }
    ])
    expect(changed).toHaveBeenCalledTimes(1)
    // The ask is not the grant.
    expect(o.policy.get(node).editor).toBe(false)
    expect(rows().map((row) => [row.method, row.outcome, row.kind])).toEqual([
      ['editor.ask', 'asked', 'change']
    ])

    // Asking again while the first waits is answered, and bothers nobody.
    expect(await ask()).toEqual({ state: 'pending', expiresAt: first.state === 'asked' ? first.expiresAt : -1 })
    expect(asked).toHaveLength(1)
    expect(rows()).toHaveLength(1)
  })
})

describe('answering', () => {
  it('Allow turns the switch on, ends the ask and writes the answer to the audit', async () => {
    const { o, asks, node, ask, rows, changed } = await owner()
    await ask()
    changed.mockClear()
    expect(asks.pending().map((view) => view.node)).toEqual([node])

    expect(await asks.answer(node, true)).toEqual({ ok: true, allowed: true })
    expect(o.policy.get(node).editor).toBe(true)
    expect(asks.pending()).toEqual([])
    expect(changed).toHaveBeenCalled()
    expect(rows().map((row) => [row.method, row.outcome, row.kind]).sort()).toEqual([
      ['editor.ask', 'asked', 'change'],
      ['editor.ask.allowed', 'ok', 'change']
    ])
    // Nothing else changed: terminals and the permission ceiling stay as they were.
    expect(o.policy.get(node)).toMatchObject({ terminal: false, blocked: false })
    // The switch is on now, so the next ask has nothing to ask.
    expect(await ask()).toEqual({ state: 'already_on' })
    // An answer is given once.
    expect(await asks.answer(node, true)).toEqual({ ok: false, reason: 'expired' })
  })
})

describe('answering when things changed', () => {
  it('Allow is refused for a device that is no longer on the roster with Works on threads, and turns nothing on', async () => {
    let still = true
    const { o, asks, node, ask, rows } = await owner({ stillAsking: async () => still })
    await ask()
    // Revoked, or its grant taken away, while the question was on screen.
    still = false
    expect(await asks.answer(node, true)).toEqual({ ok: false, reason: 'expired' })
    expect(o.policy.get(node).editor).toBe(false)
    expect(asks.pending()).toEqual([])
    expect(rows().map((row) => row.method)).not.toContain('editor.ask.allowed')
  })
})

describe('a name is safe to show', () => {
  it('drops control and direction characters, cuts a long name, and keeps an ordinary one', () => {
    expect(cleanDeviceName('Studio laptop')).toBe('Studio laptop')
    expect(cleanDeviceName('Studio\nlaptop\u202eevil\u200b')).toBe('Studio laptop evil')
    expect(cleanDeviceName('  \u0000\u202e  ')).toBe('Another computer')
    expect(cleanDeviceName('')).toBe('Another computer')
    const long = cleanDeviceName('x'.repeat(300))
    expect([...long]).toHaveLength(64)
    expect(long.endsWith('…')).toBe(true)
  })
})

// ------------------------------------------------------------------------------------------------
// The checks every routed call goes through before a handler runs, with the real row's registration.
// ------------------------------------------------------------------------------------------------
