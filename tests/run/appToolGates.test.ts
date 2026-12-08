/**
 * Call-time gates of the app tools over MCP: Settings turn dev GUI tools off for a runtime that
 * listed them earlier, a quick action asks first only when the permission mode does not allow edits, and an
 * in-process call acts only while its run is active.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DevGuiTools } from '../../src/mms/devgui/DevGuiTools'
import { QuickActionTools } from '../../src/mms/orchestrator/QuickActionTools'
import { refused } from '../../src/mms/run/mcp/appTools/refusal'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

let fx: DelegationFixture | undefined
const previousDevGui = process.env.MOUSSE_DEV_GUI_TOOLS
beforeEach(() => { process.env.MOUSSE_DEV_GUI_TOOLS = '1' })
afterEach(() => {
  fx?.dispose()
  fx = undefined
  if (previousDevGui === undefined) delete process.env.MOUSSE_DEV_GUI_TOOLS
  else process.env.MOUSSE_DEV_GUI_TOOLS = previousDevGui
})

async function setup(hostOverrides: Parameters<typeof fakeAppToolHost>[0] = {}) {
  fx = delegationFixture()
  const run = await fx.runningRun('thread-a')
  const fake = fakeAppToolHost(hostOverrides)
  const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
  const enabled = new Set<string>(['mousse_gui_status', 'mousse_gui_evaluate', 'create_quick_action'])
  turns.register(appTurn({ threadId: 'thread-a', runId: run.runId, settingsEnabled: (name) => enabled.has(name) }))
  return { run, registry, turns, enabled, ctx: (signal?: AbortSignal) => request({ threadId: 'thread-a', runId: run.runId, ...(signal ? { signal } : {}) }), ...fake }
}

describe('dev GUI tools and Settings', () => {
  it('a tool Settings turned off is refused at call time, even after a runtime listed it', async () => {
    const devGui = new DevGuiTools()
    const execute = vi.spyOn(devGui, 'execute').mockResolvedValue({ text: 'evaluated', isError: false })
    const s = await setup({ devGui })
    // Listed for the thread (the list a native client caches does not follow Settings).
    expect(s.registry.listForThread('thread-a').map((tool) => tool.name)).toEqual(expect.arrayContaining(['mousse_gui_reload', 'mousse_gui_evaluate']))
    // Initially off.
    expect(await s.registry.call('mousse_gui_reload', {}, s.ctx())).toEqual(refused('unavailable', 'Tool "mousse_gui_reload" is disabled in Settings → Skills & MCP.'))
    // On, then turned off after the runtime cached its list.
    expect(await s.registry.call('mousse_gui_evaluate', { expression: '1' }, s.ctx())).toMatchObject({ text: 'evaluated' })
    s.enabled.delete('mousse_gui_evaluate')
    expect(await s.registry.call('mousse_gui_evaluate', { expression: '1' }, s.ctx())).toEqual(refused('unavailable', 'Tool "mousse_gui_evaluate" is disabled in Settings → Skills & MCP.'))
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('create_quick_action follows the permission mode', () => {
  // Adding a button to the owner's Actions list is an edit: a mode that allows edits adds it unasked, Ask asks first.
  it.each([
    { mode: 'accept_edits' as const, answer: undefined, asked: false, created: true },
    { mode: 'full' as const, answer: undefined, asked: false, created: true },
    { mode: 'ask' as const, answer: 'allow' as const, asked: true, created: true },
    { mode: 'ask' as const, answer: 'reject' as const, asked: true, created: false }
  ])('$mode, answer $answer: asked $asked, created $created', async ({ mode, answer, asked, created }) => {
    const made: unknown[] = []
    const prompts: Array<{ prompt: string; approval: unknown }> = []
    const s = await setup({
      quickActions: new QuickActionTools((action) => made.push(action)),
      permissionModeFor: () => mode,
      askApproval: async (_threadId, questions, ask) => {
        prompts.push({ prompt: questions[0]!.prompt, approval: ask.approval })
        return { permission: answer ?? 'allow' }
      }
    })
    const outcome = await s.registry.call('create_quick_action', { label: 'Build', kind: 'bash', payload: 'npm run build' }, s.ctx())
    expect(prompts.length > 0).toBe(asked)
    if (asked) expect(prompts[0]).toMatchObject({ prompt: expect.stringContaining('$ npm run build'), approval: expect.objectContaining({ action: 'edit', permissionKey: 'mousse:quick_action' }) })
    expect(made).toHaveLength(created ? 1 : 0)
    expect(outcome.isError === true).toBe(!created)
  })
  // One that goes to the thread's project asks exactly as any other (the permission mode decides); its ask and its result
  // name the project and say it shows on every computer that has the project.
  it.each([
    { mode: 'accept_edits' as const, answer: undefined, asked: false, created: true },
    { mode: 'full' as const, answer: undefined, asked: false, created: true },
    { mode: 'ask' as const, answer: 'allow' as const, asked: true, created: true },
    { mode: 'ask' as const, answer: 'reject' as const, asked: true, created: false }
  ])("to the thread's project, $mode, answer $answer: asked $asked, created $created", async ({ mode, answer, asked, created }) => {
    const placed: Array<string | undefined> = []
    const prompts: string[] = []
    const s = await setup({
      quickActions: new QuickActionTools((_action, threadId) => { placed.push(threadId); return { project: 'web-app' } }, (threadId) => (threadId === 'thread-a' ? 'web-app' : undefined)),
      permissionModeFor: () => mode,
      askApproval: async (_threadId, questions) => {
        prompts.push(questions[0]!.prompt)
        return { permission: answer ?? 'allow' }
      }
    })
    const outcome = await s.registry.call('create_quick_action', { label: 'Build', kind: 'bash', payload: 'npm run build' }, s.ctx())
    expect(prompts.length > 0).toBe(asked)
    if (asked) {
      expect(prompts[0]).toContain('"web-app"')
      expect(prompts[0]).toContain('every computer that has this project')
      expect(prompts[0]).toContain('$ npm run build')
    }
    expect(placed).toEqual(created ? ['thread-a'] : [])
    if (created) expect(outcome.text).toMatch(/"web-app" on every computer that has this project/)
    else expect(outcome.isError).toBe(true)
  })

  it('a call abandoned before it runs creates nothing', async () => {
    const made: unknown[] = []
    const closing = new AbortController()
    closing.abort()
    const outcome = await new QuickActionTools((action) => made.push(action)).execute('create_quick_action', { label: 'Build', kind: 'bash', payload: 'npm run build' }, closing.signal)
    expect(outcome).toMatchObject({ isError: true, text: expect.stringMatching(/cancelled/) })
    expect(made).toEqual([])
  })
})

describe('a turn that fails', () => {
  it('leaves nothing of its app-tool context registered when its runtime throws', async () => {
    const { VendorAdapter, vendorDaemon } = await import('./appToolVendorFixture')
    const d = await vendorDaemon([new VendorAdapter(() => { throw new Error('runtime exploded') })])
    try {
      const registered: string[] = []
      const register = d.orch.appToolTurns.register.bind(d.orch.appToolTurns)
      vi.spyOn(d.orch.appToolTurns, 'register').mockImplementation((turn, options) => {
        registered.push(turn.runId)
        return register(turn, options)
      })
      await d.send('Go').catch(() => undefined)
      expect(registered).toHaveLength(1)
      expect(d.orch.appToolTurns.get(registered[0])).toBeUndefined()
    } finally {
      await d.dispose()
    }
  }, 60_000)

  it('leaves nothing registered when the turn throws before reaching its runtime', async () => {
    const { VendorAdapter, vendorDaemon } = await import('./appToolVendorFixture')
    const d = await vendorDaemon([new VendorAdapter(() => 'unused')])
    try {
      const orch = d.orch as unknown as { executeTurn(...args: unknown[]): Promise<unknown> }
      // The turn body registers its context, then fails on any later step.
      vi.spyOn(d.orch as never, 'executeTurnBody').mockImplementation((async () => {
        d.orch.appToolTurns.register(appTurn({ threadId: d.thread.id, runId: 'run-x' }))
        throw new Error('selection exploded')
      }) as never)
      await expect(orch.executeTurn({ content: 'Go', mode: 'agent' }, false, true, { runId: 'run-x' })).rejects.toThrow('selection exploded')
      expect(d.orch.appToolTurns.get('run-x')).toBeUndefined()
    } finally {
      await d.dispose()
    }
  }, 60_000)
})
