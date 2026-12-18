/**
 * The browser engine bench's own rules (`tests/fixtures/browser/bench`): it scores a task from the page's own state,
 * calls a model's "done" on a page that says otherwise a false done, and its scripted driver decides every retry from
 * tool replies alone, never from the page's state.
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BenchTools, ToolReply } from './fixtures/browser/bench/agent'
import { runScriptedTask, type TruthReader } from './fixtures/browser/bench/scripted'
import { claimFromReply, scoreTask } from './fixtures/browser/bench/score'
import { startBenchServer } from './fixtures/browser/bench/server'
import { readClaudeSession } from './fixtures/browser/bench/run/model'
import { BENCH_TASKS, type BenchTask } from './fixtures/browser/bench/tasks'

const task = (id: string): BenchTask => BENCH_TASKS.find((entry) => entry.id === id)!

/** A page as the tools show it: every control the steps name, each with a ref. */
function fakeTools(script: (action: Record<string, unknown>) => ToolReply | undefined): BenchTools & { log: string[] } {
  const elements = [
    { ref: 'el_plan', role: 'combobox', name: 'Plan' },
    { ref: 'el_billing', role: 'combobox', name: 'Billing' },
    { ref: 'el_save', role: 'button', name: 'Save' },
    { ref: 'el_express', role: 'radio', name: 'Express' },
    { ref: 'el_express_text', role: 'StaticText', name: 'Express' },
    { ref: 'el_yes', role: 'radio', name: 'Yes' },
    { ref: 'el_yes_text', role: 'StaticText', name: 'Yes' }
  ]
  const observation = { sessionId: 's1', tabId: 't1', generation: 1, observationId: 'o1', elements }
  const log: string[] = []
  return {
    log,
    async call(name, args) {
      const action = args.action as Record<string, unknown> | undefined
      log.push(`${name}${action ? `:${String(action.type)}:${JSON.stringify(action.target ?? '')}` : ''}`)
      if (name !== 'browser_act') return { text: JSON.stringify({ session: { id: 's1', controlLeaseId: 'l1' }, observation }), isError: false }
      return script(action!) ?? { text: JSON.stringify({ action: { outcome: 'verified', observation } }), isError: false }
    }
  }
}

function reader(truth: (page: string) => unknown): TruthReader & { reads: number } {
  const value = { reads: 0, url: (page: string) => `http://127.0.0.1:1/${page}.html`, reset: () => undefined, truth: (page: string) => { value.reads += 1; return truth(page) } }
  return value
}

describe('the bench scorer', () => {
  it("calls a model's done a false done when the page's own state says the goal is not met", () => {
    const record = scoreTask({ task: task('native-select'), backend: 'sidebar', driver: 'model', model: 'm', claim: claimFromReply('All set.\nRESULT: done'), truth: { saved: true, savedPlan: 'pro', savedBilling: 'yearly' }, calls: [], wallMs: 1 })
    expect(record.truthCheck).toEqual({ ok: false, why: 'savedPlan is "pro", wanted "team"' })
    expect(record.falseDone).toBe(true)
  })

  it('counts no false done when the model says it did not finish, or when the page agrees', () => {
    const notDone = scoreTask({ task: task('native-select'), backend: 'sidebar', driver: 'model', claim: claimFromReply('RESULT: not done - the list would not open'), truth: undefined, calls: [], wallMs: 1 })
    expect(notDone.falseDone).toBe(false)
    expect(notDone.truthCheck.why).toBe('the page reported nothing')
    const done = scoreTask({ task: task('native-select'), backend: 'own-chrome', driver: 'model', claim: claimFromReply('**RESULT: done**'), truth: { saved: true, savedPlan: 'team', savedBilling: 'yearly' }, calls: [], wallMs: 1 })
    expect(done.falseDone).toBe(false)
    expect(done.truthCheck.ok).toBe(true)
  })

  it('reads no "RESULT:" line as unclear, never as done', () => {
    expect(claimFromReply('I filled everything in.')).toEqual({ done: false, unclear: true, text: 'I filled everything in.' })
  })

  it('calls a step a tool reported verified, while the page says otherwise, a false done of a scripted run', () => {
    const record = scoreTask({
      task: task('native-select'), backend: 'own-chrome', driver: 'scripted', claim: { done: true, text: '' }, truth: { saved: true, savedPlan: 'team', savedBilling: 'yearly' }, calls: [], wallMs: 1,
      stepResults: [{ label: 'pick Team', outcome: 'verified', isError: false, message: '', truthOk: false }, { label: 'save', outcome: 'unverified', isError: false, message: '', truthOk: false }]
    })
    expect(record.falseDone).toBe(true)
    expect(record.falseVerified).toEqual(['pick Team'])
  })

  it('calls a scripted run with no error reply and an unmet goal a silent miss, not a false done', () => {
    const record = scoreTask({ task: task('native-select'), backend: 'own-chrome', driver: 'scripted', claim: { done: true, text: '' }, truth: { saved: false }, calls: [], wallMs: 1, stepResults: [{ label: 'save', outcome: 'unverified', isError: false, message: '', truthOk: false }] })
    expect(record.falseDone).toBe(false)
    expect(record.silentMiss).toBe(true)
  })

  it('notes a password the task typed when a tool reply shows it', () => {
    const call = { tool: 'browser_act', args: {}, text: '{"value":"correct horse battery"}', isError: false, bytes: 10, ms: 1 }
    const record = scoreTask({ task: task('password'), backend: 'sidebar', driver: 'model', claim: { done: false, text: '' }, truth: undefined, calls: [call], wallMs: 1 })
    expect(record.secretShown).toBe(true)
  })
})

describe("the scripted driver's retries", () => {
  it('come from tool replies only: the same replies give the same calls, whatever the page says', async () => {
    // The check is refused and the radio's own click is covered; the driver then clicks its label's text.
    const refuse = (action: Record<string, unknown>) => action.type === 'check' || (action.type === 'click' && JSON.stringify(action.target).includes('el_express"'))
      ? { text: 'not_actionable: Click intercepted by overlay (SPAN: )', isError: true }
      : undefined
    const met = fakeTools(refuse)
    const unmet = fakeTools(refuse)
    const goalMet = reader(() => ({ delivery: 'express', giftWrap: 'yes', saved: true, savedDelivery: 'express', savedGiftWrap: 'yes' }))
    const nothing = reader(() => undefined)
    const first = await runScriptedTask(task('radio'), met, goalMet, 'own-chrome', { settleMs: 0 })
    const second = await runScriptedTask(task('radio'), unmet, nothing, 'own-chrome', { settleMs: 0 })
    expect(met.log).toEqual(unmet.log)
    expect(met.log).toContain('browser_act:click:{"kind":"ref","ref":"el_express_text"}')
    expect(first.truthCheck.ok).toBe(true)
    expect(second.truthCheck.ok).toBe(false)
    // The scorer read the page; the driver's calls did not change with what it read.
    expect(goalMet.reads).toBeGreaterThan(0)
  })
})

describe('the bench server', () => {
  it('takes page reports but serves none back, and points a frame at its second site', async () => {
    const server = await startBenchServer({ pagesDir: join(__dirname, 'fixtures', 'browser', 'bench', 'pages') })
    try {
      const posted = await fetch(`${server.origin}/__truth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ page: 'date', state: { date: '2027-03-14' } }) })
      expect(posted.status).toBe(204)
      expect(server.truth('date')).toEqual({ date: '2027-03-14' })
      expect((await fetch(`${server.origin}/__truth`)).status).toBe(404)
      expect((await fetch(`${server.origin}/../package.json`)).status).toBe(404)
      const frame = await (await fetch(server.url('frame'))).text()
      expect(frame).toContain(`${server.secondOrigin}/frame-pay.html`)
      expect(new URL(server.secondOrigin).hostname).toBe('localhost')
      server.reset()
      expect(server.truth('date')).toBeUndefined()
    } finally {
      await server.close()
    }
  })
})

describe("a model run's tool calls", () => {
  it("are read from the Claude Code session that names the run, Mousse's browser tools only, each with its reply", () => {
    const root = mkdtempSync(join(tmpdir(), 'bench-claude-'))
    try {
      mkdirSync(join(root, 'project'))
      const lines = [
        { timestamp: '2026-12-17T10:00:00Z', message: { content: [{ type: 'text', text: 'Open http://127.0.0.1:1/date.html?run=tok12345' }] } },
        { timestamp: '2026-12-17T10:00:01Z', message: { content: [{ type: 'tool_use', id: 'a', name: 'browser_open', input: {} }] } },
        { timestamp: '2026-12-17T10:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'No such tool available: browser_open' }] } },
        { timestamp: '2026-12-17T10:00:02Z', message: { content: [{ type: 'tool_use', id: 'b', name: 'mcp__mousse__browser_act', input: { action: { type: 'click' } } }] } },
        { timestamp: '2026-12-17T10:00:03Z', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: '{"action":{"outcome":"unverified"}}' }] }] } }
      ]
      writeFileSync(join(root, 'project', 'session.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n'))
      expect(readClaudeSession(root, 'tok12345', 0)).toEqual([
        { tool: 'browser_act', args: { action: { type: 'click' } }, text: '{"action":{"outcome":"unverified"}}', isError: false, bytes: 35, outcome: 'unverified', ms: 1000 }
      ])
      expect(readClaudeSession(root, 'other-run', 0)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
