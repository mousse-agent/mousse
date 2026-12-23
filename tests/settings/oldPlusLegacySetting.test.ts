import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'

let home: string | undefined
afterEach(() => {
  vi.restoreAllMocks()
  if (home) rmSync(home, { recursive: true, force: true })
})

it('loads a mousse.conf from an older build that still holds experimental.plusLegacy, quietly and without it', () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-old-plus-legacy-'))
  writeFileSync(join(home, 'mousse.conf'), JSON.stringify({ version: 1, settings: { experimental: { plusLegacy: true, subagentWorktrees: true } } }))
  const error = vi.spyOn(console, 'error')
  const warn = vi.spyOn(console, 'warn')
  const settings = new SettingsStore(MousseConfigStore.loadProfile(home)).get()
  expect(settings.experimental.subagentWorktrees).toBe(true)
  expect('plusLegacy' in settings.experimental).toBe(false)
  expect(error).not.toHaveBeenCalled()
  expect(warn).not.toHaveBeenCalled()
})
