/**
 * An agent's `secret_request` waits only a while (`guardrails.secretWaitMinutes`). Then the agent is told the request
 * is still open and carries on; the card stays answerable for a day, and a late answer, reuse or decline reaches the
 * thread's inbox once, by name and never by value. A Stop while the agent still waits ends the request as before.
 *
 * Inputs: who settles it (answer, use saved, decline, Stop, the turn ending, the daemon stopping, 24 hours passing) ×
 * when (while the agent waits, after it stopped waiting).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type ThreadWakePayload } from '../../src/mms/run/types'
import { SecretRequests, type SecretRequestOutcome } from '../../src/mms/secrets/SecretRequests'
import { SecretVault } from '../../src/mms/secrets/SecretVault'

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
})
