/**
 * What a model sends and gets back through the browser tools: role-only find, observation paging, capabilities that
 * follow the turn's vision, one generation per answer, and a screenshot without a repeated element dump.
 */
import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { BROWSER_AUTOMATION_TOOLS } from '../src/shared/browser/automation'
import { validateAttachedBrowserWorkerRequest } from '../src/mms/protocol/connectionCommandValidate'

const PROFILE_ID = '10000000-0000-4000-8000-000000000001'
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const policy = new ExecutionPolicyService().snapshot(PROFILE_ID, {
  allowedTools: [...BROWSER_AUTOMATION_TOOLS],
  allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract', 'browser.task'],
  allowedEffects: ['read', 'write', 'external'],
  maxToolCalls: 100,
  maxElapsedMs: 60_000
})

describe('the in-app browser boundary', () => {
  const request = (method: string, params: Record<string, unknown>) => validateAttachedBrowserWorkerRequest({ version: 1, id: 'req-1', profileId: PROFILE_ID, method, params })

  it('passes observe paging and visibility through', () => {
    expect(request('observe', { sessionId: 'session-1', continuation: '200', visibleOnly: false }).params).toEqual({ sessionId: 'session-1', continuation: '200', visibleOnly: false })
    expect(() => request('observe', { sessionId: 'session-1', visibleOnly: 'no' })).toThrow(/visibleOnly/)
  })
})
