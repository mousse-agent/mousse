import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@earendil-works/pi-ai'
import { AgentExecutionService } from '../src/mms/agentDefinitions/AgentExecutionService'
import type { PermissionMode } from '../src/shared/permissionMode'
import {
  createOutsideSecretLayout,
  createPolicyTempRoot,
  grantTools,
  providerResponse,
  removeOwnedPolicyTempRoots,
  resolvedDefinition
} from './fixtures/agent-platform/agent-runtime-policy/helpers'
import { disposeDefinitionRuns, runDefinition } from './fixtures/agent-platform/definitionRun'

afterEach(async () => {
  await disposeDefinitionRuns()
  await removeOwnedPolicyTempRoots()
})

/** A definition run on the exact stand-in for Pi RPC, through the orchestrator and gateway. */
function runNative(
  snapshot: ReturnType<typeof resolvedDefinition>,
  outputs: Parameters<typeof runDefinition>[1],
  extra: { captured?: Context[]; projectPath?: string; host?: object; context?: object; budget?: object; input?: string; signal?: AbortSignal } = {}
) {
  return runDefinition(snapshot, outputs, {
    captured: extra.captured,
    ...(extra.projectPath ? { projectPath: extra.projectPath } : {}),
    host: extra.host as never,
    context: extra.context as never,
    budget: extra.budget as never,
    input: extra.input ?? 'inspect',
    signal: extra.signal
  })
}

/** The tool results the model was sent, in order. */
function toolResults(captured: Context[]): string {
  return JSON.stringify(captured.at(-1)?.messages.filter((message) => message.role === 'toolResult').map((message) => message.content) ?? [])
}

describe('agent runtime policy', () => {
  it('rejects unrelated profile and thread snapshots before dispatch', async () => {
    const service = new AgentExecutionService({ runtime: { run: async () => ({ text: 'nope' }) } })
    await expect(service.run({
      profileId: 'profile-1',
      resolved: resolvedDefinition(),
      threadId: 'thread-1',
      input: 'run',
      context: { profileId: 'profile-other', threadId: 'thread-1' }
    })).rejects.toMatchObject({ code: 'PROFILE_MISMATCH' })
    await expect(service.run({
      profileId: 'profile-1',
      resolved: resolvedDefinition(),
      threadId: 'thread-1',
      input: 'run',
      context: { profileId: 'profile-1', threadId: 'thread-other' }
    })).rejects.toMatchObject({ code: 'PROFILE_MISMATCH' })
    await expect(service.run({
      profileId: 'profile-1',
      resolved: resolvedDefinition(),
      threadId: 'thread-1',
      input: 'run',
      context: { profileId: 'profile-1', threadId: 'thread-1', definitionId: 'definition-other' }
    })).rejects.toMatchObject({ code: 'PROFILE_MISMATCH' })
  })

  it('injects only configured selected files and excludes oversized thread history', async () => {
    const snapshot = resolvedDefinition()
    snapshot.settings.context.selectedFiles = ['allowed.txt']
    snapshot.settings.context.includeCurrentThread = true
    snapshot.settings.context.maxContextTokens = 64
    const captured: Context[] = []
    const { pending } = runNative(snapshot, [
      providerResponse([{ type: 'text', text: 'bounded' }], 'stop')
    ], {
      captured,
      context: {
        profileId: 'profile-1', threadId: 'thread-1', definitionId: snapshot.definitionId,
        selectedFiles: [
          { path: 'allowed.txt', content: 'allowed-bytes' },
          { path: 'secret.txt', content: 'secret-bytes' }
        ],
        history: [{ role: 'user', content: 'oversized '.repeat(200), at: '2026-01-01T00:00:00.000Z' }]
      }
    })
    await expect(pending).resolves.toMatchObject({ status: 'completed', text: 'bounded' })
    expect(captured[0]!.systemPrompt).toContain('allowed-bytes')
    expect(captured[0]!.systemPrompt).not.toContain('secret-bytes')
    expect(captured[0]!.messages).toEqual([expect.objectContaining({ role: 'user', content: 'inspect' })])
  })

  it('blocks writes and shell at dispatch in a read-only workspace', async () => {
    const root = createPolicyTempRoot()
    writeFileSync(join(root, 'keep.txt'), 'safe', 'utf8')
    const snapshot = resolvedDefinition()
    snapshot.settings.workspace.mode = 'read_only'
    snapshot.settings.script.enabled = true
    snapshot.settings.script.executionMode = 'workspace'
    snapshot.settings.script.allowFilesystem = true
    grantTools(snapshot, ['read', 'write', 'bash', 'read_file', 'write_file', 'run_command'])
    const captured: Context[] = []
    const { pending } = runNative(snapshot, [
      providerResponse([
        { type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'denied.txt', content: 'nope' } }
      ], 'toolUse'),
      providerResponse([
        { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify("require('fs').writeFileSync('from-shell.txt','nope')")}` } }
      ], 'toolUse'),
      providerResponse([{ type: 'text', text: 'blocked' }], 'stop')
    ], {
      captured,
      projectPath: root,
      host: { workspaceRoots: [root] }
    })
    const result = await pending
    expect(result.status).toBe('completed')
    expect(result.text).toBe('blocked')
    expect(toolResults(captured)).toMatch(/read-only/i)
    expect(existsSync(join(root, 'denied.txt'))).toBe(false)
    expect(existsSync(join(root, 'from-shell.txt'))).toBe(false)
    expect(readFileSync(join(root, 'keep.txt'), 'utf8')).toBe('safe')
  })

  it('rejects path escape and symlink escape before writing outside allowed roots', async () => {
    const root = createPolicyTempRoot()
    const { secretPath, outsideRoot } = createOutsideSecretLayout(root)
    const outsideFile = join(outsideRoot, 'planted.txt')
    const snapshot = resolvedDefinition()
    snapshot.settings.script.enabled = true
    snapshot.settings.script.executionMode = 'workspace'
    snapshot.settings.script.allowFilesystem = true
    grantTools(snapshot, ['read', 'write'])
    const captured: Context[] = []
    const { pending } = runNative(snapshot, [
      providerResponse([
        { type: 'toolCall', id: 'esc-1', name: 'write', arguments: { path: join('..', 'planted.txt'), content: 'escaped' } }
      ], 'toolUse'),
      providerResponse([
        { type: 'toolCall', id: 'esc-2', name: 'read', arguments: { path: join('escape', 'secret.txt') } }
      ], 'toolUse'),
      providerResponse([{ type: 'text', text: 'contained' }], 'stop')
    ], {
      captured,
      projectPath: root,
      host: { workspaceRoots: [root] }
    })
    const result = await pending
    expect(result.status).toBe('completed')
    expect(toolResults(captured)).toMatch(/escaped allowed workspace roots/i)
    expect(existsSync(outsideFile)).toBe(false)
    expect(readFileSync(secretPath, 'utf8')).toBe('outside-secret-bytes')
    expect(toolResults(captured)).not.toContain('outside-secret-bytes')
  })
})

describe('runtime policy helpers', () => {
  it('canonicalizes built-in aliases and fails closed without host roots for filesystem tools', async () => {
    const { canonicalizeBuiltinToolName, prepareTrustedToolDispatch, compileRuntimePolicy } = await import(
      '../src/mms/agentDefinitions/runtimePolicy'
    )
    expect(canonicalizeBuiltinToolName('read_file')).toBe('read')
    expect(canonicalizeBuiltinToolName('write_file')).toBe('write')
    expect(canonicalizeBuiltinToolName('run_command')).toBe('bash')
    const snapshot = resolvedDefinition()
    const policy = compileRuntimePolicy({
      resolved: snapshot,
      runId: 'run',
      threadId: 'thread-1',
      source: 'editor'
    })
    expect(policy.workspace.canonicalRoots).toEqual([])
    expect(Object.isFrozen(policy)).toBe(true)
    expect(Object.isFrozen(policy.workspace)).toBe(true)
    expect(Object.isFrozen(policy.fallbacks.retryOn)).toBe(true)
    const denied = prepareTrustedToolDispatch({
      policy,
      grants: snapshot.grants,
      toolName: 'read_file',
      args: { path: 'x' },
      isMcp: false,
      projectPath: resolve('.')
    })
    expect(denied.allowed).toBe(false)
    expect(denied.message).toMatch(/canonical workspace roots/i)
  })

  // An agent in Ask may schedule any saved agent (`jobRefusal`), so none may do more than Ask on its own there.
  it('lets a scheduled run only read without asking, whatever the approval settings', async () => {
    const { prepareTrustedToolDispatch, compileRuntimePolicy } = await import('../src/mms/agentDefinitions/runtimePolicy')
    const root = createPolicyTempRoot()
    const calls: Array<[string, Record<string, unknown>, boolean]> = [
      ['read', { path: 'a.txt' }, false], ['write', { path: 'a.txt', content: 'x' }, false], ['edit', { path: 'a.txt' }, false],
      ['bash', { command: 'ls' }, false], ['thread_send', { threadId: 't' }, false], ['mcp__s__t', {}, true]
    ]
    for (const policy of ['inherit', 'always', 'unattended_deny', 'unattended_allow_readonly'] as const) {
      for (const unattendedBehavior of ['pause', 'skip', 'fail'] as const) {
        const snapshot = resolvedDefinition()
        snapshot.settings.approval = { askUser: true, policy, unattendedBehavior }
        const compiled = compileRuntimePolicy({ resolved: snapshot, runId: 'run', threadId: 't', source: 'schedule', host: { workspaceRoots: [root] } })
        const free = calls.filter(([toolName, args, isMcp]) => {
          const prepared = prepareTrustedToolDispatch({ policy: compiled, grants: snapshot.grants, toolName, args, isMcp, projectPath: root })
          return prepared.allowed && !prepared.needsApproval
        }).map(([toolName]) => toolName)
        expect(free, `${policy}, ${unattendedBehavior}`).toEqual(policy === 'always' ? [] : ['read'])
      }
    }
  })

  it('asks as the permission mode its host holds the run to does, and a schedule still runs only reads', async () => {
    const { prepareTrustedToolDispatch, compileRuntimePolicy } = await import('../src/mms/agentDefinitions/runtimePolicy')
    const root = createPolicyTempRoot()
    const calls: Array<[string, Record<string, unknown>, boolean]> = [
      ['read', { path: 'a.txt' }, false], ['question_ask', {}, false], ['task_create', {}, false],
      ['write', { path: 'a.txt', content: 'x' }, false], ['edit', { path: 'a.txt' }, false], ['theme_set', { theme: 'dark' }, false],
      ['theme_set', { userTheme: { wallpaper: { path: '/a.png' } } }, false], ['bash', { command: 'ls' }, false], ['mcp__s__t', {}, true]
    ]
    const EDITS = ['write', 'edit', 'theme_set'], OUTSIDE = ['theme_set', 'bash', 'mcp__s__t']
    const rows: Array<[PermissionMode | undefined, string[]]> = [
      ['ask', [...EDITS, ...OUTSIDE]], ['accept_edits', OUTSIDE], ['auto', OUTSIDE], ['full', []],
      // No mode: the definition's own approval settings decide (Try Run).
      [undefined, []]
    ]
    const outcome = (permissionMode: PermissionMode | undefined, source: 'gui' | 'schedule') => {
      const snapshot = resolvedDefinition()
      snapshot.settings.approval = { askUser: true, policy: 'inherit', unattendedBehavior: 'skip' }
      const policy = compileRuntimePolicy({ resolved: snapshot, runId: 'run', threadId: 't', source, host: { workspaceRoots: [root], ...(permissionMode ? { permissionMode } : {}) } })
      const prepared = calls.map(([toolName, args, isMcp]) => ({ toolName, ...prepareTrustedToolDispatch({ policy, grants: snapshot.grants, toolName, args, isMcp, projectPath: root }) }))
      const named = (list: typeof prepared) => list.map(({ toolName }) => toolName)
      return { refused: named(prepared.filter((call) => !call.allowed)), asked: named(prepared.filter((call) => call.allowed && call.needsApproval)) }
    }
    for (const [permissionMode, asked] of rows) expect(outcome(permissionMode, 'gui'), `${permissionMode}`).toEqual({ refused: [], asked })
    expect(outcome('full', 'schedule')).toEqual({ refused: ['task_create', ...EDITS, ...OUTSIDE], asked: [] })
  })

  it('a workflow step asks in plain words: the file, the whole command, or the tool with every argument', async () => {
    const { stepToolPrompt } = await import('../src/mms/agentDefinitions/askPerson')
    const { authorizeDefinitionCall } = await import('../src/mms/agentDefinitions/definitionGate')
    const { compileRuntimePolicy, prepareTrustedToolDispatch } = await import('../src/mms/agentDefinitions/runtimePolicy')
    const asked = (request: object) => stepToolPrompt({ classification: 'other', workspacePaths: [], arguments: {}, ...request } as never)
    const edit = { classification: 'write', canonicalToolName: 'edit', arguments: { path: 'x', edits: ['LONG'] } }
    const inside = resolve('/work/shop'), outside = resolve('/other/plan.md')
    expect(asked({ ...edit, workspacePaths: [inside, join(inside, 'docs', 'plan.md')] })).toBe(`Allow the agent to edit this file?\n${join('docs', 'plan.md')}`)
    expect(asked({ ...edit, workspacePaths: [inside, outside] })).toBe(`Allow the agent to edit this file?\n${outside}`)
    // What a person could not see is spelled out, here and for a terminal that would obey it.
    expect(asked({ ...edit, workspacePaths: [inside, join(inside, 'a\n\u202eb.md')] })).toBe('Allow the agent to edit this file?\na\\n\\u202eb.md')
    expect(asked({ classification: 'script', arguments: { command: 'rm -r x\u001b[2K\recho ok' } })).toBe('Allow the agent to run this command?\nrm -r x\\u001b[2K\\u000decho ok')
    const command = `npm test\n${'echo more\n'.repeat(500)}echo end`
    expect(asked({ classification: 'script', canonicalToolName: 'bash', arguments: { command } })).toBe(`Allow the agent to run this command?\n${command}`)
    // A connected tool goes by the names its server gives.
    const snapshot = resolvedDefinition(), root = createPolicyTempRoot()
    const policy = compileRuntimePolicy({ resolved: snapshot, runId: 'run', threadId: 't', source: 'gui', host: { workspaceRoots: [root], permissionMode: 'ask' } })
    // The file asked about is the one the tool opens: `report.md ` is another file than `report.md`.
    expect(prepareTrustedToolDispatch({ policy, grants: snapshot.grants, toolName: 'write', args: { path: join(root, 'report.md ') }, isMcp: false, projectPath: root })).toMatchObject({ allowed: false, message: expect.stringContaining('end with a space') })
    const tool = { serverId: 's', serverName: 'GitHub', toolName: 'create_issue', providerName: 'mcp__GitHub__create_issue__1a2b3c4d' }
    let prompt: string | undefined
    await authorizeDefinitionCall({ policy, grants: { ...snapshot.grants, mcpTools: [{ serverId: 's', toolName: 'create_issue' }] } as never, mcpTools: [tool as never], approve: async (request) => { prompt = stepToolPrompt(request); return { status: 'denied' } } },
      { toolName: tool.providerName, args: { title: 'Fix it', body: 'One\nrepo: other', labels: ['bug'] } })
    expect(prompt).toBe('Allow the agent to use GitHub / create_issue?\ntitle: Fix it\nbody: One\n    repo: other\nlabels: ["bug"]')
    expect(asked({ canonicalToolName: 'theme_set', arguments: { theme: 'dark' } })).toBe('Allow the agent to use the theme set tool?\ntheme: dark')
  })
})
