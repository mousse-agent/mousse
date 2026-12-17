import { expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserSessionManager } from '../src/mms/browser/automation/BrowserSessionManager'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import type { BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest, BrowserWorkerResponse } from '../src/shared/browser/types'

const screenshot = { artifactId: 'art_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pixelWidth: 100, pixelHeight: 100, cssToImageScaleX: 1, cssToImageScaleY: 1 }

it('preserves a verified action outcome when only screenshot publication fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mousse-browser-artifact-outcome-'))
  const profileId = '55555555-5555-4555-8555-555555555555'
  const session: BrowserSessionRecord = { id: 'session_outcome', profileId, threadId: 'artifact_thread', runId: 'artifact_run', persistent: false,
    backend: 'managed-chromium', browserVersion: 'fixture', generation: 1, lifecycle: 'agent-controlled', controlLeaseId: 'lease_1',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
  const observation: BrowserObservation = { sessionId: session.id, tabId: 'tab_1', generation: 1, observationId: 'obs_1', documentId: 'doc_1',
    capturedAt: '2026-01-01T00:00:00.000Z', url: 'https://example.test', title: 'Fixture', viewport: { cssWidth: 100, cssHeight: 100, deviceScaleFactor: 1, scrollX: 0, scrollY: 0 },
    tabs: [{ id: 'tab_1', title: 'Fixture', url: 'https://example.test' }], elements: [], screenshot, truncated: false, warnings: [], provenance: 'untrusted-page' }
  const broker = { call: async (request: BrowserWorkerRequest): Promise<BrowserWorkerResponse> => request.method === 'session.open'
    ? { version: 1, id: request.id, ok: true, result: { session, observation } }
    : { version: 1, id: request.id, ok: true, result: { requestId: 'action_1', outcome: 'verified', dispatched: true, artifactIds: [], observation } } }
  const sessions = new BrowserSessionManager({ profileId, profileRoot: root, broker: broker as never,
    decorateObservation: async () => { throw new Error('fixture image publication failure') } })
  const context: BrowserToolContext = { execution: { profileId, threadId: 'artifact_thread', runId: 'artifact_run', turnId: 'turn_1', actor: { kind: 'workflow' },
    policySnapshotId: 'policy_1', cancellationId: 'cancel_1', source: 'gui' }, target: { backend: 'managed-chromium' }, vision: true,
    policy: { id: 'policy_1', profileId, version: 1, allowedTools: BROWSER_AUTOMATION_TOOLS, allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action'],
      allowedEffects: ['read', 'write', 'external'], approvalEffects: [], maxToolCalls: 30, maxElapsedMs: 60000, maxArtifactBytes: 1024 } }
  try {
    const opened = await sessions.open(context, {})
    expect(opened.observation?.screenshot).toBeUndefined()
    const acted = await sessions.act(context, { sessionId: session.id, tabId: 'tab_1', generation: 1, observationId: 'obs_1', controlLeaseId: 'lease_1', action: { type: 'reload' } })
    expect(acted.action).toMatchObject({ outcome: 'verified', dispatched: true })
    expect(acted.action?.observation?.screenshot).toBeUndefined()
    expect(acted.action?.observation?.warnings).toContain('Screenshot unavailable: artifact access or byte budget check failed.')
  } finally { await rm(root, { recursive: true, force: true }) }
})
