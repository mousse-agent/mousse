/**
 * An agent's `secret_request` waits only a while (`guardrails.secretWaitMinutes`). Then the agent is told the request
 * is still open and carries on; the card stays answerable for a day, and a late answer, reuse or decline reaches the
 * thread's inbox once, by name and never by value. A Stop while the agent still waits ends the request as before.
 *
 * Inputs: who settles it (answer, use saved, decline, Stop, the turn ending, the daemon stopping, 24 hours passing) ×
 * when (while the agent waits, after it stopped waiting).
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { isThreadWakeRow, type ThreadWakePayload } from '../../src/mms/run/types'
import { SecretRequests, secretOutcomeText, type SecretRequestOutcome } from '../../src/mms/secrets/SecretRequests'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { GUARDRAIL_RANGES, normalizeGuardrailSettings } from '../../src/shared/settings'

const VALUE = 'hf_late-answer-value-0123456789'
const MINUTE = 60_000

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.useRealTimers()
})

function fixture(waitMinutes = 10) {
  const home = mkdtempSync(join(tmpdir(), 'secret-wait-'))
  cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  const vault = new SecretVault({ profileRoot: home, threadAlive: () => true })
  const posts: Array<{ threadId: string; payload: ThreadWakePayload; key: string }> = []
  const requests = new SecretRequests(vault, Date.now, {
    waitMs: () => waitMinutes * MINUTE,
    post: (threadId, payload, key) => { posts.push({ threadId, payload, key }) }
  })
  return { vault, requests, posts }
}

/** Opens a request and lets the agent's wait run out. */
async function detached(requests: SecretRequests, signal?: AbortSignal): Promise<{ requestId: string; outcome: SecretRequestOutcome }> {
  const pending = requests.request('t1', { label: 'Hugging Face token', reason: 'To upload the model.', name: 'HF_TOKEN' }, { signal })
  const requestId = requests.list('t1')[0]!.requestId
  await vi.advanceTimersByTimeAsync(10 * MINUTE)
  return { requestId, outcome: await pending }
}

describe('a secret request the agent stopped waiting on', () => {
  it('tells the agent it is not answered yet, and stays listed for the person', async () => {
    vi.useFakeTimers()
    const { requests } = fixture()
    const pending = requests.request('t1', { label: 'Hugging Face token', reason: 'To upload the model.' })
    let settled = false
    void pending.then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const outcome = await pending
    expect(outcome).toEqual({ kind: 'waiting' })
    expect(secretOutcomeText(outcome).text).toMatch(/^Not answered yet\. The request stays open in the thread/)
    expect(secretOutcomeText(outcome).isError).toBeFalsy()
    expect(requests.list('t1')).toHaveLength(1)
    expect(requests.list('t1')[0]!.detached).toBe(true)
    // It holds no turn up: the thread is not waiting on it.
    expect(requests.waiting('t1')).toBe(false)
  })

  it('stores a late answer, posts one notice with the name and no value, and is gone', async () => {
    vi.useFakeTimers()
    const { requests, vault, posts } = fixture()
    const { requestId } = await detached(requests)
    expect(requests.answer('t1', requestId, VALUE, 'day')).toEqual({ name: 'HF_TOKEN' })
    expect(vault.value('HF_TOKEN')).toBe(VALUE)
    expect(posts).toHaveLength(1)
    expect(posts[0]!.threadId).toBe('t1')
    expect(posts[0]!.key).toBe(`secret-request:${requestId}`)
    expect(posts[0]!.payload.text).toContain('HF_TOKEN')
    const file = vault.fileFor('HF_TOKEN', 't1')
    if (file) expect(posts[0]!.payload.text).toContain(file)
    expect(JSON.stringify(posts)).not.toContain(VALUE)
    expect(requests.list('t1')).toEqual([])
    expect(() => requests.answer('t1', requestId, VALUE, 'day')).toThrow(/ended/)
    expect(posts).toHaveLength(1)
  })

  it('posts a late decline', async () => {
    vi.useFakeTimers()
    const { requests, posts } = fixture()
    const { requestId } = await detached(requests)
    requests.decline('t1', requestId)
    expect(posts.map((post) => post.payload.text)).toEqual([expect.stringMatching(/declined your secret request for Hugging Face token/)])
    expect(requests.list('t1')).toEqual([])
  })

  it('lets a late Use saved give the thread a saved secret', async () => {
    vi.useFakeTimers()
    const { requests, vault, posts } = fixture()
    vault.store('HF_TOKEN', VALUE, { keep: 'saved', label: 'Hugging Face token' })
    const { requestId } = await detached(requests)
    expect(requests.useSaved('t1', requestId)).toEqual({ name: 'HF_TOKEN' })
    expect(vault.usableIn('HF_TOKEN', 't1')).toBe(true)
    expect(posts).toHaveLength(1)
    expect(posts[0]!.payload.text).toContain('HF_TOKEN')
    expect(JSON.stringify(posts)).not.toContain(VALUE)
  })

  it('ends on a Stop while the agent still waits, as before', async () => {
    vi.useFakeTimers()
    const { requests, posts } = fixture()
    const stop = new AbortController()
    const pending = requests.request('t1', { label: 'Token', reason: 'Why' }, { signal: stop.signal })
    await vi.advanceTimersByTimeAsync(MINUTE)
    stop.abort()
    expect(await pending).toEqual({ kind: 'ended', why: 'stopped' })
    expect(requests.list('t1')).toEqual([])
    expect(posts).toEqual([])
  })

  it('outlives a Stop and the turn ending once the agent stopped waiting', async () => {
    vi.useFakeTimers()
    const { requests } = fixture()
    const stop = new AbortController()
    await detached(requests, stop.signal)
    stop.abort()
    requests.endThread('t1')
    expect(requests.list('t1')).toHaveLength(1)
  })

  it('is dropped after 24 hours, with no notice', async () => {
    vi.useFakeTimers()
    const { requests, posts } = fixture()
    const { requestId } = await detached(requests)
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE - 1)
    expect(requests.list('t1')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests.list('t1')).toEqual([])
    expect(() => requests.decline('t1', requestId)).toThrow(/ended/)
    expect(posts).toEqual([])
  })

  it("ends a bot's request when the wait runs out, since a bot has no inbox for a late answer", async () => {
    vi.useFakeTimers()
    const { requests } = fixture()
    const pending = requests.request('t1', { label: 'Token', reason: 'Why' }, { detach: false })
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(await pending).toEqual({ kind: 'ended', why: 'expired' })
    expect(requests.list('t1')).toEqual([])
  })

  it('waits as long as the setting says', async () => {
    vi.useFakeTimers()
    const { requests } = fixture(1)
    const pending = requests.request('t1', { label: 'Token', reason: 'Why' })
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(await pending).toEqual({ kind: 'waiting' })
  })
})

describe('the secret request wait setting', () => {
  it.each([
    [undefined, 10],
    [1, 1],
    [60, 60],
    [0, 10],
    [61, 10],
    [2.5, 10]
  ])('reads %s as %s minutes', (raw, minutes) => {
    expect(normalizeGuardrailSettings(raw === undefined ? {} : { secretWaitMinutes: raw }).secretWaitMinutes).toBe(minutes)
  })

  it('allows 1 to 60 minutes', () => {
    expect(GUARDRAIL_RANGES.secretWaitMinutes).toMatchObject({ min: 1, max: 60 })
  })
})

describe('through the profile', () => {
  it('reads the wait from Settings and posts a late answer to the thread inbox', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'secret-wait-profile-')))
    cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
    const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
    cleanup.push(() => auth.stop())
    const services = new MmsProfileServices(
      MousseConfigStore.load(home),
      { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
      null,
      home,
      { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID(), allowLegacyProjectData: false }
    )
    cleanup.push(() => services.stop())
    services.settings.set({ guardrails: { ...services.settings.get().guardrails, secretWaitMinutes: 1 } })
    const thread = services.threads.createThread('Upload')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const pending = services.secretRequests.request(thread.id, { label: 'Hugging Face token', reason: 'To upload.', name: 'HF_TOKEN' })
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(await pending).toEqual({ kind: 'waiting' })
    const requestId = services.secretRequests.list(thread.id)[0]!.requestId
    services.secretRequests.answer(thread.id, requestId, VALUE, 'thread')
    const rows = services.runEngine.inbox.listForThread(thread.id).filter(isThreadWakeRow)
    expect(rows).toHaveLength(1)
    expect((rows[0]!.payload as ThreadWakePayload).text).toContain('HF_TOKEN')
    expect(JSON.stringify(rows)).not.toContain(VALUE)
  })
})
