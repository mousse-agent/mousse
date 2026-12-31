import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { buildSync } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'
import { filterUsageStatsSnapshot } from '../src/shared/lineEditStats'
import { LineEditStatsStore } from '../src/mms/stats/LineEditStatsStore'

const execFileAsync = promisify(execFile)

const originalHome = process.env.MOUSSE_HOME
afterEach(() => {
  if (originalHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = originalHome
})

function seedLegacyJson(home: string, count: number, days: Record<string, { orchestrator: number; manual: number }> = {}): void {
  const now = Date.parse('2026-12-21T12:00:00.000Z')
  const turns = Array.from({ length: count }, (_, i) => ({
    timestamp: new Date(now - (count - i) * 60_000).toISOString(),
    provider: i % 2 === 0 ? 'openai' : 'anthropic',
    model: i % 2 === 0 ? 'gpt-test' : 'claude-test',
    input: 1000 + (i % 500),
    output: 200 + (i % 100),
    cacheRead: 5000 + (i % 1000),
    cacheWrite: 100 + (i % 50)
  }))
  writeFileSync(join(home, 'line-edits.json'), JSON.stringify({ days, turns }, null, 2), 'utf-8')
}

describe('usage analytics', () => {
  it('imports legacy line-edits.json once into SQLite and keeps concurrent writers intact', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-usage-'))
    process.env.MOUSSE_HOME = home
    try {
      writeFileSync(
        join(home, 'line-edits.json'),
        JSON.stringify({
          days: { '2026-12-20': { orchestrator: 5, manual: 2 } },
          turns: [{
            timestamp: '2026-12-20T12:00:00.000Z',
            provider: 'openai',
            model: 'GPT',
            input: 12.4,
            output: 3,
            cacheRead: -2,
            cacheWrite: 1
          }]
        }),
        'utf-8'
      )
      const now = () => Date.parse('2026-12-21T12:00:00.000Z')
      const store = new LineEditStatsStore(home, { now })
      const guiStore = new LineEditStatsStore(home, { now })
      // New writes go to SQLite, not back to line-edits.json.
      store.recordUsage({
        timestamp: '2026-12-21T12:00:00.000Z',
        provider: 'anthropic',
        model: 'Claude',
        input: 20.6,
        output: 4,
        cacheRead: -1,
        cacheWrite: 2
      })
      guiStore.record('manual', 7, new Date('2026-12-21T13:00:00.000Z'))
      store.record('orchestrator', 3, new Date('2026-12-21T13:00:00.000Z'))
      store.close()
      guiStore.close()

      expect(existsSync(join(home, 'line-edits.db'))).toBe(true)
      // Legacy file stays untouched after import.
      expect(JSON.parse(readFileSync(join(home, 'line-edits.json'), 'utf8')).turns).toHaveLength(1)

      const reloaded = new LineEditStatsStore(home, { now })
      const usage = reloaded.getUsageSnapshot()
      expect(usage.turns).toHaveLength(2)
      expect(reloaded.getUsageSnapshot('summary')).toEqual({ ...usage, turns: [] })
      expect(usage.turns[0]).toMatchObject({ provider: 'openai', model: 'GPT', input: 12, output: 3, cacheRead: 0, cacheWrite: 1 })
      expect(usage.turns[1]).toMatchObject({ provider: 'anthropic', model: 'Claude', input: 21, output: 4, cacheRead: 0, cacheWrite: 2 })
      expect(reloaded.getSnapshot(new Date('2026-12-21T13:00:00.000Z')).total).toBe(17)
      reloaded.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('prunes raw turns past retention while keeping daily rollups and totals', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-usage-ret-'))
    try {
      const store = new LineEditStatsStore(home, {
        retentionDays: 90,
        now: () => Date.parse('2026-12-21T12:00:00.000Z')
      })
      store.recordUsage({
        timestamp: '2026-08-01T10:00:00.000Z',
        provider: 'openai',
        model: 'old-model',
        input: 100,
        output: 20,
        cacheRead: 30,
        cacheWrite: 10
      })
      store.recordUsage({
        timestamp: '2026-12-20T10:00:00.000Z',
        provider: 'anthropic',
        model: 'new-model',
        input: 200,
        output: 40,
        cacheRead: 60,
        cacheWrite: 20
      })
      const pruned = store.pruneExpiredTurns()
      expect(pruned).toBe(1)
      const usage = store.getUsageSnapshot()
      expect(usage.turns).toHaveLength(1)
      expect(usage.turns[0]?.model).toBe('new-model')
      expect(usage.days['2026-08-01']).toEqual({ input: 100, output: 20, cached: 40, tokens: 160 })
      expect(usage.days['2026-12-20']).toEqual({ input: 200, output: 40, cached: 80, tokens: 320 })
      expect(usage.totals.tokens).toBe(480)
      // Pruned provider and model choices must remain intact in the snapshot and UI filter calculation.
      expect(usage.providers).toEqual(['anthropic', 'openai'])
      expect(usage.models).toEqual(['new-model', 'old-model'])
      expect(filterUsageStatsSnapshot(usage, 'all', 'all').totals.tokens).toBe(480)
      expect(filterUsageStatsSnapshot(usage, 'all', 'all').totals.cacheRatio).toBeCloseTo(90 / 390, 6)
      expect(filterUsageStatsSnapshot(usage, 'openai', 'all').totals.tokens).toBe(160)
      expect(filterUsageStatsSnapshot(usage, 'openai', 'old-model').days['2026-08-01']).toEqual({
        input: 100,
        output: 20,
        cached: 40,
        tokens: 160
      })
      store.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('survives simultaneous two-process first open and import without database is locked', async () => {
    const bundleDir = mkdtempSync(join(tmpdir(), 'mousse-usage-bundle-'))
    const bundlePath = join(bundleDir, 'store.mjs')
    buildSync({
      entryPoints: [join(process.cwd(), 'src/mms/stats/LineEditStatsStore.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile: bundlePath
    })
    const script = `
      import { LineEditStatsStore } from ${JSON.stringify(pathToFileURL(bundlePath).href)};
      const [home, model] = process.argv.slice(1);
      const store = new LineEditStatsStore(home, { now: () => Date.parse('2026-12-21T12:00:00.000Z') });
      store.recordUsage({
        timestamp: '2026-12-21T12:00:00.000Z',
        provider: 'openai',
        model,
        input: 10,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0
      });
      store.close();
    `
    try {
      const failures: string[] = []
      for (let round = 0; round < 20; round++) {
        const home = mkdtempSync(join(tmpdir(), `mousse-usage-race-${round}-`))
        try {
          seedLegacyJson(home, 50)
          const results = await Promise.allSettled([
            execFileAsync(process.execPath, ['--input-type=module', '-e', script, home, 'proc-a']),
            execFileAsync(process.execPath, ['--input-type=module', '-e', script, home, 'proc-b'])
          ])
          const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
          if (rejected.length > 0) {
            failures.push(`round ${round}: ${rejected.map((r) => String(r.reason?.stderr ?? r.reason)).join(' | ')}`)
            continue
          }
          const verify = new LineEditStatsStore(home, { now: () => Date.parse('2026-12-21T12:00:00.000Z') })
          const count = verify.getUsageSnapshot().turns.length
          verify.close()
          if (count !== 52) failures.push(`round ${round}: expected 52 turns, got ${count}`)
        } finally {
          rmSync(home, { recursive: true, force: true })
        }
      }
      expect(failures).toEqual([])
    } finally {
      rmSync(bundleDir, { recursive: true, force: true })
    }
  })

  it('does not mark legacy import done after a failed read or invalid JSON', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-usage-retry-'))
    try {
      const legacyPath = join(home, 'line-edits.json')
      writeFileSync(legacyPath, '{not-valid-json', 'utf-8')
      const now = () => Date.parse('2026-12-21T12:00:00.000Z')
      const first = new LineEditStatsStore(home, { now })
      expect(first.getUsageSnapshot().turns).toHaveLength(0)
      first.close()

      const db = new DatabaseSync(join(home, 'line-edits.db'), { readOnly: true })
      const marker = db.prepare("SELECT value FROM meta WHERE key = 'legacy_import_done'").get()
      db.close()
      expect(marker).toBeUndefined()

      // Restoring valid JSON lets the next open import it.
      seedLegacyJson(home, 2)
      const second = new LineEditStatsStore(home, { now })
      expect(second.getUsageSnapshot().turns).toHaveLength(2)
      second.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('isolates write errors in record() and recordUsage() so callers do not fail', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-usage-err-'))
    try {
      const now = () => Date.parse('2026-12-21T12:00:00.000Z')
      const store = new LineEditStatsStore(home, { now })
      // Seed and verify normal write first.
      store.record('manual', 4, new Date('2026-12-21T12:00:00.000Z'))
      const dbPath = store.dbPath
      store.close()

      // Make the DB read-only via chmod so writes fail; also hold a fresh store referencing it.
      const roStore = new LineEditStatsStore(home, { now })
      // Simulate a closed/broken database write by closing the internal handle indirectly or locking with another conn.
      const blocker = new DatabaseSync(dbPath, { timeout: 0 })
      blocker.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;')
      try {
        // Reduce roStore busy timeout to fail fast instead of stalling the test for 5s.
        const internalDb = (roStore as unknown as { db?: DatabaseSync }).db
        internalDb?.exec('PRAGMA busy_timeout=0;')
        expect(() => roStore.record('manual', 5, new Date('2026-12-21T12:00:00.000Z'))).not.toThrow()
        expect(() => roStore.recordUsage({
          timestamp: '2026-12-21T12:01:00.000Z',
          provider: 'openai',
          model: 'gpt-test',
          input: 10,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0
        })).not.toThrow()
      } finally {
        blocker.exec('ROLLBACK')
        blocker.close()
        roStore.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('commits each recordUsage in WAL at synchronous=NORMAL, so no commit fsyncs on the main thread', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-usage-sync-'))
    try {
      seedLegacyJson(home, 200)
      const now = () => Date.parse('2026-12-21T12:00:00.000Z')
      const store = new LineEditStatsStore(home, { now })
      store.recordUsage({
        timestamp: '2026-12-21T12:01:00.000Z',
        provider: 'openai',
        model: 'gpt-test',
        input: 1200,
        output: 300,
        cacheRead: 4000,
        cacheWrite: 100
      })
      // synchronous is per connection, so read it on the connection that commits the turns.
      // WAL + FULL fsyncs the log on every commit; WAL + NORMAL (1) does not.
      const writer = (store as unknown as { db: DatabaseSync }).db
      const level = (writer.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
      const journalMode = (writer.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode
      store.close()
      expect(journalMode).toBe('wal')
      expect(level).toBe(1)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
