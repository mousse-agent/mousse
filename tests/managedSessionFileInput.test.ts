/**
 * The managed backend lists hidden file inputs (the shared observation code does), so an upload to one
 * must not be refused as hidden, as the attached backend already allows. Runs without Chromium: the
 * session's CDP is a fake that describes a hidden `<input type=file>`.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ManagedSession } from '../src/browser-worker/session/Session'
import type { BrowserActionRequest, BrowserTarget } from '../src/shared/browser/types'
import type { ActionableTarget } from '../src/browser-worker/action/actionability'

const roots: string[] = []
afterAll(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))) })

async function sessionWithHiddenFileInput(): Promise<{ session: ManagedSession; methods: string[]; ref: string; tab: Record<string, unknown> }> {
  const root = await mkdtemp(join(tmpdir(), 'mousse-file-input-'))
  roots.push(root)
  const session = new ManagedSession({ profileId: 'profile_files', browserRoot: join(root, 'browser'), artifactRoot: join(root, 'artifacts'), executablePath: 'chrome', browserVersion: '1' }, { persistent: false })
  const methods: string[] = []
  const cdp = {
    async send(method: string): Promise<unknown> {
      methods.push(method)
      if (method === 'DOM.describeNode') return { node: { nodeName: 'INPUT', attributes: ['id', 'attach', 'type', 'file'] } }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-attach' } }
      if (method === 'Runtime.callFunctionOn') return { result: { value: { tag: 'input', type: 'file', disabled: false, readOnly: false, hidden: true } } }
      if (method === 'DOM.getContentQuads') return { quads: [] }
      return {}
    }
  }
  Object.assign(session as unknown as { chrome: unknown }, { chrome: { cdp } })
  const tab = { publicId: 'tab_1', targetId: 'target_1', cdpSessionId: 'cdp_1', url: 'http://127.0.0.1/', title: '', documentId: 'doc_1', loaderId: 'loader_1', frameId: 'frame_1', page: 'page_1', routeSeq: 0 }
  const internals = session as unknown as { refs: { observe(identity: unknown, nodes: unknown[]): string[] }; generation: number }
  const [ref] = internals.refs.observe(
    { profileId: 'profile_files', sessionId: session.id, generation: internals.generation, tabId: 'tab_1', documentId: 'doc_1', observationId: 'obs_1' },
    [{ backendNodeId: 7, frameRef: 'frame_1', cdpSessionId: 'cdp_1', fingerprint: 'input:file' }]
  )
  return { session, methods, ref: ref!, tab }
}

function request(session: ManagedSession, action: BrowserActionRequest['action']): BrowserActionRequest {
  return { requestId: 'req_1', sessionId: session.id, tabId: 'tab_1', generation: 1, observationId: 'obs_1', controlLeaseId: 'lease', action, timeoutMs: 5_000 }
}

type Resolve = (request: BrowserActionRequest, tab: unknown, target: BrowserTarget) => Promise<ActionableTarget>

describe('a managed session acting on a hidden file input', () => {
  it('takes an upload to it without placing it on the page', async () => {
    const { session, methods, ref, tab } = await sessionWithHiddenFileInput()
    const target: BrowserTarget = { kind: 'ref', ref }
    const resolve = (session as unknown as { resolveOneTarget: Resolve }).resolveOneTarget.bind(session)
    const prepared = await resolve(request(session, { type: 'upload', target, files: ['notes.txt'] }), tab, target)
    expect(prepared.unplaced).toBe(true)
    expect(prepared.objectId).toBe('obj-attach')
    // Never scrolled to or hit-tested: it has no place on the page.
    expect(methods).not.toContain('DOM.scrollIntoViewIfNeeded')
    expect(methods).not.toContain('DOM.getContentQuads')
  })

  it('still refuses a click on it as hidden', async () => {
    const { session, ref, tab } = await sessionWithHiddenFileInput()
    const target: BrowserTarget = { kind: 'ref', ref }
    const resolve = (session as unknown as { resolveOneTarget: Resolve }).resolveOneTarget.bind(session)
    await expect(resolve(request(session, { type: 'click', target }), tab, target)).rejects.toThrow()
  })
})
