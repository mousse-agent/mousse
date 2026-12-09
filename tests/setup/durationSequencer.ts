import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

/**
 * Splits `--shard` runs by test duration instead of by file count. Every runner computes the same split from
 * tests/shard-timings.json (seconds per project and file; regenerate with scripts/update-shard-timings.mjs).
 * Files missing from it count as their project's average, so stale timings cost only balance: every file still
 * lands on exactly one shard. Runs without `--shard` never call this.
 */
// Reported test time leaves out loading and setting up each file: about a second and a bit on CI runners.
const PER_FILE_SECONDS = 1.2

export default class DurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!
    let timings: Record<string, Record<string, number>>
    try {
      timings = JSON.parse(readFileSync(new URL('../shard-timings.json', import.meta.url), 'utf8'))
    } catch {
      return super.shard(files)
    }
    const root = this.ctx.config.root
    const byProject = new Map<string, { spec: TestSpecification; file: string }[]>()
    for (const spec of files) {
      const name = spec.project.name
      const file = relative(root, spec.moduleId).split('\\').join('/')
      byProject.set(name, [...(byProject.get(name) ?? []), { spec, file }])
    }
    const mine: TestSpecification[] = []
    // Projects run one after another, so each is balanced on its own.
    for (const [name, specs] of [...byProject].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const known = timings[name] ?? {}
      const values = Object.values(known)
      const average = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 1
      const weighted = specs
        .map((entry) => ({ ...entry, seconds: (known[entry.file] ?? average) + PER_FILE_SECONDS }))
        .sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
      const loads = new Array<number>(count).fill(0)
      for (const entry of weighted) {
        const target = loads.indexOf(Math.min(...loads))
        loads[target] += entry.seconds
        if (target === index - 1) mine.push(entry.spec)
      }
    }
    return mine
  }
}
