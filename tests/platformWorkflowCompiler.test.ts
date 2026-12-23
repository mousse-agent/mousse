import { describe, expect, it } from 'vitest'
import { type WorkflowManifest } from '../src/shared/workflows'
import { compileWorkflow } from '../src/mms/workflows/compiler/compileWorkflow'
import { AgentBrowser } from '../src/mms/browser/AgentBrowser'
import { BrowserHostTransport } from '../src/mms/browser/BrowserHostTransport'
import { MmsWorkflowBrowser } from '../src/mms/platform/MmsWorkflowBrowser'
import type { BrowserHostLiveTab } from '../src/shared/browserHostTransport'

function codes(source: unknown): string[] {
  return compileWorkflow(source).diagnostics.map((item) => item.code)
}

describe('workflow compiler', () => {
  it('rejects malformed and remote schemas', () => {
    const manifest = createStartEnd('schema')
    manifest.inputSchema = {
      type: 'object',
      pattern: '^(a+)+$',
      $ref: 'https://example.invalid/schema.json'
    } as never
    const compiled = compileWorkflow(manifest)
    expect(compiled.diagnostics.some((d) => d.code === 'REMOTE_SCHEMA_REF')).toBe(true)
    expect(
      compiled.diagnostics.some((d) => d.code === 'INVALID_SCHEMA' || d.code === 'RESTRICTED_SCHEMA_KEYWORD')
    ).toBe(true)
    expect(compiled.runnable).toBe(false)
  })

  it('rejects prototype keys in schemas', () => {
    const manifest = createStartEnd('proto')
    manifest.inputSchema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}')
    expect(codes(manifest)).toContain('PROTOTYPE_KEY')
  })

  it('preserves unsupported node types and marks the graph not runnable', () => {
    const manifest = createStartEnd('unsupported')
    manifest.nodes.splice(1, 0, {
      id: 'future',
      type: 'quantum-oracle',
      version: 9,
      config: { mystery: true }
    })
    manifest.edges = [
      { from: 'start', port: 'next', to: 'future' },
      { from: 'future', port: 'success', to: 'end' }
    ]
    const compiled = compileWorkflow(manifest)
    expect(compiled.unsupportedNodeTypes).toContain('quantum-oracle')
    expect(compiled.runnable).toBe(false)
    const preserved = compiled.graph.nodes.find((node) => node.id === 'future')
    expect(preserved?.sourcePreserved).toBe(true)
    expect(preserved?.config).toEqual({ mystery: true })
  })

  it('rejects invalid script workingDirectory and requires workspace.read for thread-workspace', () => {
    const invalid = createStartEnd('wd-invalid')
    invalid.permissions = { capabilities: ['script.trusted-local'] }
    invalid.nodes.splice(1, 0, {
      id: 'script',
      type: 'script',
      version: 1,
      config: { runtime: 'node', file: 'scripts/run.mjs', executionMode: 'trusted-local', workingDirectory: 'primary-checkout' }
    })
    invalid.edges = [
      { from: 'start', port: 'next', to: 'script' },
      { from: 'script', port: 'success', to: 'end' }
    ]
    expect(codes(invalid)).toContain('INVALID_NODE_CONFIG')

    const missing = createStartEnd('wd-missing-cap')
    missing.permissions = { capabilities: ['script.trusted-local'] }
    missing.nodes.splice(1, 0, {
      id: 'script',
      type: 'script',
      version: 1,
      config: { runtime: 'node', file: 'scripts/run.mjs', executionMode: 'trusted-local', workingDirectory: 'thread-workspace' }
    })
    missing.edges = [
      { from: 'start', port: 'next', to: 'script' },
      { from: 'script', port: 'success', to: 'end' }
    ]
    expect(codes(missing)).toContain('MISSING_CAPABILITY')

    const ok = createStartEnd('wd-ok')
    ok.permissions = { capabilities: ['script.trusted-local', 'workspace.read'] }
    ok.nodes.splice(1, 0, {
      id: 'script',
      type: 'script',
      version: 1,
      config: { runtime: 'node', file: 'scripts/run.mjs', executionMode: 'trusted-local', workingDirectory: 'thread-workspace' }
    })
    ok.edges = [
      { from: 'start', port: 'next', to: 'script' },
      { from: 'script', port: 'success', to: 'end' }
    ]
    expect(compileWorkflow(ok).diagnostics.filter((item) => item.severity === 'error')).toEqual([])
    expect(compileWorkflow(ok).graph.nodes.find((node) => node.id === 'script')?.requiredCapabilities).toEqual(
      expect.arrayContaining(['script.trusted-local', 'workspace.read'])
    )
  })

  it('refuses unsupported workflow browser nodes at compile time and accepts native ones', () => {
    const withNode = (type: string, config: Record<string, unknown>, capabilities: string[]) => {
      const manifest = createStartEnd(`browser-${type}`)
      manifest.permissions = { capabilities }
      manifest.nodes.splice(1, 0, { id: 'b', type, version: 1, config })
      manifest.edges = [
        { from: 'start', port: 'next', to: 'b' },
        { from: 'b', port: 'success', to: 'end' }
      ]
      return compileWorkflow(manifest)
    }

    const extract = withNode('browser-extract', { schema: { type: 'object' } }, ['browser.extract'])
    expect(extract.runnable).toBe(false)
    expect(extract.diagnostics.some((d) => /browser-extract.*not supported/i.test(d.message))).toBe(true)

    const task = withNode('browser-task', { goal: 'buy milk' }, ['browser.task'])
    expect(task.runnable).toBe(false)
    expect(task.diagnostics.some((d) => /browser-task.*not supported/i.test(d.message))).toBe(true)

    const semanticAction = withNode('browser-action', { action: 'fill' }, ['browser.action'])
    expect(semanticAction.runnable).toBe(false)
    expect(semanticAction.diagnostics.some((d) => /click, scroll, type, or key/i.test(d.message))).toBe(true)

    for (const [type, config, cap] of [
      ['browser-session', { url: 'https://example.com' }, 'browser.session'],
      ['browser-observe', {}, 'browser.observe'],
      ['browser-action', { action: 'click' }, 'browser.action']
    ] as const) {
      const ok = withNode(type, config, [cap])
      expect(ok.diagnostics.filter((d) => d.severity === 'error')).toEqual([])
      expect(ok.runnable).toBe(true)
    }
  })

  it('runs browser-session, browser-observe, and browser-action over AgentBrowser', async () => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
    const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => ({ id }) })
    const tabs: BrowserHostLiveTab[] = []
    const inputs: unknown[] = []
    const lifetime = new AbortController()
    const attached = transport.attach({
      connectionId: 'main',
      profileId: 'p1',
      profileEpoch: 1,
      lifetime: lifetime.signal,
      emit: async (message) => {
        if (message.kind !== 'request') return
        const ok = (result: unknown) => transport.respond('main', 'p1', 1, {
          hostSessionId: attached.hostSessionId, requestId: message.requestId, ok: true, result: result as never
        })
        if (message.op === 'listTabs') return void ok({ tabs })
        if (message.op === 'openTab') {
          const tab: BrowserHostLiveTab = {
            id: 'tab-1', threadId: message.params.threadId, url: message.params.url ?? '', title: 'Example',
            loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: message.params.openedBy, pageCount: 1
          }
          tabs.push(tab)
          return void ok({ tab })
        }
        if (message.op === 'readPage') return void ok({ page: { tabId: 'tab-1', threadId: 't1', documentVersion: 1, url: tabs[0]!.url, title: 'Example', loading: false, text: '' } })
        if (message.op === 'captureFrame') {
          return void ok({ frame: { tabId: 'tab-1', threadId: 't1', documentVersion: 1, mimeType: 'image/png', data: PNG, width: 100, height: 80 } })
        }
        if (message.op === 'sendInput') {
          inputs.push(message.params.input)
          return void ok({ input: { tabId: 'tab-1', threadId: 't1', documentVersion: 1 } })
        }
      }
    })
    await transport.whenReconciled()
    const browser = new AgentBrowser({ host: transport })
    const adapter = new MmsWorkflowBrowser(() => browser, () => ({ enabled: true, enabledTools: ['browser_open', 'browser_observe', 'browser_act'] })).adapter
    const base = { context: { profileId: 'p1', threadId: 't1', runId: 'wf-1' } as never, policy: {} as never, signal: new AbortController().signal, idempotencyKey: 'k1' }

    const opened = await adapter.invoke({ ...base, nodeType: 'browser-session', config: { url: 'https://example.com' }, input: {} })
    expect(opened.output).toMatchObject({ tabId: 'tab-1', url: 'https://example.com' })

    const observed = await adapter.invoke({ ...base, nodeType: 'browser-observe', config: {}, input: { tabId: 'tab-1' } })
    expect(observed.output).toMatchObject({ actionable: true, width: 100, height: 80, mimeType: 'image/png' })

    const acted = await adapter.invoke({ ...base, nodeType: 'browser-action', config: { action: 'click' }, input: { tabId: 'tab-1', x: 50, y: 40 } })
    expect(acted.output).toMatchObject({ done: 'click', tabId: 'tab-1' })
    expect(inputs).toEqual([{ kind: 'click', x: 0.5, y: 0.5 }])

    await expect(adapter.invoke({ ...base, nodeType: 'browser-extract', config: {}, input: {} })).rejects.toThrow(/not supported/i)

    // A step without an engine runId releases its synthetic claim so it does not leak runs/claims.
    const adHoc = { context: { profileId: 'p1', threadId: 't1' } as never, policy: {} as never, signal: new AbortController().signal, idempotencyKey: 'k-adhoc-1' }
    await adapter.invoke({ ...adHoc, nodeType: 'browser-observe', config: {}, input: { tabId: 'tab-1' } })
    expect(transport.controls.get('tab-1')?.current.kind).toBe('agent')
    transport.controls.get('tab-1')?.endRun('wf-1')
    await adapter.invoke({ ...adHoc, idempotencyKey: 'k-adhoc-2', nodeType: 'browser-observe', config: {}, input: { tabId: 'tab-1' } })
    expect(transport.controls.get('tab-1')?.current.kind).toBe('idle')
    lifetime.abort()
  })
})

function createStartEnd(slug: string): WorkflowManifest {
  return {
    schemaVersion: 1,
    id: '44444444-4444-4444-8444-444444444444',
    name: slug,
    slug,
    inputSchema: { type: 'object', additionalProperties: false },
    outputSchema: { type: 'object', additionalProperties: true },
    entryNodeId: 'start',
    permissions: { capabilities: [] },
    nodes: [
      { id: 'start', type: 'start', version: 1, config: {} },
      { id: 'end', type: 'end', version: 1, config: {} }
    ],
    edges: [{ from: 'start', port: 'next', to: 'end' }]
  }
}
