// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { searchSettings, type SettingsSearchPage } from '../../src/renderer/lib/settingsSearch'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PAGES: SettingsSearchPage[] = [
  { id: 'general', label: 'General', keywords: ['notification'] },
  { id: 'appearance', label: 'Appearance', keywords: ['theme'] },
  { id: 'chat', label: 'Chat', keywords: ['conversation', 'composer', 'width'] },
  { id: 'activity', label: 'Activity', keywords: ['heatmap'] },
  { id: 'providers', label: 'Providers', keywords: ['api key', 'subscription'] },
  { id: 'agents', label: 'Agents', keywords: ['context'] },
  { id: 'guardrails', label: 'Guardrails', keywords: ['limits', 'loop'] },
  { id: 'integrations', label: 'Skills & MCP', keywords: ['skills', 'mcp'] },
  { id: 'speech', label: 'Speech', keywords: ['voice'] },
  { id: 'shortcuts', label: 'Shortcuts', keywords: ['keyboard', 'hotkeys'] },
  { id: 'connections', label: 'Devices', keywords: ['network', 'pair'] },
  { id: 'storage', label: 'Storage', keywords: ['trash', 'disk'] }
]

/** Every renderer source file, to check that each search anchor is on a real row. */
function rendererSources(dir = join(__dirname, '../../src/renderer')): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return rendererSources(path)
    return /\.tsx$/.test(name) ? [readFileSync(path, 'utf8')] : []
  })
}

describe('the settings search', () => {
  it('finds a setting by its title, naming its page and where it lands', () => {
    expect(searchSettings('telemetry', PAGES)[0]).toEqual({ title: 'Telemetry', section: 'providers', anchor: 'providers-telemetry' })
    expect(searchSettings('default model', PAGES)[0]).toEqual({ title: 'Default model', section: 'agents', anchor: 'agents-default-model' })
    expect(searchSettings('compact context', PAGES)).toEqual([])
    expect(searchSettings('worktree folder', PAGES)[0]).toEqual({ title: 'Worktree folder', section: 'storage', anchor: 'storage-worktree-folder' })
    expect(searchSettings('window transparency', PAGES)[0]).toMatchObject({ title: 'Window transparency', section: 'appearance' })
    expect(searchSettings('in-app glass', PAGES)[0]).toMatchObject({ title: 'In-app glass', anchor: 'appearance-app-glass' })
  })
})
