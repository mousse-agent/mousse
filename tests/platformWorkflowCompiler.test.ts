import { describe, expect, it } from 'vitest'
import { type WorkflowManifest } from '../src/shared/workflows'
import { compileWorkflow } from '../src/mms/workflows/compiler/compileWorkflow'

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
