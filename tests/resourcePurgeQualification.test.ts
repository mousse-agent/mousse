import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../src/shared/agents/hashes'
import type { Thread } from '../src/shared/types'
import type { LifecyclePurgePreview } from '../src/shared/resourceLifecycle'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { measureTree } from './fixtures/resource-lifecycle-qualification'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { ResourceLifecycleCoordinator } from '../src/mms/lifecycle/ResourceLifecycleCoordinator'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { registerThreadLifecycleGate } from '../src/mms/queue/ThreadLifecycleAdmission'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'
import { archived } from './support/archived'

it('preserves a shared artifact across its first owner purge and reclaims its bytes after the final owner in repeated public-protocol cycles', async () => {
  const f = await lifecycleHarness()
  try {
    const artifactRoot = join(f.home, 'profiles', f.alice.id, 'artifacts')
    const baseline = measureTree(artifactRoot)
    for (let cycle = 0; cycle < 3; cycle++) {
      const owners: Thread[] = []
      for (const label of ['creator', 'conversation-retainer']) owners.push((await f.rpc.request<{ thread: Thread }>('threads.create', { name: `artifact ${cycle} ${label}` })).thread)
      const bytes = new Uint8Array(4096 * (cycle + 1)).fill(cycle + 41)
      const ref = { id: randomUUID(), profileId: f.alice.id, mediaType: 'application/octet-stream', displayName: `shared artifact ${cycle}`, size: bytes.byteLength }
      const scope = { profileId: f.alice.id, threadId: owners[0].id, sessionId: `qualification-artifact-${cycle}` }
      const artifactPath = join(artifactRoot, ref.id)
      mkdirSync(artifactPath, { recursive: true })
      writeFileSync(join(artifactPath, 'blob'), bytes)
      writeFileSync(join(artifactPath, 'meta.json'), canonicalJson(ref))
      const indexDir = join(f.home, 'profiles', f.alice.id, 'browser', 'artifact-index')
      mkdirSync(indexDir, { recursive: true })
      const payload = { version: 1, scope, ref }
      writeFileSync(join(indexDir, `${ref.id}.json`), JSON.stringify({ ...payload, integrity: sha256Hex(canonicalJson(payload)) }))
      f.services.threads.mutateThreadData(owners[1].id, () => ({
        messages: [{ id: `attachment-${cycle}`, role: 'assistant', content: 'Keep this result', timestamp: new Date().toISOString(), artifactRef: ref.id }]
      }))
      expect(readFileSync(join(artifactPath, 'blob'))).toEqual(Buffer.from(bytes))
      for (const [index, thread] of owners.entries()) {
        await f.services.trashThread(thread.id)
        const preview = await f.services.lifecycle.cleanup.preview(thread.id)
        expect(preview.blockers).toEqual([])
        if (index === 0) expect(preview.retained.some((resource) => resource.identity === artifactPath)).toBe(true)
        await f.services.lifecycle.purge({ taskId: thread.id, operationId: `artifact-purge-${cycle}-${index}`, expectedGeneration: preview.generation, previewDigest: preview.digest })
        if (index === 0) expect(readFileSync(join(artifactPath, 'blob'))).toEqual(Buffer.from(bytes))
        else expect(existsSync(artifactPath)).toBe(false)
      }
      expect(measureTree(artifactRoot)).toEqual(baseline)
    }
  } finally { await f.close() }
}, 60_000)

it('restarts cleanup at every external irreversible ledger boundary without offering partial restoration', async () => {
  let boundaryCount = 1
  for (let boundary = 0; boundary < boundaryCount; boundary++) {
    const f = gitFoundationFixture()
    try {
      const location = join(f.home, 'thread-data', 'task')
      mkdirSync(location, { recursive: true }); writeFileSync(join(location, 'meta.json'), '{"id":"task"}')
      writeFileSync(join(location, 'messages.json'), '[{"role":"user","content":"retained until final purge"}]')
      const store = new ResourceLifecycleStore({ profileId: 'qualification', profileHome: f.home })
      store.registerTask({ taskId: 'task', location }); registerThreadLifecycleGate(f.home, store)
      const workspace = await new ThreadWorkspaceManager(location).provision('task', 'main', f.repo)
      let reached = 0, injected = false
      const hooks = { drain: async () => {}, settleMutationOwnership: async () => {}, projectIndex: () => {}, projectPurged: () => {} }
      const coordinator = new ResourceLifecycleCoordinator(store, { ...hooks, onPhase: (_record, phase) => {
        if (phase === 'purge-started' && reached++ === boundary) { injected = true; throw new Error(`qualification boundary ${boundary}`) }
      } })
      await coordinator.trash({ taskId: 'task', operationId: 'boundary-trash' })
      const preview = await coordinator.cleanup.preview('task')
      expect(preview.blockers).toEqual([])
      if (boundary === 0) boundaryCount = preview.items.length + 1
      else expect(preview.items.length + 1).toBe(boundaryCount)
      await expect(coordinator.purge({ taskId: 'task', operationId: 'boundary-purge', expectedGeneration: preview.generation, previewDigest: preview.digest }))
        .rejects.toMatchObject({ code: 'resource_purge_failed', cause: expect.objectContaining({ message: `qualification boundary ${boundary}` }), errorInfo: { category: 'internal', retryable: false } })
      expect(injected).toBe(true)
      expect(store.require('task').state).toBe('purge-started')
      await expect(coordinator.restore({ taskId: 'task', operationId: 'restore-partial' })).rejects.toThrow(/purge-started/)
      const restartedStore = new ResourceLifecycleStore({ profileId: 'qualification', profileHome: f.home })
      registerThreadLifecycleGate(f.home, restartedStore)
      const restarted = new ResourceLifecycleCoordinator(restartedStore, hooks)
      const recovered = await restarted.recover('task')
      expect(recovered.state).toBe('purged')
      expect(existsSync(recovered.location)).toBe(false)
      expect(existsSync(workspace.worktreePath)).toBe(false)
      expect((await restarted.purge({ taskId: 'task', operationId: 'boundary-purge' })).state).toBe('purged')
      expect(git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/mousse/', 'refs/heads/mousse/')).toBe('')
      expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(f.baseSha)
    } finally { f.dispose() }
  }
  expect(boundaryCount).toBeGreaterThan(3)
}, 120_000)
