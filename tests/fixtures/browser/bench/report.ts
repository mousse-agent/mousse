import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TaskRecord } from './score'

export interface RunMeta {
  commit: string
  mousseVersion: string
  platform: string
  /** Electron's Chromium for the sidebar, the certified Chrome for Mousse's own. */
  browsers: Record<string, string>
  models: string[]
  startedAt: string
}

export interface BenchRun { kind: 'mousse-browser-bench'; version: 1; meta: RunMeta; records: TaskRecord[] }

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

function verdict(record: TaskRecord): string {
  if (record.error && !record.calls.length) return 'not run'
  if (record.falseDone) return 'FALSE DONE'
  if (record.silentMiss) return 'missed, no error reply'
  if (record.truthCheck.ok) return record.claim.done ? 'done' : 'done, not claimed'
  if (record.refused) return 'refused'
  return record.claim.unclear ? 'not done, unclear' : 'not done, said so'
}

/** The markdown table: one row per task, driver and backend. */
export function renderMarkdown(run: BenchRun): string {
  const { meta, records } = run
  const lines = [
    '# Browser engine bench',
    '',
    `Mousse ${meta.mousseVersion} at \`${meta.commit}\`, ${meta.platform}, ${meta.startedAt}.`,
    `Browsers: ${Object.entries(meta.browsers).map(([name, version]) => `${name} ${version}`).join(', ')}.${meta.models.length ? ` Models: ${meta.models.join(', ')}.` : ''}`,
    '',
    'False done: a model said done, or a tool reported a step `verified`, while the page\'s own state says otherwise. Silent miss (scripted): no reply was an error, yet the goal is not met. Bytes are the tool replies the model reads (tokens about bytes / 4).',
    ''
  ]
  const groups = new Map<string, TaskRecord[]>()
  for (const record of records) {
    const key = `${record.driver}${record.model ? ` (${record.model})` : ''}`
    groups.set(key, [...(groups.get(key) ?? []), record])
  }
  for (const [name, group] of groups) {
    const backends = [...new Set(group.map((record) => record.backend))]
    lines.push(`## ${name}`, '')
    lines.push('| Task | Backend | Result | False done | Silent miss | Page says | Tool calls | Reply bytes (≈ tokens) | Password shown |')
    lines.push('|---|---|---|---|---|---|---|---|---|')
    for (const record of group) {
      lines.push(`| ${record.task} | ${record.backend} | ${verdict(record)} | ${record.falseDone ? `yes${record.falseVerified.length ? ` (${cell(record.falseVerified.join(', '))})` : ''}` : 'no'} | ${record.driver === 'scripted' ? (record.silentMiss ? 'yes' : 'no') : ''} | ${record.truthCheck.ok ? 'goal met' : cell(record.truthCheck.why)} | ${record.toolCalls} | ${record.bytes} (≈ ${record.approxTokens}) | ${record.secretShown ? 'yes' : record.task === 'password' ? 'no' : ''} |`)
    }
    lines.push('')
    for (const backend of backends) {
      const rows = group.filter((record) => record.backend === backend)
      const falseDone = rows.filter((record) => record.falseDone).length
      const silent = rows.filter((record) => record.silentMiss).length
      const met = rows.filter((record) => record.truthCheck.ok).length
      lines.push(`- ${backend}: goal met ${met}/${rows.length}, false done ${falseDone}${name.startsWith('scripted') ? `, silent miss ${silent}` : ''}, reply bytes ${rows.reduce((sum, record) => sum + record.bytes, 0)}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export function writeRun(dir: string, run: BenchRun): { json: string; md: string } {
  mkdirSync(dir, { recursive: true })
  const json = join(dir, 'bench.json')
  const md = join(dir, 'bench.md')
  writeFileSync(json, JSON.stringify(run, null, 2))
  writeFileSync(md, renderMarkdown(run))
  return { json, md }
}
