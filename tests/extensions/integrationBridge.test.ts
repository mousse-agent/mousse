import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExtensionIntegrationBridge } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { ExtensionSecrets } from '../../src/mms/extensions/extensionSecrets'
import { resolveEffectiveSkills } from '../../src/mms/integrations/catalog/EffectiveIntegrationResolver'
import {
  assertExtensionRemoteUrlAllowed,
  buildExtensionChildEnv,
  createExtensionFetch,
  expandExtensionValue,
  resolveExtensionServerEnv,
  resolveExtensionStdioCommand,
  type ExtensionMcpServerConfig,
  type ExtensionValueContext
} from '../../src/mms/integrations/mcp/extensionTransport'
import { writeProfileSecret } from '../../src/mms/profiles/secrets'
import { sha256HexSync } from '../../src/mms/extensions/trust'
import { EXT_ID, createHarness, release, type Harness } from './extensionFixtures'

describe('extension integration bridge', () => {
  let h: Harness
  let secrets: ExtensionSecrets
  let bridge: ExtensionIntegrationBridge
  let closed: string[][]
  let sha: string
  let generation: number

  beforeEach(async () => {
    h = await createHarness()
    secrets = new ExtensionSecrets(h.root)
    closed = []
    bridge = new ExtensionIntegrationBridge({
      store: h.store,
      isGenerationActive: (id, gen) => h.installer.isGenerationActive(id, gen),
      platform: 'linux',
      arch: 'x64',
      resolveProjectId: (path) => (path === '/work/proj' ? 'p1' : undefined),
      readSecret: (name) => secrets.read(name),
      closeMcpConnections: async (ids) => {
        closed.push(ids)
      }
    })
    const v1 = release('1.0.0', { remote: true })
    const file = join(h.root, 'acme.mousse-ext')
    await writeFile(file, v1.zip)
    const installed = await h.installer.install({ source: 'local', path: file, approvedAuthority: v1.authority })
    sha = sha256HexSync(v1.zip)
    generation = installed.generation
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await h.cleanup()
  })

  it('lists extension skills as ext:<id>:<skill> read from the verified blob', async () => {
    const skills = await bridge.listSkills({})
    expect(skills).toHaveLength(1)
    const [skill] = skills
    expect(skill).toMatchObject({ id: `ext:${EXT_ID}:hello`, source: 'extension', name: 'hello', installationId: `ext:${EXT_ID}:hello` })
    expect(skill!.skillPath).toBe(join(h.store.blobDir(sha), 'skills', 'hello', 'SKILL.md'))
    expect(skill!.contentHash).toBe(sha256HexSync(readFileSync(skill!.skillPath)))
    await expect(bridge.assertSkillReadable(skill!)).resolves.toBeUndefined()

    // Disabled: nothing listed, and a skill listed earlier can no longer be read.
    await h.installer.setEnabled({ extensionId: EXT_ID, expectedGeneration: generation, enabled: false })
    expect(await bridge.listSkills({})).toEqual([])
    await expect(bridge.assertSkillReadable(skill!)).rejects.toThrow(/no longer available/)
  })

  it('lists MCP servers whose launch comes only from the active record', async () => {
    const servers = (await bridge.listMcpServers({})) as ExtensionMcpServerConfig[]
    expect(servers.map((server) => server.id).sort()).toEqual([`ext:${EXT_ID}:cloud`, `ext:${EXT_ID}:engine`])
    const engine = servers.find((server) => server.id.endsWith(':engine'))!
    expect(engine).toMatchObject({ source: 'extension', transport: 'stdio', extensionGeneration: generation, allowedSecretSlots: ['apiKey'] })
    expect(engine.command).toBeUndefined()
    expect(engine.env).toBeUndefined()

    // A forged config cannot change what is launched.
    const launch = bridge.resolveLaunch({ ...engine, command: '/bin/sh', env: { LD_PRELOAD: '/tmp/x.so' } })!
    expect(launch.command).toBe(join(h.store.blobDir(sha), 'bin', 'server.sh'))
    expect(launch.args).toEqual(['--root', h.store.blobDir(sha)])
    expect(launch.allowedHosts).toEqual(['api.acme.dev'])

    // A stale generation, or a disabled extension, launches nothing.
    expect(bridge.resolveLaunch({ ...engine, extensionGeneration: generation - 1 } as ExtensionMcpServerConfig)).toBeUndefined()
    await h.installer.setEnabled({ extensionId: EXT_ID, expectedGeneration: generation, enabled: false })
    expect(bridge.resolveLaunch(engine)).toBeUndefined()
    expect(await bridge.listMcpServers({})).toEqual([])
  })

  it('launches JS extension commands through Mousse runtime without system Node and keeps native binaries direct', () => {
    const extRoot = h.store.blobDir(sha)
    const mjs = join(extRoot, 'bin', 'server.mjs')
    const cjs = join(extRoot, 'bin', 'server.cjs')
    const js = join(extRoot, 'bin', 'server.js')
    const native = join(extRoot, 'bin', 'server')

    expect(resolveExtensionStdioCommand(mjs, ['--mode', 'fast'], { FOO: '1' }, extRoot, { execPath: '/app/mousse', electron: true })).toEqual({
      command: '/app/mousse',
      args: [mjs, '--mode', 'fast'],
      env: { FOO: '1', ELECTRON_RUN_AS_NODE: '1' }
    })
    expect(resolveExtensionStdioCommand(cjs, [], { FOO: '1' }, extRoot, { execPath: '/usr/bin/node', electron: false })).toEqual({
      command: '/usr/bin/node',
      args: [cjs],
      env: { FOO: '1' }
    })
    expect(resolveExtensionStdioCommand(js, [], {}, extRoot, { execPath: '/app/mousse', electron: true })).toEqual({
      command: '/app/mousse',
      args: [js],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    })
    expect(resolveExtensionStdioCommand(native, ['--serve'], { FOO: '1' }, extRoot, { execPath: '/app/mousse', electron: true })).toEqual({
      command: native,
      args: ['--serve'],
      env: { FOO: '1' }
    })
    expect(() => resolveExtensionStdioCommand(join(extRoot, '..', 'escape.mjs'), [], {}, extRoot, { execPath: '/app/mousse', electron: true }))
      .toThrow(/inside its package/)
  })

  it('expands only ${extensionRoot} and declared secrets; the daemon environment never leaks', async () => {
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-secret-value')
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-value')
    vi.stubEnv('NODE_OPTIONS', '--require /tmp/evil.js')
    // Even a profile-store key named like a provider key is not reachable.
    writeProfileSecret(h.root, 'OPENAI_API_KEY', 'sk-stored-value')
    secrets.set(h.store.getInstalled(EXT_ID)!, 'apiKey', 'acme-key')

    const servers = (await bridge.listMcpServers({})) as ExtensionMcpServerConfig[]
    const launch = bridge.resolveLaunch(servers.find((server) => server.id.endsWith(':engine'))!)!
    const ctx: ExtensionValueContext = {
      extensionId: EXT_ID,
      extensionRoot: launch.extensionRoot,
      declaredSecretSlots: launch.declaredSecretSlots,
      resolveSecret: (name) => launch.resolveSecret?.(name)
    }

    const { env } = buildExtensionChildEnv(
      { ...launch.env, NODE_OPTIONS: '--require /tmp/evil.js', ROOT: '${extensionRoot}/data' },
      ctx,
      { ...process.env, PATH: '/usr/bin', HOME: '/home/u' } as NodeJS.ProcessEnv,
      'linux'
    )
    expect(env.ACME_KEY).toBe('acme-key')
    expect(env.ACME_HOME).toBe('$HOME')
    expect(env.ACME_AWS).toBe('$AWS_SECRET_ACCESS_KEY')
    expect(env.ACME_WIN).toBe('%USERPROFILE%')
    expect(env.ROOT).toBe(`${launch.extensionRoot}/data`)
    expect(env.PATH).toBe('/usr/bin')
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    const serialized = JSON.stringify(env)
    for (const leaked of ['aws-secret-value', 'sk-openai-value', 'sk-stored-value', 'evil.js']) expect(serialized).not.toContain(leaked)

    expect(resolveExtensionServerEnv({ A: '${HOME}', B: '${AWS_SECRET_ACCESS_KEY}' }, ctx).env).toEqual({ A: '${HOME}', B: '${AWS_SECRET_ACCESS_KEY}' })
    expect(() => expandExtensionValue('${secret:OPENAI_API_KEY}', ctx)).toThrow(expect.objectContaining({ code: 'undeclared_secret_slot' }))
    expect(() => expandExtensionValue('${secret:other}', ctx)).toThrow(expect.objectContaining({ code: 'undeclared_secret_slot' }))
    expect(launch.resolveSecret?.('OPENAI_API_KEY')).toBeUndefined()
    expect(launch.resolveSecret?.('ext.other.vendor.apiKey')).toBeUndefined()
    expect(launch.resolveSecret?.(`ext.${EXT_ID}.apiKey`)).toBe('acme-key')

    // Secrets are stored under ext.<id>.<slot>, only for declared slots.
    const refs = JSON.parse(readFileSync(join(h.root, 'secrets', 'refs.json'), 'utf8')) as Record<string, string>
    expect(refs[`ext.${EXT_ID}.apiKey`]).toBe('acme-key')
    expect(() => secrets.set(h.store.getInstalled(EXT_ID)!, 'undeclared', 'x')).toThrow(expect.objectContaining({ code: 'undeclared_secret_slot' }))
    expect(secrets.status(h.store.getInstalled(EXT_ID)!)).toEqual({ apiKey: true })
  })

  it('reaches remote servers only over https to a declared host, redirects included', async () => {
    const hosts = ['api.acme.dev']
    expect(() => assertExtensionRemoteUrlAllowed('http://api.acme.dev/mcp', hosts)).toThrow(expect.objectContaining({ code: 'remote_not_https' }))
    expect(() => assertExtensionRemoteUrlAllowed('https://evil.example/mcp', hosts)).toThrow(expect.objectContaining({ code: 'remote_host_not_allowed' }))
    expect(assertExtensionRemoteUrlAllowed('https://API.acme.dev/mcp', hosts).hostname).toBe('api.acme.dev')

    const seen: string[] = []
    const base = (async (input: RequestInfo | URL) => {
      seen.push(String(input))
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })
    }) as typeof fetch
    await expect(createExtensionFetch(hosts, base)('https://api.acme.dev/mcp')).rejects.toMatchObject({ code: 'remote_host_not_allowed' })
    expect(seen).toEqual(['https://api.acme.dev/mcp'])
  })

  it('never forwards an authenticated request across origins on redirect, and cancels discarded bodies', async () => {
    const hosts = ['api.acme.dev', 'files.acme.dev']
    const seen: Array<{ url: string; auth: string | null }> = []
    let cancelled = 0
    const crossOrigin = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') })
      return new Response(new ReadableStream({ cancel: () => { cancelled += 1 } }), { status: 307, headers: { location: 'https://files.acme.dev/mcp' } })
    }) as typeof fetch
    await expect(createExtensionFetch(hosts, crossOrigin)('https://api.acme.dev/mcp', { headers: { Authorization: 'Bearer acme-key' } }))
      .rejects.toMatchObject({ code: 'cross_origin_redirect' })
    // A `${secret:…}` header under any name counts too.
    await expect(createExtensionFetch(hosts, crossOrigin, { sensitiveHeaders: ['X-Acme-Token'] })('https://api.acme.dev/mcp', { headers: { 'x-acme-token': 'acme-key' } }))
      .rejects.toMatchObject({ code: 'cross_origin_redirect' })
    expect(seen.map((row) => row.url)).toEqual(['https://api.acme.dev/mcp', 'https://api.acme.dev/mcp'])
    expect(cancelled).toBe(2)

    // Same origin with credentials, or another declared origin without them, is followed.
    const hops = (target: string) => {
      let calls = 0
      return (async (input: RequestInfo | URL) => {
        calls += 1
        return calls === 1 ? new Response(null, { status: 302, headers: { location: target } }) : new Response(`ok ${String(input)}`)
      }) as typeof fetch
    }
    const same = await createExtensionFetch(hosts, hops('/v2/mcp'))('https://api.acme.dev/mcp', { headers: { Authorization: 'Bearer acme-key' } })
    expect(await same.text()).toBe('ok https://api.acme.dev/v2/mcp')
    const anonymous = await createExtensionFetch(hosts, hops('https://files.acme.dev/mcp'))('https://api.acme.dev/mcp', { headers: { accept: 'application/json' } })
    expect(await anonymous.text()).toBe('ok https://files.acme.dev/mcp')
  })

  it('follows thread policy, project overrides and thread mutes; bots never connect here', async () => {
    expect(await bridge.isEnabledFor(EXT_ID, { threadId: 't1' })).toBe(true)

    await h.store.updateThreadMutes(() => ({ t1: [EXT_ID] }))
    expect(await bridge.isEnabledFor(EXT_ID, { threadId: 't1' })).toBe(false)
    expect(await bridge.isEnabledFor(EXT_ID, { threadId: 't2' })).toBe(true)

    await h.installer.setThreadPolicy(EXT_ID, 'project-only')
    expect(await bridge.isEnabledFor(EXT_ID, { threadId: 't2' })).toBe(false)
    // R10: discovery stays independent of thread policy so separately connected bots still see the extension.
    expect((await bridge.listSkills({})).map((skill) => skill.id)).toEqual([`ext:${EXT_ID}:hello`])
    await h.store.updateProjectOverrides(() => ({ p1: { [EXT_ID]: { enabled: true } } }))
    expect(await bridge.isEnabledFor(EXT_ID, { projectId: 'p1', threadId: 't2' })).toBe(true)
    expect(await bridge.isEnabledFor(EXT_ID, { projectId: 'p2', threadId: 't2' })).toBe(false)

    await h.installer.setThreadPolicy(EXT_ID, 'all')
    await h.store.updateProjectOverrides(() => ({ p1: { [EXT_ID]: { enabled: false } } }))
    expect(await bridge.isEnabledFor(EXT_ID, { projectId: 'p1', threadId: 't2' })).toBe(false)
    expect(await bridge.isEnabledFor(EXT_ID, { threadId: 't2' })).toBe(true)
    expect((await bridge.listMcpServers({})).length).toBe(2)

    expect(await bridge.isEnabledFor(EXT_ID, { botId: 'b1' })).toBe(false)
  })

  it('keeps extension items out of an agent with an explicit grant list, and behind the access gate', async () => {
    const skills = await bridge.listSkills({})
    const settings = { enabled: true, enableForMainAgent: true, enableForAgents: {}, enabledSkills: [], model: {} } as unknown as Parameters<typeof resolveEffectiveSkills>[0]['settings']
    const snapshot = { skills } as unknown as Parameters<typeof resolveEffectiveSkills>[0]['snapshot']
    const ids = (actor: Parameters<typeof resolveEffectiveSkills>[0]['actor'], gate?: (id: string) => boolean) =>
      resolveEffectiveSkills({ snapshot, settings, actor, extensionAccess: gate }).map((skill) => skill.id)
    // Installing is the selection: visible to the main agent without enabledSkills.
    expect(ids({ kind: 'main' })).toEqual([`ext:${EXT_ID}:hello`])
    // An explicit grant list must name it (or its extension).
    expect(ids({ kind: 'main', skillIds: ['some-other-skill'] })).toEqual([])
    expect(ids({ kind: 'main', skillIds: [`ext:${EXT_ID}`] })).toEqual([`ext:${EXT_ID}:hello`])
    // The gate (bots' BotManifest.extensions in Slice 3) refuses it.
    expect(ids({ kind: 'main' }, () => false)).toEqual([])
  })
})
