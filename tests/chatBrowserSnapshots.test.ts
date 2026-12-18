import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ExecutionContext, ExecutionPolicySnapshot } from '../src/shared/execution/types'
import type { BrowserSessionRecord } from '../src/shared/browser/types'
import { ChatBrowserSnapshots } from '../src/mms/chats/resources/ChatBrowserSnapshots'
import { BrowserSessionManager } from '../src/mms/browser/automation/BrowserSessionManager'
import { createInProcessBroker, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
let closeSite: () => Promise<void> = async () => undefined
const brokers: Array<{ close(): Promise<void> }> = []
const roots: string[] = []
let origin = ''
const PROFILE_A = '11111111-1111-4111-8111-111111111111'
const PROFILE_B = '22222222-2222-4222-8222-222222222222'

const policy = (profileId: string): ExecutionPolicySnapshot => ({
  id: `viewer-${profileId}`, profileId, version: 1,
  allowedTools: ['browser_open', 'browser_tabs', 'browser_observe', 'browser_find', 'browser_act', 'browser_wait', 'browser_extract', 'browser_request_human'],
  allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract', 'browser.task'],
  allowedEffects: ['read', 'write', 'external'], approvalEffects: [], maxToolCalls: 40, maxElapsedMs: 60_000, maxArtifactBytes: 10_000_000
})

function context(profileId: string, runId?: string) {
  const current = policy(profileId)
  return {
    execution: { profileId, threadId: 'viewer-thread', turnId: `viewer-turn-${runId ?? 'main'}`, ...(runId ? { runId } : {}), actor: { kind: 'workflow' } as ExecutionContext['actor'], policySnapshotId: current.id, source: 'gui' as const, cancellationId: `viewer-cancel-${runId ?? 'main'}` },
    policy: current,
    target: { backend: 'managed-chromium' as const },
    vision: true
  }
}

beforeAll(async () => {
  if (!chrome.ok) return
  const site = await startFixtureSite()
  origin = site.origin
  closeSite = site.close
})
afterAll(async () => { await closeSite() })
afterEach(async () => { while (brokers.length) await brokers.pop()!.close(); while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }) })

describe.skipIf(!chrome.ok)('a group chat\'s shared browser: snapshots and takeover', () => {
  it('keeps two profile viewers partitioned', async () => {
    const bundle = await createInProcessBroker()
    brokers.push(bundle.broker)
    const profileARoot = await mkdtemp(join(tmpdir(), 'mousse-viewer-a-'))
    const profileBRoot = await mkdtemp(join(tmpdir(), 'mousse-viewer-b-'))
    const managerA = new BrowserSessionManager({ profileId: PROFILE_A, profileRoot: profileARoot, broker: bundle.broker })
    const managerB = new BrowserSessionManager({ profileId: PROFILE_B, profileRoot: profileBRoot, broker: bundle.broker })
    const ownerA = context(PROFILE_A, 'run-a')
    const opened = await managerA.open(ownerA, { url: `${origin}/form.html` })
    const session = opened.session as BrowserSessionRecord
    const viewerA = new ChatBrowserSnapshots({ sessions: managerA, context: ownerA })
    const viewerB = new ChatBrowserSnapshots({ sessions: managerB, context: context(PROFILE_B, 'run-b') })
    expect((await viewerA.snapshot()).session?.profileId).toBe(PROFILE_A)
    expect((await viewerB.snapshot()).session).toBeUndefined()
    await viewerA.close({ sessionId: session.id })
  }, 120_000)
})
