import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { LocalMmsClient, MmsProtocolServer } from '../src/mms/protocol'
import { AGENT_DEFINITION_CAPABILITY } from '../src/shared/agentPlatform'
import { WORKFLOW_DEFINITIONS_CAPABILITY } from '../src/shared/workflowPlatform'
import { WORKFLOW_RUN_CAPABILITY } from '../src/shared/workflowRunPlatform'
import { INTEGRATION_CAPABILITY } from '../src/shared/integrationPlatform'
import { defaultAgentSettings } from '../src/shared/agents/defaults'
import { createAgentDefinitionsClient } from './fixtures/agent-platform/agentDefinitionsClient'
import { createWorkflowDefinitionsClient } from './fixtures/agent-platform/workflowDefinitionsClient'
import { createWorkflowExecutionClient } from './fixtures/agent-platform/workflowExecutionClient'
import { createIntegrationPlatformClient } from '../src/renderer/services/integrationPlatformClient'
import { createMcpPayload, draftFromMcp, updateMcpPayload } from '../src/renderer/components/integrations/mcpDraft'

const roots: string[] = []
const previousHome = process.env.MOUSSE_HOME
afterEach(() => {
  vi.restoreAllMocks()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  for (const root of roots.splice(0)) {
    const path = relative(realpathSync(tmpdir()), realpathSync(root))
    if (isAbsolute(path) || !path.startsWith('mousse-platform-host-') || path.includes('..')) throw new Error('Unexpected fixture root')
    rmSync(root, { recursive: true, force: true })
  }
})

async function fixture() {
  // Keep the real provider registry and shared credential store, without live
  // provider catalog refresh or model calls during a local persistence test.
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const root = mkdtempSync(join(tmpdir(), 'mousse-platform-host-')); roots.push(root)
  const homeDir = join(root, 'home')
  const main = await MousseMainService.create({ homeDir, repoRoot: root, requireOwnership: false, headless: true })
  const host = main.getInstallationHost()!
  const alice = host.manager.create({ displayName: 'Alice', slug: 'alice' })
  const bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
  const server = new MmsProtocolServer({ mms: main, ownerToken: 'fixture-owner' })
  const endpoint = await server.start()
  const clients: LocalMmsClient[] = []
  const connect = async (profile: string) => {
    const rpc = new LocalMmsClient({ homeDir, endpoint, ownerToken: 'fixture-owner', requestedCapabilities: [
      'profiles-v1', AGENT_DEFINITION_CAPABILITY, WORKFLOW_DEFINITIONS_CAPABILITY, WORKFLOW_RUN_CAPABILITY, INTEGRATION_CAPABILITY
    ] })
    clients.push(rpc)
    const hello = await rpc.connect()
    expect(hello.capabilities).toEqual(expect.arrayContaining([AGENT_DEFINITION_CAPABILITY, WORKFLOW_DEFINITIONS_CAPABILITY, WORKFLOW_RUN_CAPABILITY, INTEGRATION_CAPABILITY]))
    await rpc.request('profiles.bind', { profile })
    return { rpc, agents: createAgentDefinitionsClient(rpc), workflows: createWorkflowDefinitionsClient(rpc), runs: createWorkflowExecutionClient(rpc), integrations: createIntegrationPlatformClient(rpc) }
  }
  return { root, homeDir, main, host, alice, bob, connect, close: async () => {
    await Promise.all(clients.map((client) => client.close()))
    await server.stop()
    await main.stop()
  } }
}

describe('production platform composition through framed MMS', () => {
  it('accepts renderer MCP edits, preserves omitted secrets and exact argv, clears cwd, and rejects stale revisions', async () => {
    const f = await fixture()
    try {
      const a = await f.connect(f.alice.id)
      const draft = draftFromMcp()
      Object.assign(draft, { name: 'Editor roundtrip', command: 'must-not-spawn-fixture', cwd: f.root, enabled: false,
        args: JSON.stringify(['', ' spaced argument ', '--token=${FIXTURE_ENV}']), replaceEnv: true,
        env: JSON.stringify({ FIXTURE_ENV: 'fixture-secret-never-log' }), replaceHeaders: true,
        headers: JSON.stringify({ 'X-Fixture': 'fixture-header' }), clientSecret: 'fixture-client-secret' })
      const identity = { profileId: f.alice.id }
      const created = await a.integrations.createMcp(createMcpPayload(draft, identity, 'global'))
      const edit = draftFromMcp(created.server)
      edit.name = 'Renamed connection'; edit.cwd = ''
      const payload = updateMcpPayload(edit, identity, created.installationId, created.revision)
      expect(payload).not.toHaveProperty('scope')
      for (const key of ['env', 'headers', 'auth']) expect(payload).not.toHaveProperty(key)
      const updated = await a.integrations.updateMcp(payload)
      expect(updated.server.args).toEqual(['', ' spaced argument ', '--token=${FIXTURE_ENV}'])
      expect(updated.server.cwd ?? '').toBe('')
      await expect(a.integrations.updateMcp(payload)).rejects.toMatchObject({ code: 'revision_conflict' })
      const services = await f.main.getProfileServices(f.alice.id)
      const raw = await services.mcpRegistry.discover({ redactSecrets: false })
      const actual = raw.servers.find((item) => item.installationId === created.installationId)!
      expect(actual.env).toEqual({ FIXTURE_ENV: 'fixture-secret-never-log' })
      expect(actual.headers).toEqual({ 'X-Fixture': 'fixture-header' })
      expect(actual.auth?.clientSecret).toBe('fixture-client-secret')
      expect(JSON.stringify(updated)).not.toContain('fixture-secret-never-log')
    } finally { await f.close() }
  }, 30_000)
  it('cancels only the departing connection auth attempt on rebind/close and cancels remaining attempts on profile disposal', async () => {
    const f = await fixture()
    try {
      const a = await f.connect(f.alice.id), peer = await f.connect(f.alice.id)
      const services = await f.main.getProfileServices(f.alice.id)
      const signals: AbortSignal[] = []
      vi.spyOn(services.mcpManager, 'authenticateServer').mockImplementation(async (_id, _projectPath, signal) => {
        if (!signal) throw new Error('Missing auth cancellation signal')
        signals.push(signal)
        return await new Promise((resolve) => {
          const done = () => resolve({ success: false, error: 'Cancelled', errorCategory: 'cancelled' })
          if (signal.aborted) done()
          else signal.addEventListener('abort', done, { once: true })
        })
      })
      const one = a.integrations.beginMcpAuth({ profileId: f.alice.id, installationId: 'fixture-one' }).catch((error: unknown) => error)
      const two = peer.integrations.beginMcpAuth({ profileId: f.alice.id, installationId: 'fixture-two' }).catch((error: unknown) => error)
      await vi.waitFor(() => expect(signals).toHaveLength(2))
      await a.rpc.request('profiles.bind', { profile: f.bob.id })
      await vi.waitFor(() => expect(signals.filter((signal) => signal.aborted)).toHaveLength(1))
      await one
      await peer.rpc.close()
      await vi.waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true))
      await two
      const remaining = await f.connect(f.alice.id)
      const three = remaining.integrations.beginMcpAuth({ profileId: f.alice.id, installationId: 'fixture-three' }).catch((error: unknown) => error)
      await vi.waitFor(() => expect(signals).toHaveLength(3))
      await f.host.disposeProfile(f.alice.id)
      await vi.waitFor(() => expect(signals[2].aborted).toBe(true))
      await three
    } finally { await f.close() }
  }, 30_000)

  it('registers editor domains, isolates personal definitions and integrations, and reloads their durable data', async () => {
    const f = await fixture()
    let agentId = '', workflowId = '', skillId = '', mcpId = ''
    try {
      const a = await f.connect(f.alice.id), b = await f.connect(f.bob.id)
      const settings = defaultAgentSettings({ name: 'Alice agent', slug: 'alice-agent' })
      const agent = await a.agents.create({ profileId: f.alice.id, settings, systemPrompt: 'Alice private instructions' })
      agentId = agent.id
      const workflow = await a.workflows.create({ profileId: f.alice.id, name: 'Alice workflow', slug: 'alice-workflow' })
      workflowId = workflow.id
      const skill = await a.integrations.createSkill({ profileId: f.alice.id, scope: 'global', name: 'alice-skill', description: 'Alice private skill', instructions: 'Private skill instructions', enable: false })
      skillId = skill.installationId
      const mcp = await a.integrations.createMcp({ profileId: f.alice.id, scope: 'global', name: 'Alice connection', transport: 'stdio', command: 'must-not-spawn-fixture', args: [], enable: false })
      mcpId = mcp.installationId
      expect(await b.agents.list({ profileId: f.bob.id })).toEqual([])
      expect(await b.workflows.list({ profileId: f.bob.id })).toEqual([])
      const snapshot = await b.integrations.snapshot({ profileId: f.bob.id })
      expect(snapshot.skills.skills.some((entry) => entry.installationId === skillId)).toBe(false)
      expect(snapshot.mcp.servers.some((entry) => entry.installationId === mcpId)).toBe(false)
      await expect(b.agents.get({ profileId: f.bob.id, id: agent.id })).rejects.toMatchObject({ code: 'AGENT_NOT_FOUND' })
      await expect(b.workflows.get({ profileId: f.alice.id, id: workflow.id })).rejects.toMatchObject({ code: 'profile_mismatch' })
      await expect(b.integrations.skillEditor({ profileId: f.bob.id, installationId: skillId })).rejects.toThrow()
      const aliceServices = await f.main.getProfileServices(f.alice.id), bobServices = await f.main.getProfileServices(f.bob.id)
      expect(aliceServices.platform).not.toBe(bobServices.platform)
    } finally { await f.close() }
    const reloaded = await MousseMainService.create({ homeDir: f.homeDir, repoRoot: f.root, requireOwnership: false, headless: true })
    try {
      const alice = await reloaded.getProfileServices(f.alice.id)
      expect(alice.platform.agentDefinitions.get(agentId).systemPrompt).toBe('Alice private instructions')
      expect(alice.platform.workflowDefinitions.get(workflowId).compiled.slug).toBe('alice-workflow')
      expect((await alice.platform.integrations.skillsSnapshot()).skills.some((entry) => entry.installationId === skillId)).toBe(true)
      expect((await alice.platform.integrations.mcpSnapshot()).servers.some((entry) => entry.installationId === mcpId)).toBe(true)
    } finally { await reloaded.stop() }
  }, 30_000)
})
