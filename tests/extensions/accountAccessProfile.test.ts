/**
 * The account limits as the real profile connects them: without one of the connections in `MmsProfileServices` (or a
 * workflow's) a test here fails. The extension is a real package with a real stdio server that reports the
 * accounts its own process was given.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withAccountChoice } from '../../src/mms/extensions/ExtensionStateStore'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { writeProfileSecret } from '../../src/mms/profiles/secrets'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import type { ExtensionPanelOwner } from '../../src/mms/extensions/ExtensionPanelSessionService'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import { ACCOUNTS_ENGINE, accountsManifest, authorityOf, EXT_ID, packageZip } from './extensionFixtures'

const SERVER = `ext:${EXT_ID}:engine`
const ASHA = 'asha.rao@example.com'
const ORDERS = 'orders@tinyteashop.example'
const MIRA = 'mira'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function profile() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-accounts-')))
  cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  const services = new MmsProfileServices(MousseConfigStore.loadProfile(home), { homeDir: home, repoRoot: home, headless: true }, null, home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID() })
  cleanup.push(() => services.stop())
  vi.spyOn(services.harness, 'checkPolicy').mockReturnValue({ ok: true })
  vi.spyOn(services.harness, 'nativeToolNames').mockReturnValue({ ok: true, names: [] })
  await services.extensions.ready
  const { store, installer, accounts } = services.extensions
  const install = async () => {
    const path = join(home, 'acme.mousse-ext')
    writeFileSync(path, packageZip(accountsManifest(), { 'bin/engine.mjs': ACCOUNTS_ENGINE }))
    await installer.install({ source: 'local', path, approvedAuthority: authorityOf(accountsManifest()) })
  }
  return {
    services, store, install,
    connect: (...emails: string[]) => writeProfileSecret(home, `ext.${EXT_ID}.accounts`, JSON.stringify({ version: 1, default: emails[0], accounts: emails.map((email) => ({ email, method: 'app-password', appPassword: 'pw', addedAt: '2026-12-01T00:00:00.000Z' })) })),
    disconnect: (email: string) => accounts!.remove(store.getInstalled(EXT_ID)!, 'accounts', email),
    choose: (emails: string[], botId?: string) => store.updateAccess(EXT_ID, (access) => withAccountChoice(access, emails, botId)),
    uninstall: () => installer.uninstall({ extensionId: EXT_ID, expectedGeneration: store.getInstalled(EXT_ID)!.generation, removeData: false }),
    chosen: (botId?: string) => services.extensions.bridge.accountsOf(EXT_ID, botId ? { ownerKind: 'bot', ownerId: botId } : { ownerKind: 'thread', ownerId: 'any' })
  }
}
type Profile = Awaited<ReturnType<typeof profile>>

function addBot({ services }: Profile): void {
  const definition: BotDefinition = {
    format: 2, id: MIRA, name: 'Mira', description: 'test', look: { colour: 'coral', accessory: 'none' },
    owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, role: 'test',
    main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } },
    context: [], triggers: { manual: true },
    permissions: { tools: [], appTools: [], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 60_000 }, audience: 'owner' }
  }
  const draft = services.personalBots!.save(definition)
  services.personalBots!.publish(MIRA, draft.draftHash)
}

/** Moves the bot as two computers do: the bundle and files in chunks, the import, then the source lets go. */
async function move(from: Profile, to: Profile): Promise<void> {
  const [source, target] = [from.services.personalBots!.service, to.services.personalBots!.service]
  const transferId = `trf_${randomUUID().slice(0, 8)}`
  const prepared = await source.transferPrepare(MIRA, transferId, 'local')
  for (const item of [{ kind: 'bundle' as const, size: prepared.bundleSize }, ...prepared.files.map((file) => ({ kind: 'file' as const, path: file.path, size: file.size }))]) {
    for (let offset = 0, done = false; !done;) {
      const chunk = source.transferRead(MIRA, transferId, item.kind, 'path' in item ? item.path : undefined, offset)
      target.transferImportStage(transferId, { ...item, offset: chunk.offset, dataB64: chunk.dataB64 })
      done = chunk.done
      offset = chunk.offset + Buffer.from(chunk.dataB64, 'base64').length
    }
  }
  expect(await target.transferImportCommit(transferId, { bundleSize: prepared.bundleSize, bundleSha256: prepared.bundleSha256, fileCount: prepared.files.length })).toMatchObject({ imported: true })
  await source.transferFinalize(MIRA, transferId, 'commit', 'local')
}

describe('account limits in the real profile', () => {
  it('a moved bot keeps its limit, also from and through a computer where the extension is not installed', async () => {
    const [first, between, last] = [await profile(), await profile(), await profile()]
    await first.install()
    first.connect(ASHA, ORDERS)
    addBot(first)
    await first.choose([ORDERS], MIRA)
    await first.uninstall()

    await move(first, between)
    expect(between.store.getInstalled(EXT_ID)).toBeUndefined()
    await move(between, last)
    await last.install()
    last.connect(ASHA, ORDERS)
    expect(last.chosen(MIRA)).toEqual([ORDERS])
    expect(last.chosen()).toBeUndefined()
  }, 60_000)

  it('a damaged choice moves as no account', async () => {
    const [from, to] = [await profile(), await profile()]
    addBot(from)
    writeFileSync(from.store.accessFile(EXT_ID), '{"bots":{"mira":["ord')
    await move(from, to)
    await to.install()
    to.connect(ASHA, ORDERS)
    expect(to.chosen(MIRA)).toEqual([])
  }, 60_000)

  it('a disconnected account leaves the choices, so connecting it again gives it to nobody', async () => {
    const here = await profile()
    await here.install()
    here.connect(ASHA, ORDERS)
    await here.choose([ORDERS], MIRA)
    await here.disconnect(ORDERS)
    here.connect(ASHA, ORDERS)
    expect(here.chosen(MIRA)).toEqual([])
  }, 60_000)

  it("a call is given its caller's accounts: a thread's, a bot's own chat's, a panel's and a workflow's", async () => {
    const here = await profile()
    const { services } = here
    const { integrations } = services.settings.get()
    services.settings.set({ integrations: { ...integrations, mcp: { ...integrations.mcp, enabled: true, enableForMainAgent: true, enableForAgents: { ...integrations.mcp.enableForAgents, mousse: true } } } })
    await here.install()
    here.connect(ASHA, ORDERS)
    addBot(here)
    await here.choose([ASHA])
    await here.choose([ORDERS], MIRA)
    const bot: ExtensionPanelOwner = { ownerKind: 'bot', ownerId: MIRA }
    const thread = services.threads.createThread('Mine', undefined, undefined, { started: true }).id
    const chat = services.personalBots!.ensureHome(MIRA, 'Mira')
    // The bot's own thread is the bot's, also when it opens a panel.
    expect(services.extensionPanelOwnerOf(chat)).toEqual(bot)
    expect(services.extensionPanelOwnerOf(thread)).toEqual({ ownerKind: 'thread', ownerId: thread })

    const tool = (await services.mcpManager.listTools(SERVER)).find((entry) => entry.toolName === 'who')!
    const emails = (text: string) => (JSON.parse(text) as { emails: string[] }).emails
    vi.spyOn(services.runEngine.store, 'getRun').mockImplementation((id) => ({ threadId: id }) as never)
    const asRun = async (runId: string) => emails((await services.mcpManager.callTool(tool.providerName, {}, undefined, undefined, { kind: 'main', runId })).text)
    expect([await asRun(thread), await asRun(chat)]).toEqual([[ASHA], [ORDERS]])

    vi.spyOn(services.personalBots!, 'extensionToolLevel').mockReturnValue('allowed')
    const { callExtensionPanelTool } = services as unknown as { callExtensionPanelTool(...args: unknown[]): Promise<{ content: Array<{ text: string }> }> }
    const dispatch = { extensionId: EXT_ID, generation: 1, serverId: 'engine', toolName: 'who', assertActive: () => undefined }
    const asPanel = async (owner: ExtensionPanelOwner) => emails((await callExtensionPanelTool.call(services, { providerName: tool.providerName, readOnly: true }, {}, {}, owner, dispatch)).content[0]!.text)
    expect([await asPanel({ ownerKind: 'thread', ownerId: thread }), await asPanel(bot)]).toEqual([[ASHA], [ORDERS]])

    // A workflow's step, admitted by a run the engine would check (`scope`).
    const { workflowIntegrations } = services.platform
    const pin = { requestedServerId: SERVER, installationId: SERVER, toolName: 'who', configRevision: tool.configRevision, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema }
    vi.spyOn(workflowIntegrations as unknown as { scope(): Promise<unknown> }, 'scope').mockResolvedValue({ bindings: { mcpTools: [pin] }, projectPath: undefined })
    const asWorkflow = async (threadId: string) => emails(((await workflowIntegrations.mcp.invoke({
      serverId: SERVER, toolName: 'who', input: {}, signal: new AbortController().signal, context: { threadId, runId: 'no-such-run' },
      policy: { allowedTools: [`mcp:${SERVER}/who`], allowedCapabilities: ['mcp.invoke'], allowedEffects: ['external'] }
    } as never)) as { output: { text: string } }).output.text)
    expect([await asWorkflow(thread), await asWorkflow(chat)]).toEqual([[ASHA], [ORDERS]])
  }, 60_000)

  it('panel sessions follow the choice: apart while it differs, ended when it changes, and events carry their set', async () => {
    const here = await profile()
    const { panels } = here.services.extensionPanels
    await here.install()
    const bot: ExtensionPanelOwner = { ownerKind: 'bot', ownerId: MIRA }
    const scope = () => panels.sessionKeyFor(EXT_ID, { id: 'mail', scope: 'profile' }, bot).scopeKind
    expect(scope()).toBe('profile')
    await here.choose([ORDERS], MIRA)
    expect(scope()).toBe('bot')
    const dropped = vi.spyOn(panels, 'dropAccountSessions')
    await here.services.extensions.accountsChanged!(EXT_ID, MIRA)
    await here.services.extensions.accountsChanged!(EXT_ID, undefined)
    expect(dropped.mock.calls).toEqual([[EXT_ID, 'bot', MIRA], [EXT_ID, 'thread', undefined]])
    const pushed = vi.spyOn(panels, 'pushPanelEvent').mockResolvedValue({ seq: 1, delivered: 0 })
    ;(here.services.mcpManager as unknown as { extensionPanelEvent(...args: unknown[]): void }).extensionPanelEvent(EXT_ID, { panelId: 'mail' }, 'its-set')
    expect(pushed).toHaveBeenCalledWith(EXT_ID, { panelId: 'mail' }, 'its-set')
  }, 60_000)
})
