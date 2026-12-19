#!/usr/bin/env node
/**
 * Bounded Windows packaged CLI/daemon qualification.
 *
 *   node scripts/qualification/windows/run.mjs \
 *     --package C:\path\to\win-unpacked \
 *     --work-root C:\path\to\task-owned-root
 *
 * Does not rebuild the package, install OS startup, download Chrome,
 * or use ~/.mousse / default AppData.
 */
import {
  parseRunnerArgs,
  runWindowsPackageQualification
} from './windowsPackageQualification.mjs'

const HELP = `Usage:
  node scripts/qualification/windows/run.mjs --package <win-unpacked> --work-root <dir>

Exercises the packaged Windows CLI/daemon against task-owned MOUSSE_HOME
and Electron userData. Writes evidence/report.json under --work-root.
`

const argv = process.argv.slice(2)
let args
try {
  args = parseRunnerArgs(argv.length ? argv : ['--help'])
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 2
  process.exit()
}

if (args.help) {
  process.stdout.write(HELP)
  if (argv.length === 0) process.exitCode = 2
  process.exit()
}

const report = await runWindowsPackageQualification(args)
process.stdout.write(
  JSON.stringify(
    {
      ok: report.ok,
      worktreeSha: report.worktreeSha,
      evidenceDir: report.evidenceDir,
      resultCounts: report.resultCounts,
      cases: report.cases.map((item) => ({ id: item.id, status: item.status }))
    },
    null,
    2
  ) + '\n'
)
process.exitCode = report.ok ? 0 : 1
