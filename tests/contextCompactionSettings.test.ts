import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../src/mms/settings/SettingsStore'

function withHome(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'mousse-context-settings-'))
  try { run(home) } finally { rmSync(home, { recursive: true, force: true }) }
}

/** A mousse.conf written by an earlier build, with the given stored context section. */
function writeStoredContext(home: string, context: Record<string, unknown>): void {
  writeFileSync(join(home, 'mousse.conf'), JSON.stringify({ version: 1, settings: { context } }), 'utf-8')
}

describe('context compaction configuration', () => {
  it('moves the old stored 128k default to the model maximum once', () => withHome((home) => {
    writeStoredContext(home, { compactionEnabled: false, compactionTokens: 128000 })
    const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
    expect(settings.get().context).toEqual({ compactionEnabled: false, compactionTokens: 'model-max', idleCompaction: 'suggest' })
    // 128k chosen after the move stays chosen.
    settings.set({ context: { compactionEnabled: true, compactionTokens: 128000 } })
    expect(new SettingsStore(MousseConfigStore.loadProfile(home)).get().context.compactionTokens).toBe(128000)
  }))
})
