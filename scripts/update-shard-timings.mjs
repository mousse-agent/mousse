#!/usr/bin/env node
// Regenerates tests/shard-timings.json from the full-suite jobs of a finished CI run:
//   node scripts/update-shard-timings.mjs <run-id>
// Needs the GitHub CLI. Per-file times come from Vitest's default reporter lines in the job logs.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const runId = process.argv[2]
if (!/^\d+$/.test(runId ?? '')) {
  console.error('usage: node scripts/update-shard-timings.mjs <run-id>')
  process.exit(2)
}
const log = execFileSync('gh', ['run', 'view', runId, '--log'], { encoding: 'utf8', maxBuffer: 1 << 30 })
const line = /Full test suite \(\d+\)\t.*?[✓❯↓×] +(\w+) +(tests\/\S+) \(\d+ tests?[^)]*\)(?: +(\d+)ms)?/
const timings = {}
for (const raw of log.split('\n')) {
  const match = line.exec(raw.replace(/(\x1b|\^\[)\[[0-9;]*m/g, ''))
  if (!match) continue
  const [, project, file, ms] = match
  ;(timings[project] ??= {})[file] = Math.round(Number(ms ?? 0) / 100) / 10
}
const sorted = Object.fromEntries(Object.keys(timings).sort().map((project) =>
  [project, Object.fromEntries(Object.entries(timings[project]).sort(([a], [b]) => (a < b ? -1 : 1)))]))
const files = Object.values(sorted).reduce((n, p) => n + Object.keys(p).length, 0)
if (files === 0) throw new Error(`no per-file timings found in run ${runId}`)
writeFileSync(new URL('../tests/shard-timings.json', import.meta.url), `${JSON.stringify(sorted, null, 2)}\n`)
console.log(`wrote ${files} file timings from run ${runId}`)
