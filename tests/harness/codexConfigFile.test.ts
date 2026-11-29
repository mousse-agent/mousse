import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { codexModelRouteView, decodeCodexConfig } from '../../src/mms/harness/drivers/codex'
import type { DriverContext } from '../../src/mms/harness/driver'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { codexConfigPath, readCodexConfigFile, writeCodexSetting } from '../../src/mms/harness/vendors/codex/codexConfigFile'
import { readCodexConfig, routeOffer } from '../../src/mms/harness/vendors/codex/providerRoute'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { PiStubAdapter } from '../support/piStub'

/**
 * Settings → Providers edits Codex's own config.toml (docs/plans/codex-own-provider.md, slice 2):
 * only the line an edit names changes, comments and every other table stay, the result must parse
 * to the file as read plus that change or nothing is written, and the key is only ever masked.
 * All files here are in a temporary folder.
 */

const KEY = 'sk-codex-secret-value-WXYZ'
const dirs: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const rev = (path: string) => readCodexConfigFile(path, { shared: false }).revision!

const ORIGINAL = [
  '# My Codex setup',
  'model = "gpt-5.5"   # the default',
  'model_provider = "mine"',
  '',
  '[model_providers.mine]',
  'name = "My provider"',
  'base_url = "https://llm.example.com/v1"',
  `experimental_bearer_token = "${KEY}"`,
  '',
  '[projects."C:\\\\work"]',
  'trust_level = "trusted"',
  '',
  '[mcp_servers.docs]',
  'command = "docs-mcp"',
  'args = ["--port", "4000"]'
].join('\r\n') + '\r\n'

function fileWith(text: string): string {
  const path = join(tempDir(), 'config.toml')
  writeFileSync(path, text)
  return path
}

describe("reading Codex's config.toml", () => {
  it('lists the settings present, masks the key, offers the ones missing, and shows the fixed values as choices', () => {
    const view = readCodexConfigFile(fileWith(ORIGINAL), { shared: true })
    expect(view).toMatchObject({ vendor: 'Codex', shared: true, exists: true })
    expect(view.entries).toEqual([
      { key: 'model', label: 'Default model', secret: false, value: 'gpt-5.5' },
      { key: 'provider.base_url', label: 'Model provider base URL', secret: false, url: true, value: 'https://llm.example.com/v1' },
      { key: 'provider.api_key', label: 'API key', secret: true, masked: '•••• WXYZ' }
    ])
    expect(JSON.stringify(view)).not.toContain(KEY)
    expect(view.addable.map((setting) => setting.key)).toEqual(['model_reasoning_effort', 'approval_policy', 'sandbox_mode', 'profile'])
    expect(view.addable.find((setting) => setting.key === 'sandbox_mode')?.options).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
  })

  it('offers a base URL, not a key, while config.toml selects no provider of its own', () => {
    expect(readCodexConfigFile(join(tempDir(), 'config.toml'), { shared: false }).addable.map((setting) => setting.key)).toContain('provider.base_url')
    const view = readCodexConfigFile(fileWith('model_provider = "openai"\n'), { shared: false })
    expect(view.entries).toEqual([])
    expect(view.addable.map((setting) => setting.key)).toContain('provider.base_url')
    expect(view.addable.map((setting) => setting.key)).not.toContain('provider.api_key')
  })

  it('leaves a file that is not TOML alone, naming only the line', () => {
    const path = fileWith(`model = "x"\napi = "${KEY}\n`)
    const view = readCodexConfigFile(path, { shared: false })
    expect(view.error).toMatch(/can't read this config\.toml as TOML \(line \d+\)/)
    expect(JSON.stringify(view)).not.toContain(KEY)
    expect(() => writeCodexSetting(path, 'model', 'gpt-6', 'none')).toThrow(/as TOML/)
  })

  it('reads the home the entry runs with', () => {
    expect(codexConfigPath({ CODEX_HOME: join(tmpdir(), 'h') })).toBe(join(tmpdir(), 'h', 'config.toml'))
    expect(codexConfigPath({}, join(tmpdir(), 'me'))).toBe(join(tmpdir(), 'me', '.codex', 'config.toml'))
    expect(codexConfigPath({ CODEX_HOME: 'relative' })).toBeUndefined()
  })
})

describe("writing Codex's config.toml", () => {
  it('changes only the line it names: comments, line endings and every other table stay byte for byte', () => {
    const path = fileWith(ORIGINAL)
    writeCodexSetting(path, 'model', 'gpt-6', rev(path))
    expect(readFileSync(path, 'utf8')).toBe(ORIGINAL.replace('model = "gpt-5.5"   # the default', 'model = "gpt-6"   # the default'))
    expect(readFileSync(`${path}.mousse-bak`, 'utf8')).toBe(ORIGINAL)

    writeCodexSetting(path, 'provider.api_key', 'sk-codex-rotated-0000', rev(path))
    expect(readFileSync(path, 'utf8')).toContain('experimental_bearer_token = "sk-codex-rotated-0000"\r\n')
    expect(readFileSync(path, 'utf8')).toContain('[mcp_servers.docs]\r\ncommand = "docs-mcp"\r\nargs = ["--port", "4000"]\r\n')
    // The one-time copy stays the file as it first was.
    expect(readFileSync(`${path}.mousse-bak`, 'utf8')).toBe(ORIGINAL)
  })

  it('adds a top-level setting above the first table, and removes one by its line', () => {
    const path = fileWith('[projects."/w"]\ntrust_level = "trusted"\n')
    writeCodexSetting(path, 'sandbox_mode', 'workspace-write', rev(path))
    expect(readFileSync(path, 'utf8')).toBe('sandbox_mode = "workspace-write"\n\n[projects."/w"]\ntrust_level = "trusted"\n')
    writeCodexSetting(path, 'sandbox_mode', null, rev(path))
    expect(readFileSync(path, 'utf8')).toBe('\n[projects."/w"]\ntrust_level = "trusted"\n')
  })

  it('sets up a custom provider from a base URL and a key, which the provider editor then offers to run on', () => {
    const home = tempDir()
    const path = join(home, 'config.toml')
    writeFileSync(path, 'model = "gpt-5.5"\n')
    expect(() => writeCodexSetting(path, 'provider.api_key', KEY, rev(path))).toThrow('Add the model provider base URL first.')
    writeCodexSetting(path, 'provider.base_url', 'https://llm.example.com/v1', rev(path))
    writeCodexSetting(path, 'provider.api_key', KEY, rev(path))
    expect(readFileSync(path, 'utf8')).toBe([
      'model = "gpt-5.5"',
      'model_provider = "custom"',
      '',
      '[model_providers.custom]',
      'name = "Custom"',
      'base_url = "https://llm.example.com/v1"',
      'wire_api = "responses"',
      `experimental_bearer_token = "${KEY}"`,
      ''
    ].join('\n'))
    expect(routeOffer(readCodexConfig(home))).toEqual({ kind: 'offer', table: 'custom', name: 'Custom', baseUrl: 'https://llm.example.com/v1', host: 'llm.example.com', keyMasked: '•••• WXYZ' })
  })

  it('removing the base URL stops selecting the provider and keeps its table', () => {
    const path = fileWith(ORIGINAL)
    writeCodexSetting(path, 'provider.base_url', null, rev(path))
    const text = readFileSync(path, 'utf8')
    expect(text).not.toContain('model_provider = "mine"')
    expect(text).toContain('[model_providers.mine]')
    expect(text).toContain(KEY)
  })

  it('refuses a part of the file it cannot change by its own line, and writes nothing', () => {
    const inline = `model_provider = "mine"\nmodel_providers = { mine = { name = "Mine", base_url = "https://a.example.com/v1" } }\n`
    const path = fileWith(inline)
    expect(() => writeCodexSetting(path, 'provider.base_url', 'https://b.example.com/v1', rev(path))).toThrow(/without touching others/)
    expect(readFileSync(path, 'utf8')).toBe(inline)
    expect(existsSync(`${path}.mousse-bak`)).toBe(false)

    const multiline = 'model = """\ngpt-5.5\n"""\n'
    const other = fileWith(multiline)
    expect(() => writeCodexSetting(other, 'model', 'gpt-6', rev(other))).toThrow(/without touching others/)
    expect(readFileSync(other, 'utf8')).toBe(multiline)
  })

  it('edits a file holding dates and times, which parse to objects of their own', () => {
    const dated = 'model = "gpt-5.5"\nreviewed = 1979-05-27\nat = 1979-05-27T07:32:00Z\nalarm = 07:32:00\n'
    const path = fileWith(dated)
    writeCodexSetting(path, 'model', 'gpt-6', rev(path))
    expect(readFileSync(path, 'utf8')).toBe(dated.replace('gpt-5.5', 'gpt-6'))
    // Removing a setting that is not there leaves the file alone.
    writeCodexSetting(path, 'profile', null, rev(path))
    expect(readFileSync(path, 'utf8')).toBe(dated.replace('gpt-5.5', 'gpt-6'))
  })

  it('keeps each line its own ending, and the comment of a removed line', () => {
    const mixed = 'model = "gpt-5.5" # mine\r\nprofile = "work"\n\n[projects."/w"]\r\ntrust_level = "trusted"\n'
    const path = fileWith(mixed)
    writeCodexSetting(path, 'model', null, rev(path))
    expect(readFileSync(path, 'utf8')).toBe('# mine\r\nprofile = "work"\n\n[projects."/w"]\r\ntrust_level = "trusted"\n')
    writeCodexSetting(path, 'sandbox_mode', 'read-only', rev(path))
    expect(readFileSync(path, 'utf8')).toBe('# mine\r\nprofile = "work"\nsandbox_mode = "read-only"\n\n[projects."/w"]\r\ntrust_level = "trusted"\n')
  })

  it("finds a table whose quoted name uses TOML's long escape", () => {
    const path = fileWith('model_provider = "caf\u00e9"\n[model_providers."caf\\U000000E9"]\nbase_url = "https://a.example.com/v1"\n')
    writeCodexSetting(path, 'provider.base_url', 'https://b.example.com/v1', rev(path))
    expect(readFileSync(path, 'utf8')).toBe('model_provider = "caf\u00e9"\n[model_providers."caf\\U000000E9"]\nbase_url = "https://b.example.com/v1"\n')
  })

  it('refuses a stale edit, a value outside a choice, and never puts a refused value in the error', () => {
    const path = fileWith(ORIGINAL)
    const before = rev(path)
    writeCodexSetting(path, 'model', 'gpt-6', before)
    expect(() => writeCodexSetting(path, 'model', 'gpt-7', before)).toThrow('File changed, reload.')
    expect(() => writeCodexSetting(path, 'sandbox_mode', 'everything', rev(path))).toThrow('Sandbox must be one of read-only, workspace-write, danger-full-access.')
    let message = ''
    try {
      writeCodexSetting(path, 'provider.api_key', `${KEY} with spaces`, rev(path))
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe("The key can't contain spaces.")
  })
})

const codexAdapter = (): ProviderAdapter => ({
  driver: 'codex',
  capabilities: new PiStubAdapter().capabilities,
  configured: () => true,
  startTurn: async () => { throw new Error('unused') },
  interrupt: async () => 'not_active'
})

describe('the gateway on a Codex home shared with the terminal', () => {
  function codexGateway(codexHome: string, stored?: Record<string, unknown>) {
    let value: unknown = stored ? { codex: { driver: 'codex', enabled: true, config: stored } } : undefined
    let seedVersion: number | undefined = stored ? 1 : undefined
    const instances = new ProviderInstanceService({
      store: { read: () => ({ instances: value, seedVersion }), write: (next) => { value = next.instances; seedVersion = next.seedVersion } },
      providerAuth: { credentials: { listProviderIds: () => [] } }
    })
    const changed = vi.fn(async () => {})
    const base = adapterDriver(codexAdapter())
    const driver = {
      ...base,
      decodeConfig: decodeCodexConfig,
      create: (context: DriverContext) => ({ ...base.create(context), modelRoute: () => codexModelRouteView(context.config.modelRoute, codexHome), modelRouteChanged: changed })
    }
    const previous = process.env.CODEX_HOME
    process.env.CODEX_HOME = codexHome
    const harness = testHarness({ drivers: [adapterDriver(new PiStubAdapter()), driver], instances, profileHome: tempDir() })
    onTestFinished(() => {
      harness.stop()
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
    })
    return { harness, changed, stored: () => ((instances.list().codex?.config ?? {}) as Record<string, unknown>) }
  }

  it.each([['provider.base_url'], ['provider.api_key']])('removing %s in Mousse also ends the route an entry agreed to on it', async (key) => {
    const codexHome = tempDir()
    writeFileSync(join(codexHome, 'config.toml'), ORIGINAL)
    const route = { kind: 'custom', table: 'mine', baseUrl: 'https://llm.example.com/v1' }
    const { harness, changed, stored } = codexGateway(codexHome, { modelRoute: route })
    expect(harness.instances.modelRoute('codex')).toMatchObject({ kind: 'custom', table: 'mine' })
    const view = harness.instances.vendorSettings('codex')!
    // Another setting leaves the agreement alone.
    await harness.instances.setVendorSetting({ instanceId: 'codex', key: 'model', value: 'gpt-6', expectedRevision: view.revision! })
    expect(stored().modelRoute).toEqual(route)
    expect(changed).not.toHaveBeenCalled()
    await harness.instances.setVendorSetting({ instanceId: 'codex', key, value: null, expectedRevision: harness.instances.vendorSettings('codex')!.revision! })
    expect(stored().modelRoute).toBeUndefined()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(harness.instances.modelRoute('codex')).toMatchObject({ kind: 'chatgpt' })
  })

  it('names, before Add, the config.toml each Codex setup will read, and adds nothing to name it', async () => {
    const codexHome = tempDir()
    const profileHome = tempDir()
    let value: unknown
    let seedVersion: number | undefined
    const instances = new ProviderInstanceService({
      store: { read: () => ({ instances: value, seedVersion }), write: (next) => { value = next.instances; seedVersion = next.seedVersion } },
      providerAuth: { credentials: { listProviderIds: () => [] } }
    })
    const base = adapterDriver(codexAdapter())
    // Codex's own rules for homes: a separate (managed) entry always has one of its own.
    const driver = { ...base, multiInstance: true, privateHome: true, privateHomeFor: (config: { setup?: string }) => (config.setup === 'managed' ? 'required' as const : 'allowed' as const), decodeConfig: decodeCodexConfig }
    const previous = process.env.CODEX_HOME
    process.env.CODEX_HOME = codexHome
    const harness = testHarness({ drivers: [adapterDriver(new PiStubAdapter()), driver], instances, profileHome })
    onTestFinished(() => {
      harness.stop()
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
    })
    const entries = () => Object.keys(instances.list()).sort()
    const before = entries()

    // The user's own Codex is already added: "Use my existing Codex setup" names their config.toml and that entry.
    expect(harness.instances.vendorSettings('codex')).toMatchObject({ path: join(codexHome, 'config.toml'), shared: true })
    const separate = harness.instances.addPreview({ driver: 'codex', config: { displayName: 'Codex', setup: 'managed' } })
    const existing = harness.instances.addPreview({ driver: 'codex', config: { displayName: 'Codex 2', setup: 'existing', home: 'default' } })
    expect(existing).toEqual({ settingsFile: { path: join(codexHome, 'config.toml'), shared: true }, addedAs: { instanceId: 'codex', displayName: 'Test codex' } })
    // A separate Codex reads its own file, in a folder of its own, which no entry reads yet.
    expect(separate.settingsFile).toMatchObject({ shared: false })
    expect(separate.settingsFile!.path.startsWith(profileHome)).toBe(true)
    expect(separate).not.toHaveProperty('addedAs')
    // Naming them added nothing and made no folder.
    expect(entries()).toEqual(before)
    expect(existsSync(join(separate.settingsFile!.path, '..'))).toBe(false)

    // Added, each reads the file it was named with.
    const added = await harness.instances.add({ driver: 'codex', config: { displayName: 'Codex', setup: 'managed' } })
    expect(harness.instances.vendorSettings(added.instanceId)?.path).toBe(separate.settingsFile!.path)
    // Another separate Codex gets a folder of its own again.
    expect(harness.instances.addPreview({ driver: 'codex', config: { displayName: 'Codex', setup: 'managed' } }).settingsFile!.path).not.toBe(separate.settingsFile!.path)
  })

  it("names Codex, writes at once, and answers with the key masked", async () => {
    const codexHome = tempDir()
    const path = join(codexHome, 'config.toml')
    writeFileSync(path, ORIGINAL)
    let value: unknown
    let seedVersion: number | undefined
    const instances = new ProviderInstanceService({
      store: { read: () => ({ instances: value, seedVersion }), write: (next) => { value = next.instances; seedVersion = next.seedVersion } },
      providerAuth: { credentials: { listProviderIds: () => [] } }
    })
    // The user's own Codex home, pointed at a temporary folder: nothing here touches the real ~/.codex.
    const previous = process.env.CODEX_HOME
    process.env.CODEX_HOME = codexHome
    const harness = testHarness({ drivers: [adapterDriver(new PiStubAdapter()), adapterDriver(codexAdapter())], instances, profileHome: tempDir() })
    onTestFinished(() => {
      harness.stop()
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
    })
    const view = harness.instances.vendorSettings('codex')
    expect(view).toMatchObject({ vendor: 'Codex', path, shared: true })
    const next = await harness.instances.setVendorSetting({ instanceId: 'codex', key: 'provider.api_key', value: 'sk-codex-new-key-1234', expectedRevision: view!.revision! })
    expect(readFileSync(path, 'utf8')).toContain('experimental_bearer_token = "sk-codex-new-key-1234"')
    expect(JSON.stringify(next)).not.toContain('new-key')
    expect(next.entries).toContainEqual({ key: 'provider.api_key', label: 'API key', secret: true, masked: '•••• 1234' })
  })
})
