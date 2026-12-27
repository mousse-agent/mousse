/**
 * Slice 4: panel sessions (keys, durable files, live events, leases), revocable media leases, the MCP session context
 * and panel-event routing, and the agent summon tools (`extension_panel_list` / `extension_panel_open`).
 */
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { testProfileContext } from '../fixtures/agent-platform/integrations/helpers'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { validateExtensionManifest } from '../../src/shared/extensions/manifest'
import type { InstalledExtensionRecord } from '../../src/shared/extensions/types'
import { EXTENSION_PANEL_EVENT_MAX_BYTES } from '../../src/shared/extensions/types'
import { ExtensionMediaLeaseStore, EXTENSION_MEDIA_PIECE_MAX_BYTES } from '../../src/mms/extensions/ExtensionMediaLeaseStore'
import {
  ExtensionPanelSessionService,
  EXTENSION_PANEL_REPLAY_RING_SIZE,
  parsePanelSessionKey,
  type ExtensionPanelGuiConnection,
  type ExtensionPanelOwner
} from '../../src/mms/extensions/ExtensionPanelSessionService'
import { McpManager, type InjectedMcpClient, type McpClientFactory, withExtensionSessionMeta, EXTENSION_SESSION_META_KEY } from '../../src/mms/integrations/mcp/McpManager'
import { extensionPanelTools } from '../../src/mms/run/mcp/appTools/extensions'
import { registerPanelMethods } from '../../src/mms/extensions/registerPanelMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { useExtensionsStore } from '../../src/renderer/stores/extensionsStore'
import type { ExtensionSummonablePanel, ExtensionToolHost } from '../../src/mms/run/mcp/appTools/host'
import { settingsStore, testServerConfig } from '../fixtures/agent-platform/integrations/helpers'

const EXT = 'acme.video'
const OTHER = 'acme.other'
const SHA = 'a'.repeat(64)

function panelManifest(id = EXT): Record<string, any> {
  return {
    schemaVersion: 1,
    id,
    name: id === EXT ? 'Acme Video' : 'Other',
    version: '1.0.0',
    publisher: 'acme',
    engines: { mousse: '>=0.2.1' },
    permissions: ['sidePanel', 'sidePanel:media', 'agent:summon-panel', 'mcp:local-process'],
    contributes: {
      mcpServers: [{ id: 'engine', transport: 'stdio', command: '${extensionRoot}/bin/server.sh' }],
      sidePanels: [
        {
          id: 'studio',
          title: 'Studio',
          entry: 'panel/index.html',
          summonable: true,
          summonDescription: 'Edit a video',
          summonPayloadSchema: { type: 'object', required: ['clip'], properties: { clip: { type: 'string' } }, additionalProperties: false },
          capabilities: { media: true }
        },
        { id: 'shared', title: 'Shared', entry: 'panel/shared.html', scope: 'profile' }
      ]
    }
  }
}

function recordOf(manifest: Record<string, any>, generation = 1): InstalledExtensionRecord {
  const result = validateExtensionManifest(manifest)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return {
    extensionId: manifest.id,
    version: manifest.version,
    generation,
    status: 'ready',
    source: 'local',
    trustTier: 'local',
    target: 'any',
    sha256: SHA,
    manifest: result.manifest ?? manifest,
    ignoredContributions: [],
    approvedAuthority: result.authority,
    threadPolicy: 'all',
    autoUpdate: false,
    installedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z'
  } as unknown as InstalledExtensionRecord
}

interface Window extends ExtensionPanelGuiConnection {
  sent: Array<{ type: string; data: any }>
  close(): void
}

function windowConnection(id: string): Window {
  const controller = new AbortController()
  const sent: Window['sent'] = []
  return {
    id,
    sent,
    lifetime: controller.signal,
    emit: async (type, data) => {
      sent.push({ type, data })
    },
    close: () => controller.abort()
  }
}

describe('extension panel sessions', () => {
  let root: string
  let records: Map<string, InstalledExtensionRecord>
  let media: ExtensionMediaLeaseStore
  let panels: ExtensionPanelSessionService
  let active: Set<string>
  let eligible: (extensionId: string, owner: ExtensionPanelOwner) => boolean
  let ids = 0
  /** Which of the extension's accounts each owner may use: '' for all of them. */
  let accountsOf: (owner: ExtensionPanelOwner) => string

  beforeEach(async () => {
    accountsOf = () => ''
    root = await mkdtemp(join(tmpdir(), 'mousse-panels-'))
    const blob = join(root, 'blobs', SHA)
    await mkdir(join(blob, 'panel'), { recursive: true })
    await writeFile(join(blob, 'panel', 'index.html'), '<h1>studio</h1>')
    await writeFile(join(blob, 'secret.txt'), 'not for the panel')
    records = new Map([[EXT, recordOf(panelManifest())], [OTHER, recordOf(panelManifest(OTHER))]])
    active = new Set([`${EXT}@1`, `${OTHER}@1`])
    eligible = (_id, owner) => owner.ownerKind === 'thread' || owner.ownerId === 'bot-a'
    media = new ExtensionMediaLeaseStore()
    panels = new ExtensionPanelSessionService({
      profileId: 'p1',
      sessionsDir: join(root, 'sessions'),
      media,
      getRecord: (id) => records.get(id),
      isGenerationActive: (id, generation) => active.has(`${id}@${generation}`),
      blobDir: (sha) => join(root, 'blobs', sha),
      isOwnerEligible: (id, owner) => eligible(id, owner),
      accountsKeyOf: (_id, owner) => accountsOf(owner),
      workspaceRootOf: (owner) => (owner.ownerKind === 'thread' ? `/work/${owner.ownerId}` : undefined),
      writeIntervalMs: 0,
      newId: () => `id-${++ids}`
    })
  })
  afterEach(async () => {
    await panels.dispose()
    await rm(root, { recursive: true, force: true })
  })

  const attach = (owner: ExtensionPanelOwner, connection: ExtensionPanelGuiConnection, extra: { panelId?: string; sinceSeq?: number; extensionId?: string } = {}) =>
    panels.attach(
      { extensionId: extra.extensionId ?? EXT, panelId: extra.panelId ?? 'studio', ...owner, windowId: 'w1', bindingEpoch: 3, profileId: 'p1', ...(extra.sinceSeq !== undefined ? { sinceSeq: extra.sinceSeq } : {}) },
      connection
    )

  describe('session keys', () => {
    it('keeps one session per thread and per bot, in Windows-safe files', async () => {
      const keys = new Set<string>()
      for (const owner of [
        { ownerKind: 'thread', ownerId: 't1' },
        { ownerKind: 'thread', ownerId: 't2' },
        { ownerKind: 'bot', ownerId: 'bot-a' }
      ] as ExtensionPanelOwner[]) {
        const opened = await panels.openPanel(owner, { extensionId: EXT, panelId: 'studio', payload: { clip: owner.ownerId } })
        keys.add(opened.sessionKey)
        expect(parsePanelSessionKey(opened.sessionKey)).toMatchObject({ extensionId: EXT, panelId: 'studio', scopeKind: owner.ownerKind, scopeId: owner.ownerId })
      }
      expect(keys.size).toBe(3)
      await panels.flush()
      const t1 = await panels.listSessions({ ownerKind: 'thread', ownerId: 't1' })
      expect(t1.map((session) => session.initialPayload)).toEqual([{ clip: 't1' }])

      // Every file and folder name is hex or `<scope>-<hex>.json`: no `:`, `/`, `\`, `.` from the ids.
      const names: string[] = []
      const walk = async (dir: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          names.push(entry.name)
          if (entry.isDirectory()) await walk(join(dir, entry.name))
        }
      }
      await walk(join(root, 'sessions'))
      expect(names.length).toBeGreaterThan(0)
      for (const name of names) expect(name).toMatch(/^(?:(?:ext|panel)-)?[0-9a-f]+$|^(?:thread|bot|profile)-[0-9a-f]+\.json$/)
    })

    it('shares a profile-scoped panel across owners and refuses a bot that is not connected', async () => {
      const a = await panels.openPanel({ ownerKind: 'thread', ownerId: 't1' }, { extensionId: EXT, panelId: 'shared' })
      const b = await panels.openPanel({ ownerKind: 'bot', ownerId: 'bot-a' }, { extensionId: EXT, panelId: 'shared' })
      expect(a.sessionKey).toBe(b.sessionKey)
      expect(a.sessionKey).toBe(`${EXT}/shared/profile:p1`)
      await expect(panels.openPanel({ ownerKind: 'bot', ownerId: 'bot-b' }, { extensionId: EXT, panelId: 'studio' })).rejects.toMatchObject({ code: 'not_eligible' })
    })

    it('deletes an owner\'s session files with the owner', async () => {
      await panels.openPanel({ ownerKind: 'thread', ownerId: 't1' }, { extensionId: EXT, panelId: 'studio' })
      await panels.openPanel({ ownerKind: 'thread', ownerId: 't2' }, { extensionId: EXT, panelId: 'studio' })
      await panels.flush()
      expect(await panels.deleteOwnerSessions('thread', 't1')).toBe(1)
      expect((await panels.listSessions()).map((session) => session.key.scopeId)).toEqual(['t2'])
    })
  })

  describe('the window', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
      useExtensionsStore.setState(useExtensionsStore.getInitialState(), true)
    })

    it('shows a panel it opens and drops one it closes, by the service\'s own answers', async () => {
      const domains = new DomainHandlerRegistry()
      registerPanelMethods(domains, async () => ({ panels, media }))
      const context = {
        connection: {
          id: 'w', clientType: 'gui', capabilities: new Set(), binding: { profileId: 'p1', epoch: 3 }, lifetime: new AbortController().signal,
          emitConnectionEvent: async (type: string, data: never) => { if (type === 'extension.panelCommand') useExtensionsStore.getState().handlePanelCommand(data) }
        }
      } as unknown as HandlerContext
      const call = (method: string) => (params: unknown) => domains.dispatch(context, `extensions.panel.${method}`, params)
      vi.stubGlobal('window', { mousse: { extensions: { panel: { listSessions: call('listSessions'), open: call('open'), close: call('close') } } } })
      const store = useExtensionsStore.getState
      const shown = () => store().openSessions.map((session) => session.sessionKey)

      await store().openPanel({ extensionId: EXT, panelId: 'studio', ownerKind: 'thread', ownerId: 't1' })
      const studio = `${EXT}/studio/thread:t1`
      expect(shown()).toEqual([studio])
      expect(store().activePanelSessionByOwner).toEqual({ 'thread:t1': studio })

      await store().closePanel(studio)
      expect(shown()).toEqual([])
      expect(await panels.listSessions()).toEqual([])

      // Opened without switching to it.
      await store().openPanel({ extensionId: EXT, panelId: 'studio', ownerKind: 'thread', ownerId: 't1', focus: false })
      expect(shown()).toEqual([studio])
      expect(store().activePanelSessionByOwner).toEqual({})
    })
  })

  describe('attachment leases', () => {
    it('serves package files only inside the panel folder, under a live lease of the holding window', async () => {
      const win = windowConnection('c1')
      const grant = await attach({ ownerKind: 'thread', ownerId: 't1' }, win)
      expect(grant).toMatchObject({ entry: 'panel/index.html', capabilities: { media: true }, seq: 0 })
      const asset = await panels.readPackageAsset(grant.lease.leaseId, 'panel/index.html', { connectionId: 'c1', bindingEpoch: 3 })
      expect(Buffer.from(asset.data, 'base64').toString()).toBe('<h1>studio</h1>')
      expect(asset.mimeType).toBe('text/html')
      await expect(panels.readPackageAsset(grant.lease.leaseId, 'secret.txt', { connectionId: 'c1' })).rejects.toMatchObject({ code: 'asset_rejected' })
      await expect(panels.readPackageAsset(grant.lease.leaseId, '../x', { connectionId: 'c1' })).rejects.toMatchObject({ code: 'asset_rejected' })
      await expect(panels.readPackageAsset(grant.lease.leaseId, 'panel/index.html', { connectionId: 'c2' })).rejects.toMatchObject({ code: 'not_owner' })
      await expect(panels.readPackageAsset(grant.lease.leaseId, 'panel/index.html', { connectionId: 'c1', bindingEpoch: 4 })).rejects.toMatchObject({ code: 'lease_stale' })
      // A stale lease stays revoked.
      await expect(panels.readPackageAsset(grant.lease.leaseId, 'panel/index.html', { connectionId: 'c1', bindingEpoch: 3 })).rejects.toMatchObject({ code: 'lease_unknown' })
    })

    it('ends every lease when the extension is torn down or the window closes', async () => {
      const win = windowConnection('c1')
      const one = await attach({ ownerKind: 'thread', ownerId: 't1' }, win)
      await panels.teardownExtension(EXT, 1, 'disabled')
      expect(() => panels.liveLease(one.lease.leaseId)).toThrow()
      expect(media.isActive(one.lease.leaseId)).toBe(false)
      expect(win.sent.at(-1)).toMatchObject({ data: { kind: 'teardown', extensionId: EXT, generation: 1 } })
      const two = await attach({ ownerKind: 'thread', ownerId: 't1' }, win)
      win.close()
      expect(() => panels.liveLease(two.lease.leaseId)).toThrow()
    })
  })

  describe('live events', () => {
    it('sequences events, keeps a bounded replay ring and replays what a view missed', async () => {
      const opened = await panels.openPanel({ ownerKind: 'thread', ownerId: 't1' }, { extensionId: EXT, panelId: 'studio' })
      for (let i = 0; i < EXTENSION_PANEL_REPLAY_RING_SIZE + 6; i++) {
        const { seq } = await panels.pushPanelEvent(EXT, { panelId: 'studio', sessionKey: opened.sessionKey, event: 'tick', payload: { i }, snapshot: { last: i } })
        expect(seq).toBe(i + 1)
      }
      const ring = panels.replay(opened.sessionKey, 0)
      expect(ring).toHaveLength(EXTENSION_PANEL_REPLAY_RING_SIZE)
      expect(ring[0]!.seq).toBe(7)
      const grant = await attach({ ownerKind: 'thread', ownerId: 't1' }, windowConnection('c1'), { sinceSeq: 68 })
      expect(grant.seq).toBe(70)
      expect(grant.snapshot).toEqual({ last: 69 })
      expect(grant.replay.map((event) => event.seq)).toEqual([69, 70])
    })

    it('refuses oversize events, spoofed sessions and unknown sessions', async () => {
      const opened = await panels.openPanel({ ownerKind: 'thread', ownerId: 't1' }, { extensionId: EXT, panelId: 'studio' })
      const big = 'x'.repeat(EXTENSION_PANEL_EVENT_MAX_BYTES + 1)
      await expect(panels.pushPanelEvent(EXT, { panelId: 'studio', sessionKey: opened.sessionKey, event: 'e', payload: big })).rejects.toMatchObject({ code: 'too_large' })
      // Another extension cannot push into this session, whatever it names.
      await expect(panels.pushPanelEvent(OTHER, { panelId: 'studio', sessionKey: opened.sessionKey, event: 'e' })).rejects.toMatchObject({ code: 'not_owner' })
      await expect(panels.pushPanelEvent(EXT, { panelId: 'shared', sessionKey: opened.sessionKey, event: 'e' })).rejects.toMatchObject({ code: 'not_owner' })
      await expect(panels.pushPanelEvent(EXT, { panelId: 'studio', sessionKey: `${EXT}/studio/thread:nobody`, event: 'e' })).rejects.toMatchObject({ code: 'session_unknown' })
    })

    it('delivers only to windows holding a live lease on that session', async () => {
      const holder = windowConnection('c1')
      const bystander = windowConnection('c2')
      const otherThread = windowConnection('c3')
      panels.noteConnection(bystander)
      const grant = await attach({ ownerKind: 'thread', ownerId: 't1' }, holder)
      await attach({ ownerKind: 'thread', ownerId: 't2' }, otherThread)
      const before = { holder: holder.sent.length, bystander: bystander.sent.length, other: otherThread.sent.length }
      const result = await panels.pushPanelEvent(EXT, { panelId: 'studio', sessionKey: grant.session.sessionKey, event: 'progress', payload: { pct: 50 } })
      expect(result.delivered).toBe(1)
      expect(holder.sent.slice(before.holder)).toEqual([{ type: 'extension.panelEvent', data: expect.objectContaining({ seq: 1, event: 'progress', payload: { pct: 50 } }) }])
      expect(bystander.sent.length).toBe(before.bystander)
      expect(otherThread.sent.length).toBe(before.other)
      panels.detach(grant.lease.leaseId, 'c1')
      expect((await panels.pushPanelEvent(EXT, { panelId: 'studio', sessionKey: grant.session.sessionKey, event: 'progress' })).delivered).toBe(0)
    })
  })

  describe('media leases', () => {
    it('reads registered files in bounded pieces, refuses a changed file and stops on revoke', async () => {
      const grant = await attach({ ownerKind: 'thread', ownerId: 't1' }, windowConnection('c1'))
      const file = join(root, 'clip.mp4')
      const bytes = Buffer.alloc(EXTENSION_MEDIA_PIECE_MAX_BYTES + 1000, 7)
      await writeFile(file, bytes)
      await expect(media.registerFiles(grant.lease.leaseId, [join(root, 'secret.txt')])).rejects.toMatchObject({ code: 'file_rejected' })
      await expect(media.registerFiles(grant.lease.leaseId, ['clip.mp4'])).rejects.toMatchObject({ code: 'file_rejected' })
      const [asset] = await media.registerFiles(grant.lease.leaseId, [file])
      expect(asset).toMatchObject({ name: 'clip.mp4', mimeType: 'video/mp4', size: bytes.length })
      expect(asset!.assetId).toMatch(/^[A-Za-z0-9_-]{1,128}$/)

      const first = await media.readMediaPiece({ leaseId: grant.lease.leaseId, assetId: asset!.assetId, offset: 0, length: 1024 * 1024 })
      expect(Buffer.from(first.data, 'base64').length).toBe(EXTENSION_MEDIA_PIECE_MAX_BYTES)
      const rest = await media.readMediaPiece({ leaseId: grant.lease.leaseId, assetId: asset!.assetId, offset: EXTENSION_MEDIA_PIECE_MAX_BYTES, length: 1024 * 1024 })
      expect(Buffer.from(rest.data, 'base64').length).toBe(1000)
      const info = await media.readMediaPiece({ leaseId: grant.lease.leaseId, assetId: asset!.assetId, offset: 0, length: 0 })
      expect(info).toMatchObject({ data: '', size: bytes.length, mimeType: 'video/mp4' })

      // Rewritten behind the lease: refused, never other bytes.
      await writeFile(file, Buffer.alloc(10, 1))
      await utimes(file, new Date(), new Date(Date.now() + 5000))
      await expect(media.readMediaPiece({ leaseId: grant.lease.leaseId, assetId: asset!.assetId, offset: 0, length: 10 })).rejects.toMatchObject({ code: 'file_changed' })

      await writeFile(join(root, 'b.mp3'), 'abc')
      const [song] = await media.registerFiles(grant.lease.leaseId, [join(root, 'b.mp3')])
      await panels.closePanel(grant.session.sessionKey)
      await expect(media.readMediaPiece({ leaseId: grant.lease.leaseId, assetId: song!.assetId, offset: 0, length: 3 })).rejects.toMatchObject({ code: 'lease_revoked' })
    })
  })

  describe('MCP session context', () => {
    it('names the owner\'s open session for an agent call', async () => {
      // Nothing open: the first approved panel's session.
      expect(panels.agentSessionMeta(EXT, { ownerKind: 'thread', ownerId: 't1' })).toMatchObject({ sessionKey: `${EXT}/studio/thread:t1` })
      const opened = await panels.openPanel({ ownerKind: 'thread', ownerId: 't1' }, { extensionId: EXT, panelId: 'shared' })
      expect(panels.agentSessionMeta(EXT, { ownerKind: 'thread', ownerId: 't1' })).toEqual({
        extensionId: EXT,
        sessionKey: opened.sessionKey,
        ownerKind: 'thread',
        ownerId: 't1',
        workspaceRoot: '/work/t1'
      })
      expect(opened.sessionKey).toBe(`${EXT}/shared/profile:p1`)
      active.clear()
      expect(panels.agentSessionMeta(EXT, { ownerKind: 'thread', ownerId: 't1' })).toBeUndefined()
    })

    it('runs a panel tool call with the session meta and asks a click for a mutating tool', async () => {
      const calls: unknown[] = []
      const tools = new ExtensionPanelSessionService({
        profileId: 'p1',
        sessionsDir: join(root, 'sessions2'),
        media,
        getRecord: (id) => records.get(id),
        isGenerationActive: () => true,
        blobDir: (sha) => join(root, 'blobs', sha),
        describeTool: async (_id, _server, toolName) => ({ providerName: `p_${toolName}`, readOnly: toolName === 'peek' }),
        callTool: async (tool, args, session) => {
          calls.push({ tool, args, session })
          return { isError: false, content: [] }
        }
      })
      const grant = await tools.attach({ extensionId: EXT, panelId: 'studio', ownerKind: 'thread', ownerId: 't1', windowId: 'w', bindingEpoch: 1, profileId: 'p1' }, windowConnection('c1'))
      const call = (toolName: string, userGesture: boolean, serverId = 'engine') => tools.invokeTool({ leaseId: grant.lease.leaseId, serverId, toolName, args: { a: 1 }, userGesture }, { connectionId: 'c1' })
      await expect(call('render', false)).rejects.toMatchObject({ code: 'needs_gesture' })
      await expect(call('peek', false, 'elsewhere')).rejects.toMatchObject({ code: 'unknown_server' })
      await call('peek', false)
      await call('render', true)
      expect(calls).toHaveLength(2)
      expect(calls[1]).toMatchObject({ tool: { providerName: 'p_render' }, session: { extensionId: EXT, sessionKey: grant.session.sessionKey, ownerKind: 'thread', ownerId: 't1' } })
      await tools.dispose()
    })

    it('R3: hands the owner and a pin to the dispatcher, whose last check refuses once the owner lost the extension', async () => {
      let connected = true
      const seen: Array<{ owner: ExtensionPanelOwner; generation: number; serverId: string; toolName: string }> = []
      const tools = new ExtensionPanelSessionService({
        profileId: 'p1',
        sessionsDir: join(root, 'sessions3'),
        media,
        getRecord: (id) => records.get(id),
        isGenerationActive: () => true,
        blobDir: (sha) => join(root, 'blobs', sha),
        isOwnerEligible: () => connected,
        isOwnerEligibleNow: () => connected,
        describeTool: async (_id, _server, toolName) => ({ providerName: `p_${toolName}`, readOnly: false }),
        callTool: async (_tool, _args, _session, owner, dispatch) => {
          seen.push({ owner, generation: dispatch.generation, serverId: dispatch.serverId, toolName: dispatch.toolName })
          // The bot is disconnected while its rules were read: the pin's last check refuses before anything is sent.
          if (dispatch.toolName === 'late') connected = false
          dispatch.assertActive()
          return { isError: false, content: [] }
        }
      })
      const grant = await tools.attach({ extensionId: EXT, panelId: 'studio', ownerKind: 'bot', ownerId: 'bot-a', windowId: 'w', bindingEpoch: 1, profileId: 'p1' }, windowConnection('c1'))
      const call = (toolName: string) => tools.invokeTool({ leaseId: grant.lease.leaseId, serverId: 'engine', toolName, userGesture: true }, { connectionId: 'c1' })
      await call('render')
      expect(seen[0]).toEqual({ owner: { ownerKind: 'bot', ownerId: 'bot-a' }, generation: 1, serverId: 'engine', toolName: 'render' })
      await expect(call('late')).rejects.toMatchObject({ code: 'lease_stale' })
      // The lease is gone with the connection: every later call is refused before the dispatcher.
      await expect(call('render')).rejects.toMatchObject({ code: 'lease_unknown' })
      expect(seen).toHaveLength(2)
      await tools.dispose()
    })
  })

  describe("owners that may use other accounts of the extension", () => {
    const thread: ExtensionPanelOwner = { ownerKind: 'thread', ownerId: 't1' }
    const bot: ExtensionPanelOwner = { ownerKind: 'bot', ownerId: 'bot-a' }

    it('a limited owner never shares the profile-wide session, nor sees it listed', async () => {
      accountsOf = (owner) => (owner.ownerKind === 'bot' ? 'only-orders' : '')
      const shared = await panels.openPanel(thread, { extensionId: EXT, panelId: 'shared' })
      expect((await panels.listSessions(bot)).map((session) => session.sessionKey)).toEqual([])
      const own = await panels.openPanel(bot, { extensionId: EXT, panelId: 'shared' })
      expect([shared.sessionKey, own.sessionKey]).toEqual([`${EXT}/shared/profile:p1`, `${EXT}/shared/bot:bot-a`])
      expect((await panels.listSessions(bot)).map((session) => session.sessionKey)).toEqual([own.sessionKey])
    })

    it("a session takes events only from a server that was given its owner's accounts", async () => {
      accountsOf = (owner) => (owner.ownerKind === 'bot' ? 'only-orders' : '')
      const { sessionKey } = await panels.openPanel(bot, { extensionId: EXT, panelId: 'studio' })
      const event = { panelId: 'studio', sessionKey, event: 'mail', payload: 1 }
      await expect(panels.pushPanelEvent(EXT, event)).rejects.toMatchObject({ code: 'not_owner' })
      await expect(panels.pushPanelEvent(EXT, event, 'only-team')).rejects.toMatchObject({ code: 'not_owner' })
      expect(await panels.pushPanelEvent(EXT, event, 'only-orders')).toMatchObject({ seq: 1 })
    })

    it('a change ends the views and deletes what their sessions kept, for that owner only', async () => {
      const win = windowConnection('c1')
      const grants = [await attach(thread, win), await attach({ ownerKind: 'thread', ownerId: 't2' }, win), await attach(bot, win)]
      for (const { session } of grants) await panels.pushPanelEvent(EXT, { panelId: 'studio', sessionKey: session.sessionKey, event: 'mail', snapshot: { kept: session.ownerId } })
      await panels.flush()
      const kept = async () => (await panels.listSessions()).map((session) => session.key.scopeId).sort()
      expect(await kept()).toEqual(['bot-a', 't1', 't2'])

      await panels.dropAccountSessions(EXT, 'bot', 'bot-a')
      expect(await kept()).toEqual(['t1', 't2'])
      expect(() => panels.liveLease(grants[2]!.lease.leaseId)).toThrow()
      expect(panels.liveLease(grants[0]!.lease.leaseId).ownerId).toBe('t1')
      expect(win.sent.at(-1)).toMatchObject({ data: { kind: 'close', sessionKey: grants[2]!.session.sessionKey } })

      await panels.dropAccountSessions(OTHER, 'thread')
      expect(await kept()).toEqual(['t1', 't2'])
      await panels.dropAccountSessions(EXT, 'thread')
      expect(await kept()).toEqual([])
      expect((await attach(thread, win)).snapshot).toBeUndefined()
    })
  })

  describe('owner and generation fences (R9)', () => {
    it('a bot losing the extension ends its leases, media and own sessions; another owner\'s stay', async () => {
      const botWin = windowConnection('cb')
      const threadWin = windowConnection('ct')
      panels.noteConnection(botWin)
      await panels.openPanel({ ownerKind: 'bot', ownerId: 'bot-a' }, { extensionId: EXT, panelId: 'studio' })
      const botGrant = await attach({ ownerKind: 'bot', ownerId: 'bot-a' }, botWin)
      const threadGrant = await attach({ ownerKind: 'thread', ownerId: 't1' }, threadWin)
      const file = join(root, 'clip.mp4')
      await writeFile(file, Buffer.from('0123456789'))
      const [asset] = await media.registerFiles(botGrant.lease.leaseId, [file])

      const ending = panels.revokeOwnerExtension({ ownerKind: 'bot', ownerId: 'bot-a' }, EXT)
      // Revoked before anything waits: a read right after the call starts already fails.
      expect(media.isActive(botGrant.lease.leaseId)).toBe(false)
      await expect(media.readMediaPiece({ leaseId: botGrant.lease.leaseId, assetId: asset!.assetId, offset: 0, length: 4 })).rejects.toMatchObject({ code: 'lease_revoked' })
      expect(await ending).toBe(1)
      expect(() => panels.liveLease(botGrant.lease.leaseId)).toThrow()
      expect(botWin.sent.at(-1)).toMatchObject({ type: 'extension.panelCommand', data: { kind: 'close', extensionId: EXT } })
      expect(panels.liveLease(threadGrant.lease.leaseId).ownerId).toBe('t1')
    })

    it('a lease is stale the moment its owner is no longer eligible, read live', async () => {
      let on = true
      const live = new ExtensionPanelSessionService({
        profileId: 'p1',
        sessionsDir: join(root, 'sessions4'),
        media,
        getRecord: (id) => records.get(id),
        isGenerationActive: () => true,
        blobDir: (sha) => join(root, 'blobs', sha),
        isOwnerEligible: () => true,
        isOwnerEligibleNow: () => on
      })
      const grant = await live.attach({ extensionId: EXT, panelId: 'studio', ownerKind: 'thread', ownerId: 't1', windowId: 'w', bindingEpoch: 1, profileId: 'p1' }, windowConnection('c1'))
      expect(live.liveLease(grant.lease.leaseId).ownerId).toBe('t1')
      on = false
      expect(() => live.liveLease(grant.lease.leaseId)).toThrow(expect.objectContaining({ code: 'lease_stale' }))
      expect(media.isActive(grant.lease.leaseId)).toBe(false)
      await live.dispose()
    })
  })
})

describe('media lease fence (R9)', () => {
  it('a read admitted before the extension was fenced returns no bytes once the generation or the owner ends', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mousse-media-fence-'))
    try {
      const file = join(dir, 'clip.mp4')
      await writeFile(file, Buffer.alloc(64, 7))
      let generationActive = true
      let ownerOn = true
      const fenced = new ExtensionMediaLeaseStore({ fence: (lease) => lease.generation === 1 && generationActive && (lease.ownerKind !== 'bot' || ownerOn) })
      fenced.openLease('l1', { sessionKey: 's1', extensionId: EXT, generation: 1, ownerKind: 'bot', ownerId: 'bot-a' })
      fenced.openLease('l2', { sessionKey: 's2', extensionId: EXT, generation: 1, ownerKind: 'thread', ownerId: 't1' })
      const [one] = await fenced.registerFiles('l1', [file])
      const [two] = await fenced.registerFiles('l2', [file])
      expect((await fenced.readMediaPiece({ leaseId: 'l1', assetId: one!.assetId, offset: 0, length: 4 })).data).toBe(Buffer.alloc(4, 7).toString('base64'))

      // The bot is disconnected: its lease fails at once; the thread's still reads.
      ownerOn = false
      await expect(fenced.readMediaPiece({ leaseId: 'l1', assetId: one!.assetId, offset: 0, length: 4 })).rejects.toMatchObject({ code: 'lease_revoked' })
      expect(fenced.isActive('l2')).toBe(true)

      // The installer fences the generation while a read is in flight (before any teardown awaited MCP exit).
      const reading = fenced.readMediaPiece({ leaseId: 'l2', assetId: two!.assetId, offset: 0, length: 4 })
      generationActive = false
      await expect(reading).rejects.toMatchObject({ code: 'lease_revoked' })
      expect(fenced.isActive('l2')).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('McpManager extension session meta and panel events', () => {
  const ext = testServerConfig({ id: `ext:${EXT}:engine`, installationId: `ext:${EXT}:engine`, name: 'engine', source: 'extension' as never })
  const plainServer = testServerConfig()

  it('adds _meta["mousse/session"] only to the same extension\'s server', () => {
    const session = { extensionId: EXT, sessionKey: 'k', ownerKind: 'thread' as const, ownerId: 't1', workspaceRoot: '/w', extra: 'dropped' }
    const call = { name: 'x', arguments: {} }
    expect(withExtensionSessionMeta(ext, call, session)._meta).toEqual({ [EXTENSION_SESSION_META_KEY]: { extensionId: EXT, sessionKey: 'k', ownerKind: 'thread', ownerId: 't1', workspaceRoot: '/w' } })
    expect(withExtensionSessionMeta(plainServer, call, session)).toBe(call)
    expect(withExtensionSessionMeta(ext, call, { ...session, extensionId: OTHER })).toBe(call)
    expect(withExtensionSessionMeta(ext, call, undefined)).toBe(call)
  })

  it('routes a panel event under the connection\'s own extension id and passes the resolved session on calls', async () => {
    const listeners: Array<(params: unknown) => void> = []
    const calls: Array<{ _meta?: Record<string, unknown> }> = []
    const factory: McpClientFactory = {
      async connect() {
        const client: InjectedMcpClient = {
          listTools: async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }),
          callTool: async (args) => {
            calls.push(args)
            return { content: [{ type: 'text', text: 'ok' }] }
          },
          close: async () => {},
          onExtensionPanelEvent: (listener) => listeners.push(listener)
        }
        return client
      }
    }
    const servers = [ext]
    const store = settingsStore((settings) => {
      settings.integrations.mcp.enabled = true
      settings.integrations.mcp.enableForMainAgent = true
      settings.integrations.mcp.enabledServers = servers.map((server) => server.installationId!)
    })
    const events: Array<[string, unknown]> = []
    const mcp = new McpManager({ context: testProfileContext(), discover: async () => ({ servers, sources: [], diagnostics: [] }) }, store as never, async () => {}, {
      clientFactory: factory,
      onExtensionPanelEvent: (id, params) => events.push([id, params])
    })
    const resolver = vi.fn(() => ({ extensionId: EXT, sessionKey: `${EXT}/studio/thread:t1`, ownerKind: 'thread' as const, ownerId: 't1' }))
    mcp.setExtensionSessionResolver(resolver)
    const tools = await mcp.getEnabledTools()
    expect(listeners).toHaveLength(1)
    listeners[0]!({ panelId: 'studio', sessionKey: `${OTHER}/studio/thread:t1`, event: 'e', extensionId: OTHER })
    expect(events).toEqual([[EXT, expect.objectContaining({ extensionId: OTHER })]])

    await mcp.callTool(tools[0]!.providerName, {}, undefined, undefined, { kind: 'main', runId: 'r1' })
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ extensionId: EXT, actor: expect.objectContaining({ runId: 'r1' }) }))
    expect(calls.at(-1)?._meta).toEqual({ [EXTENSION_SESSION_META_KEY]: { extensionId: EXT, sessionKey: `${EXT}/studio/thread:t1`, ownerKind: 'thread', ownerId: 't1' } })
  })
})

describe('extension summon tools', () => {
  const panel = (i: number, schema = false): ExtensionSummonablePanel => ({
    extensionId: EXT,
    extensionName: 'Acme Video',
    panelId: `p${i}`,
    title: `Panel ${i}`,
    description: 'Edit',
    ...(schema ? { payloadSchema: { type: 'object', required: ['clip'], properties: { clip: { type: 'string' } } } } : {})
  })
  const turn = { settingsEnabled: () => true } as never
  const ctx = (threadId = 't1') => ({ caller: { threadId } }) as never
  const parse = (result: unknown) => JSON.parse((result as { text: string }).text)

  function hostWith(list: ExtensionSummonablePanel[], shown = true): ExtensionToolHost & { opened: unknown[] } {
    const opened: unknown[] = []
    return {
      opened,
      anySummonable: () => list.length > 0,
      summonable: async () => list,
      open: async (_caller, request) => {
        opened.push(request)
        return { sessionKey: `${request.extensionId}/${request.panelId}/thread:t1`, shown, pending: !shown }
      }
    }
  }

  it('lists them to a bot turn only when its grant holds them, so a bot without a panel carries nothing extra', () => {
    const host = hostWith([panel(1)])
    const [list, open] = extensionPanelTools(() => host, () => undefined)
    for (const tool of [list!, open!]) {
      expect(tool.listed?.({ readOnly: false, threadId: 't1' })).toBe(true)
      expect(tool.listed?.({ readOnly: false, threadId: 'b1', botRole: 'activation', botTurnTools: new Set() })).toBe(false)
      expect(tool.listed?.({ readOnly: false, threadId: 'b1', botRole: 'activation', botTurnTools: new Set([tool.name]) })).toBe(true)
      const botTurn = (held: string[]) => ({ settingsEnabled: () => true, bot: { appTools: new Set(held) } }) as never
      expect(tool.offered?.(botTurn([]))).toBe(false)
      expect(tool.available?.(botTurn([]))).not.toBe(true)
      expect(tool.offered?.(botTurn([tool.name]))).toBe(true)
    }
    // Held, but no panel can be summoned: still not listed.
    const [none] = extensionPanelTools(() => hostWith([]), () => undefined)
    expect(none!.listed?.({ readOnly: false, threadId: 'b1', botRole: 'activation', botTurnTools: new Set([none!.name]) })).toBe(false)
  })
})
