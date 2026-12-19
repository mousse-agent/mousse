import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunStore } from '../../src/mms/run/RunStore'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { mutateDurableQueue } from '../../src/mms/queue/durableQueue'
import { latestReplyPreview } from '../../src/shared/threadPreview'
import type { ChatMessage } from '../../src/shared/types'

const dirs: string[] = []
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-pr1-cuts-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PR 1 durability-neutral hot-path cuts', () => {
  it('indexes effects(run_id) for EffectOutbox.listForRun while preserving synchronous=FULL', () => {
    const dir = makeDir()
    const db = new ProfileDatabase({ profileHome: dir })
    try {
      const store = new RunStore(db)
      const outbox = new EffectOutbox(store)
      const run = store.createRun({ threadId: 't1', source: 'user' })
      outbox.enqueue({ threadId: 't1', runId: run.runId, kind: 'turn.start', payload: { ok: true } })

      const plan = db
        .statement('EXPLAIN QUERY PLAN SELECT * FROM effects WHERE run_id = ? ORDER BY created_at, effect_id')
        .all(run.runId)
        .map((row) => String(row.detail))
        .join(' | ')
      expect(plan).toContain('USING INDEX effects_run')
      expect(plan).not.toContain('SCAN effects')
      expect(outbox.listForRun(run.runId)).toHaveLength(1)
      expect(Number(db.statement('PRAGMA synchronous').get()!.synchronous)).toBe(2)
      expect(String(db.statement('PRAGMA journal_mode').get()!.journal_mode).toLowerCase()).toBe('wal')
    } finally {
      db.close()
    }
  })

  it('skips rewriting queue.json when mutateDurableQueue produces no change', () => {
    const home = makeDir()
    const projects = new ProjectManager(home)
    const store = new ThreadDataStore(projects, home)
    try {
      const thread = store.createThread('Queue Noop')
      const saveSpy = vi.spyOn(store, 'saveMessageQueue')
      mutateDurableQueue(store, thread.id, (items) => items)
      expect(saveSpy).not.toHaveBeenCalled()
    } finally {
      store.closeThreadStorage()
    }
  })

  it('masks a secret straddling the 160-char preview truncation boundary before cutting', () => {
    const secret = 'sk-live-SUPERSECRET9876543210'
    const content = `${'a'.repeat(150)} ${secret} tail`
    const mask = (text: string) => text.replaceAll(secret, '[secret hidden]')
    const messages = [{ id: 'm1', role: 'assistant', content, timestamp: '2026-12-19T00:00:00.000Z' }] as ChatMessage[]
    const preview = latestReplyPreview(messages, mask)
    expect(preview).toBeDefined()
    expect(preview).not.toContain('sk-live-')
    expect(preview).toContain('[secret')
  })
})
