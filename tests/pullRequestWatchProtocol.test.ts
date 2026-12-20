import { describe, expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { gitFoundationFixture } from './fixtures/gitFoundation'

describe('wake rows an earlier pull request watch left', () => {
  it('stay inert at startup, including on threads with no link', async () => {
    const f = gitFoundationFixture()
    const mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    try {
      const project = mms.projects.openProject(f.repo)
      const thread = mms.threads.createThread('No link any more', project.id)
      const { db } = mms.runEngine.store
      db.statement('INSERT INTO inbox(inbox_id, thread_id, kind, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('old-pr-watch', thread.id, 'pr_update', '{"text":"Old watch notice"}', 'pending', new Date().toISOString())
      await mms.start()
      expect(mms.runEngine.inbox.listThreadsWithPending()).not.toContain(thread.id)
      expect(db.statement('SELECT status FROM inbox WHERE inbox_id = ?').get('old-pr-watch')).toEqual({ status: 'pending' })
      expect(mms.runEngine.store.listNonTerminalRuns().filter((run) => run.threadId === thread.id)).toEqual([])
    } finally {
      await mms.stop()
      f.dispose()
    }
  }, 30_000)
})
