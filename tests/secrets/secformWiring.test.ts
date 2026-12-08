import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import type { HandlerContext } from '../../src/mms/protocol/handlers'

const VALUE = 'sk-or-SyntheticWiringValueForTestsOnly12345'

it('/secform from a window: the GUI allowlist takes it, the thread shows its chip, the agent gets a quiet note with the name, and no value lands anywhere else', async () => {
  const { PLATFORM_REQUEST_METHODS } = await import('../../src/main/ipc/registerGuiIpc')
  for (const method of ['secrets.share', 'secrets.shares.list', 'secrets.shares.revoke']) expect(PLATFORM_REQUEST_METHODS.has(method)).toBe(true)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const root = mkdtempSync(join(tmpdir(), 'secform-wiring-'))
  const home = join(root, 'home')
  const main = await MousseMainService.create({ homeDir: home, repoRoot: root, requireOwnership: false, headless: true })
  try {
    const thread = main.threads.createThread('Deploy staging')
    const context = { connection: { clientType: 'gui', binding: { profileId: main.getProfileId(), epoch: 1 }, capabilities: new Set() } } as unknown as HandlerContext
    const reply = await main.domains.dispatch(context, 'secrets.share', {
      threadId: thread.id, fields: [{ name: 'OPENROUTER_API_KEY', label: 'Openrouter API key' }], values: [VALUE], expiry: '1d', singleUse: false
    }) as { share: { shareId: string; names: string[] } }
    expect(reply.share.names).toEqual(['OPENROUTER_API_KEY'])
    expect(main.secretVault.value('OPENROUTER_API_KEY')).toBe(VALUE)

    const row = main.orchestrator.getMessages(thread.id).find((message) => message.secretShare)
    expect(row?.secretShare).toEqual({ shareId: reply.share.shareId, names: ['OPENROUTER_API_KEY'] })

    const engine = (main.orchestrator as unknown as { requireRunEngine(): { inbox: { listByStatus(threadId: string, status: string): Array<{ payload: { text?: string; attention?: string } }> } } }).requireRunEngine()
    const notes = engine.inbox.listByStatus(thread.id, 'pending')
    expect(notes).toHaveLength(1)
    expect(notes[0]!.payload.attention).toBe('none')
    expect(notes[0]!.payload.text).toContain('OPENROUTER_API_KEY')

    const listed = await main.domains.dispatch(context, 'secrets.shares.list', { threadId: thread.id }) as { shares: Array<{ state: string }> }
    expect(listed.shares.map((share) => share.state)).toEqual(['saved'])

    await main.stop()
    const holding = readdirSync(home, { recursive: true }).map((entry) => join(home, String(entry))).filter((path) => statSync(path).isFile() && readFileSync(path, 'latin1').includes(VALUE))
    // The secret store alone: no transcript, note, ledger, log or record beside it.
    expect(holding).toHaveLength(1)
    expect(holding[0]!.endsWith(join('secrets', 'refs.json'))).toBe(true)
  } finally {
    await main.stop().catch(() => undefined)
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  }
})
