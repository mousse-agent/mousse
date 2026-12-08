/**
 * What a model sends and gets back through the browser tools: role-only find, observation paging, capabilities that
 * follow the turn's vision, one generation per answer, and a screenshot without a repeated element dump.
 */
import { mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserSessionManager } from '../src/mms/browser/automation/BrowserSessionManager'
import { BrowserToolDispatcher } from '../src/mms/browser/automation/BrowserToolDispatcher'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { dispatchBrowserTool } from '../src/mms/orchestrator/browser/dispatch'
import { getBrowserToolDefinitions } from '../src/mms/orchestrator/browser/tools'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext, type BrowserToolOutput } from '../src/shared/browser/automation'
import type { BrowserRuntimePort } from '../src/shared/browser/runtime'
import type { BrowserObservation } from '../src/shared/browser/types'
import { validateAttachedBrowserWorkerRequest } from '../src/mms/protocol/connectionCommandValidate'
import { refusalArgumentsLine } from '../src/mms/run/mcp/appTools/registry'

const PROFILE_ID = '10000000-0000-4000-8000-000000000001'
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const policy = new ExecutionPolicyService().snapshot(PROFILE_ID, {
  allowedTools: [...BROWSER_AUTOMATION_TOOLS],
  allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract', 'browser.task'],
  allowedEffects: ['read', 'write', 'external'],
  maxToolCalls: 100,
  maxElapsedMs: 60_000
})
const context = (vision: boolean): BrowserToolContext => ({
  execution: { profileId: PROFILE_ID, threadId: 'thread-1', turnId: 'turn-1', actor: { kind: 'main' }, policySnapshotId: policy.id, source: 'cli', cancellationId: 'turn-1' },
  policy,
  vision
})

function observationAt(generation: number, elements = 3): BrowserObservation {
  return {
    sessionId: 'session-1', tabId: 'tab-1', generation, observationId: `obs-${generation}`, documentId: 'doc-1',
    capturedAt: new Date(Date.now() + generation).toISOString(), url: 'http://127.0.0.1/', title: 'Fixture',
    viewport: { cssWidth: 800, cssHeight: 600, deviceScaleFactor: 1, scrollX: 0, scrollY: 0 },
    tabs: [{ id: 'tab-1', title: 'Fixture', url: 'http://127.0.0.1/' }],
    elements: Array.from({ length: elements }, (_, index) => ({ ref: `el_${index}`, role: 'button', name: `Button ${index}` })) as never,
    truncated: false, warnings: [], provenance: 'untrusted-page'
  }
}

/** A session manager over a scripted worker that records every call it gets. */
async function scripted(answers: { observe?: () => unknown; find?: () => unknown } = {}) {
  const profileRoot = await mkdtemp(join(tmpdir(), 'mousse-browser-contracts-'))
  roots.push(profileRoot)
  mkdirSync(join(profileRoot, 'browser'))
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const now = new Date().toISOString()
  const broker = {
    call: async (request: { id: string; method: string; profileId: string; params: Record<string, unknown> }) => {
      calls.push({ method: request.method, params: request.params })
      const result = request.method === 'session.open'
        ? { session: { id: 'session-1', profileId: request.profileId, threadId: request.params.threadId, persistent: false, backend: 'managed-chromium', browserVersion: 'fixture', generation: 1, lifecycle: 'ready', createdAt: now, updatedAt: now } }
        : request.method === 'find' ? (answers.find?.() ?? { observationId: 'obs-f', elements: [], truncated: false })
          : (answers.observe?.() ?? observationAt(1))
      return { version: 1 as const, id: request.id, ok: true as const, result }
    }
  }
  const manager = new BrowserSessionManager({ profileId: PROFILE_ID, profileRoot, broker: broker as never })
  return { manager, tools: new BrowserToolDispatcher({ sessions: manager }), calls }
}

describe('browser tool arguments', () => {
  it('browser_find runs on role alone, query alone, or both; neither is refused by name', async () => {
    const { tools, calls } = await scripted({ find: () => ({ observationId: 'obs-f', elements: [{ ref: 'el_1' }], truncated: true }) })
    await tools.invoke('browser_open', {}, context(false))
    const byRole = await tools.invoke('browser_find', { sessionId: 'session-1', tabId: 'tab-1', role: 'button' }, context(false))
    expect(byRole).toMatchObject({ ok: true, value: { observationId: 'obs-f', matches: [{ ref: 'el_1' }], truncated: true } })
    expect(calls.at(-1)).toEqual({ method: 'find', params: { sessionId: 'session-1', tabId: 'tab-1', role: 'button' } })
    await tools.invoke('browser_find', { sessionId: 'session-1', tabId: 'tab-1', query: 'Save' }, context(false))
    expect(calls.at(-1)!.params).toEqual({ sessionId: 'session-1', tabId: 'tab-1', text: 'Save' })
    const before = calls.length
    const neither = await tools.invoke('browser_find', { sessionId: 'session-1', tabId: 'tab-1' }, context(false))
    expect(neither).toMatchObject({ ok: false, error: { code: 'invalid_action', message: expect.stringMatching(/query or role/) } })
    expect(calls).toHaveLength(before)
    expect(getBrowserToolDefinitions().find((tool) => tool.name === 'browser_find')!.parameters.required).toEqual(['sessionId', 'tabId'])
  })

  it('browser_observe forwards continuation and visibleOnly to the worker', async () => {
    const { tools, calls } = await scripted()
    await tools.invoke('browser_open', {}, context(false))
    await tools.invoke('browser_observe', { sessionId: 'session-1', continuation: '200', visibleOnly: false }, context(false))
    expect(calls.at(-1)).toEqual({ method: 'observe', params: { sessionId: 'session-1', continuation: '200', visibleOnly: false } })
    const properties = getBrowserToolDefinitions().find((tool) => tool.name === 'browser_observe')!.parameters.properties as Record<string, unknown>
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(['continuation', 'visibleOnly']))
  })

  it('names the argument it refuses', async () => {
    const { tools } = await scripted()
    await tools.invoke('browser_open', {}, context(false))
    const rows: Array<[string, Record<string, unknown>, RegExp]> = [
      ['browser_observe', { sessionId: 'session-1', visibleOnly: 'no' }, /visibleOnly/],
      ['browser_observe', { sessionId: 'session-1', maxElements: 'all' }, /maxElements/],
      ['browser_find', { sessionId: 'session-1', tabId: '', role: 'button' }, /tabId/],
      ['browser_tabs', { sessionId: 'session-1', operation: 'open' }, /operation: expected one of/],
      ['browser_tabs', { sessionId: 'session-1', action: 'list' }, /operation .*not action/],
      ['browser_act', { sessionId: 'session-1', tabId: 'tab-1', generation: 0, observationId: 'o', controlLeaseId: 'l', action: { type: 'back' } }, /generation/]
    ]
    for (const [name, args, message] of rows) {
      const result = await tools.invoke(name as never, args, context(false))
      expect(result, name).toMatchObject({ ok: false, error: { code: 'invalid_action', message: expect.stringMatching(message) } })
    }
  })
})

describe('browser session answers', () => {
  it('capabilities.screenshots follows the vision of the turn asking, not the one that opened the session', async () => {
    const { manager } = await scripted()
    const opened = await manager.open(context(false), {})
    expect(opened.capabilities?.screenshots).toBe(false)
    const seeing = await manager.observe(context(true), { sessionId: 'session-1' })
    expect(seeing.session?.capabilities?.screenshots).toBe(true)
    const blind = await manager.observe(context(false), { sessionId: 'session-1' })
    expect(blind.session?.capabilities?.screenshots).toBe(false)
  })

  it('an observation that moves the generation reports the same generation on its session', async () => {
    let generation = 1
    const { manager } = await scripted({ observe: () => observationAt(generation) })
    await manager.open(context(false), {})
    generation = 4
    const answer = await manager.observe(context(false), { sessionId: 'session-1' })
    expect(answer.observation?.generation).toBe(4)
    expect(answer.session?.generation).toBe(4)
  })
})

describe('browser screenshot answer', () => {
  const binding = (vision: boolean) => ({ execution: context(vision).execution, policy, mode: 'structured' as const, vision })
  const port = (output: BrowserToolOutput): BrowserRuntimePort => ({
    resolveTarget: () => ({ backend: 'managed-chromium' }),
    dispatch: async () => output,
    readScreenshot: async () => ({ data: 'iVBORw0KGgo=', mimeType: 'image/png' })
  })
  const shot = { ...observationAt(2, 40), screenshot: { artifactId: 'shot-1', pixelWidth: 2, pixelHeight: 2 } } as BrowserObservation

  it('keeps the identifiers and leaves the element dump out unless maxElements asks for it', async () => {
    const compact = await dispatchBrowserTool({ port: port({ observation: shot }), binding: binding(true), name: 'browser_screenshot', args: { sessionId: 'session-1' } })
    expect(compact.image).toEqual({ data: 'iVBORw0KGgo=', mimeType: 'image/png' })
    const body = JSON.parse(compact.text) as { untrusted: boolean; provenance: string; observation: Record<string, unknown> }
    expect(body).toMatchObject({ untrusted: true, provenance: 'untrusted-page' })
    expect(body.observation).toMatchObject({ sessionId: 'session-1', tabId: 'tab-1', generation: 2, observationId: 'obs-2', documentId: 'doc-1', url: 'http://127.0.0.1/', title: 'Fixture', provenance: 'untrusted-page', screenshot: { artifactId: 'shot-1' } })
    expect(body.observation.viewport).toBeDefined()
    expect(body.observation.tabs).toBeDefined()
    expect(body.observation.elements).toBeUndefined()
    const asked = await dispatchBrowserTool({ port: port({ observation: shot }), binding: binding(true), name: 'browser_screenshot', args: { sessionId: 'session-1', maxElements: 40 } })
    expect((JSON.parse(asked.text) as { observation: { elements: unknown[] } }).observation.elements).toHaveLength(40)
  })

  it('browser_observe with includeScreenshot attaches the image only for a vision binding', async () => {
    const seeing = await dispatchBrowserTool({ port: port({ observation: shot }), binding: binding(true), name: 'browser_observe', args: { sessionId: 'session-1', includeScreenshot: true } })
    expect(seeing.image?.mimeType).toBe('image/png')
    expect((JSON.parse(seeing.text) as { observation: { elements: unknown[] } }).observation.elements).toHaveLength(40)
    const blind = await dispatchBrowserTool({ port: port({ observation: shot }), binding: binding(false), name: 'browser_observe', args: { sessionId: 'session-1', includeScreenshot: true } })
    expect(blind.image).toBeUndefined()
  })
})

describe('the in-app browser boundary', () => {
  const request = (method: string, params: Record<string, unknown>) => validateAttachedBrowserWorkerRequest({ version: 1, id: 'req-1', profileId: PROFILE_ID, method, params })

  it('passes observe paging and visibility through', () => {
    expect(request('observe', { sessionId: 'session-1', continuation: '200', visibleOnly: false }).params).toEqual({ sessionId: 'session-1', continuation: '200', visibleOnly: false })
    expect(() => request('observe', { sessionId: 'session-1', visibleOnly: 'no' })).toThrow(/visibleOnly/)
  })

  it('finds by role alone, text alone, or both, and refuses neither', () => {
    expect(request('find', { sessionId: 'session-1', tabId: 'tab-1', role: 'checkbox' }).params).toEqual({ sessionId: 'session-1', tabId: 'tab-1', role: 'checkbox' })
    expect(request('find', { sessionId: 'session-1', tabId: 'tab-1', text: 'Save' }).params).toEqual({ sessionId: 'session-1', tabId: 'tab-1', text: 'Save' })
    expect(request('find', { sessionId: 'session-1', tabId: 'tab-1', text: 'Save', role: 'button' }).params).toEqual({ sessionId: 'session-1', tabId: 'tab-1', text: 'Save', role: 'button' })
    expect(() => request('find', { sessionId: 'session-1', tabId: 'tab-1' })).toThrow(/text or role/)
  })
})

describe('argument refusal summary', () => {
  it('stays bounded for a schema with a huge enum and many fields', () => {
    const properties: Record<string, unknown> = { country: { type: 'string', enum: Array.from({ length: 500 }, (_, i) => `value-${i}`) } }
    for (let i = 0; i < 300; i += 1) properties[`field_${i}`] = { type: 'string' }
    const line = refusalArgumentsLine({ type: 'object', required: ['country'], properties } as never)
    expect(line).toMatch(/^Accepted fields: country \(required\): value-0\|.*value-7\|\.\.\. \(\+492 more\)/)
    expect(line).not.toContain('value-8|')
    expect(line).toMatch(/\.\.\.\. Read the full schema with tool_catalogue/)
    expect(line.length).toBeLessThan(1700)
  })
})
