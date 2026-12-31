import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { formatBytes } from '../../src/shared/storage'
import { ARCHIVED_FILES_COPY, CLEANUP_COPY, EXTRA_TRIM_COPY, SPARE_COPY } from '../../src/renderer/lib/storageCopy'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

const MB = 1024 * 1024

it('edits policies, shows usage across machines, and lists every worktree by state with its actions, in the real page', async () => {
  const temporaryRoot = realpathSync(tmpdir())
  const directory = realpathSync(mkdtempSync(join(temporaryRoot, 'mousse-storage-settings-')))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await Promise.all([
      build({ entryPoints: [resolve('tests/fixtures/storage-settings/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' }, loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl' }, logLevel: 'silent' }),
      build({ entryPoints: [resolve('tests/fixtures/storage-settings/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['electron'], logLevel: 'silent' })
    ])
    writeFileSync(join(directory, 'index.html'), '<!doctype html><meta charset="utf-8"><style>body{margin:0}*{box-sizing:border-box}</style><link rel="stylesheet" href="entry.css"><div id="root"></div><script src="entry.js"></script>')
    const env = { ...process.env, MOUSSE_STORAGE_SETTINGS_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-6000) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-6000) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    const code = await exited
    const report = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8'))
    expect(report.ok, `${report.error ?? ''}\n${output}`).toBe(true)
    expect(code, output).toBe(0)
    expect(report.errors).toEqual([])
    expect(report.failures).toEqual([])

    // The saved values reach the controls, and every rule is a title and one short line.
    expect(report.initial).toMatchObject({ remove: '14', trim: '10', subagents: '1', lowDisk: '10', groups: [true, true, true], machineSelect: true, measuredAt: 'Measured 5m ago', order: ['storage-usage', 'storage-cleanup', 'storage-worktrees'] })
    for (const row of report.initial.ruleRows) {
      expect(row.text, row.id).not.toContain('Never deletes')
    }
    expect(report.initial.worktreesNote).toContain('saved first')
    expect(report.initial.projectRows.map((row: any) => [row.label, row.bytes])).toEqual([['Mousse', 700 * MB], ['Website', 280 * MB], ['Other', 100 * MB]])

    // The worktree folder: Mousse's own until one is chosen; choosing and going back each reach the daemon and read back.
    expect(report.worktreeFolder.initial).toContain("New worktrees go in Mousse's own folder, /Users/you/.mousse/repositories.")
    expect(report.worktreeFolder.chosen).toContain('New worktrees go in /Volumes/T7/Mousse worktrees, one folder per project.')
    expect(report.worktreeFolder.reset).toContain('Worktrees made earlier stay where they are: /Volumes/T7/Mousse worktrees.')
    expect(report.worktreeFolder.refused).toEqual({ text: "This drive (exFAT) can't store file permissions, which Git worktrees need. Pick a folder on an APFS, HFS+, NTFS or ext4 drive.", pageError: '', unchanged: true })
    expect(report.worktreeFolder.refusalCleared).toBe(true)
    expect(report.worktreeFolder.calls).toEqual([2, 1])

    // Spare worktrees: each with its size and Remove, and what is too large for one; off says that every one is deleted.
    expect(report.spares).toMatchObject({
      older: false, on: 'true',
      shown: [
        { text: `Mousse${formatBytes(91 * MB)}`, remove: true }, { text: `Website${formatBytes(17 * MB)}`, remove: true },
        { text: `Game${SPARE_COPY.tooLarge} · ${formatBytes(3 * 1024 * MB)}`, remove: false }
      ],
      removed: { dialog: false, call: ['r2'] },
      off: { on: 'false', calls: [[false]], dialog: false }
    })
    expect(report.spares.row).toContain('Turning this off deletes every spare worktree.')

    // Policy editing: each setting is sent, saved and read back; a bad number is never sent.
    const policy = report.policy
    // An empty Custom field, or Escape, goes back to the saved value instead of hiding it.
    expect(policy.emptyBlur).toEqual({ shown: '10', configureCalls: 0 })
    expect(policy.escape).toEqual({ shown: '10' })
    expect(policy.custom45).toMatchObject({ typed: '45', configureCalls: 1, saved: 45, shown: '45', inputGone: true, bound: '' })
    expect(policy.invalid.map((entry: any) => entry.typed)).toEqual(['0', '4000', 'abc', '4.5'])
    for (const entry of policy.invalid) {
      expect(entry.configureCalls, entry.typed).toBe(0)
      expect(entry.bound, entry.typed).toContain('whole number of days from 1 to 3650')
      expect(entry.ariaInvalid, entry.typed).toBe('true')
    }
    expect(policy.stillSaved).toEqual({ daemon: 45, configureCalls: 1 })
    expect(policy.recovered).toMatchObject({ configureCalls: 1, saved: 60, bound: '' })
    expect(policy.removeOff).toBeNull()
    expect(policy.remove7).toBe(7)
    expect(policy.trimOver25).toBe(25)
    expect(policy.subagentsOff).toBeNull()
    expect(policy.lowDisk20).toBe(20)
    expect(policy.otherRulesKept).toEqual({ schemaVersion: 1, worktrees: { removeDays: 7, subagentDays: null, cacheGb: 25, lowDiskFreeGb: 20 } })

    // The worktree list: one group per state, in order, empty ones left out; largest first, saved ones by last use.
    const cleanup = report.cleanup
    expect(cleanup.initialLoads).toBe(0)
    expect(cleanup.match).toBe('live-2')
    expect(cleanup.groups).toEqual([
      { id: 'live', title: 'In use or recent · 2', rows: ['live-1', 'live-2'] },
      { id: 'due', title: 'Due for cleanup · 1', rows: ['due-1'] },
      { id: 'trimmed', title: 'Trimmed · 1', rows: ['trimmed-1'] },
      { id: 'saved', title: 'Saved · 2', rows: ['saved-1', 'saved-2'] },
      { id: 'lost', title: 'Lost · 1', rows: ['lost-1'] },
      { id: 'cannot-save', title: "Can't save · 1", rows: ['cannot-1'] },
      { id: 'unclaimed', title: 'Not made by Mousse · 1', rows: ['folder:/w/threads/stray'] }
    ])
    expect(cleanup.summary).toContain(`${formatBytes(1640 * MB)} in 6 folders, ${formatBytes(900 * MB)} of it dependencies and builds.`)
    expect(cleanup.summary).toContain(`Last 30 days: trimmed 2 (${formatBytes(310 * MB)}), removed 1 (${formatBytes(1200 * MB)}).`)
    expect(cleanup.rows.live).toContain(`Saved and removed in 14 days unless used · ${formatBytes(400 * MB)} · used 1h ago`)
    expect(cleanup.rows.saved).toContain('Saved work of deleted thread Gone thread · used 1mo ago')
    expect(cleanup.rows.unclaimed).toContain(`A Git worktree Mousse did not make on old-branch · 2 changed files · ${formatBytes(30 * MB)} · changed 3d ago`)
    expect(cleanup.rows['cannot-save']).toContain('More than 1,000 ignored files')
    // The common action is an icon button; the rest, and anything that asks first, are in the row's menu.
    expect(cleanup.controls).toEqual({
      'live-1': { primary: 'trim', menu: true }, 'due-1': { primary: 'trim', menu: true }, 'trimmed-1': { primary: 'restore', menu: true }, 'saved-1': { primary: 'restore', menu: true },
      'lost-1': { primary: 'restore', menu: false }, 'cannot-1': { primary: 'trim', menu: true }, 'folder:/w/threads/stray': { primary: 'trim', menu: true }
    })
    expect(cleanup.menu).toEqual({ 'live-1': ['Keep ready'], 'due-1': ['Keep ready'], 'saved-1': ['Forget…'], 'cannot-1': ['Keep ready', 'Remove…'], 'folder:/w/threads/stray': ['Remove…'] })
    // Restore acts at once and the row moves; the usage is measured again.
    expect(cleanup.restore).toEqual({ calls: [['restore', 'saved-1', null]], dialog: false, group: 'live' })
    expect(cleanup.keepReady.call).toEqual(['keepReady', 'live-1', { keepReady: true }])
    expect(cleanup.keepReady.row).toContain('Kept ready: never trimmed or removed')
    // Forget and Remove lose files for good: each asks first, says what goes, and sends nothing until confirmed.
    expect(cleanup.forgetDialog.text).toContain(CLEANUP_COPY.forgetTitle)
    expect(cleanup.forgetDialog.text).toContain('Gone thread')
    expect(cleanup.forgetDialog.text).toContain(CLEANUP_COPY.forget)
    expect(cleanup.forgetDialog).toMatchObject({ button: 'Forget', callsBefore: 2 })
    // Forget sends back what the list showed it acting on.
    expect(cleanup.forget.call).toEqual(['forget', 'saved-2', { confirm: 'c-saved-2' }])
    expect(cleanup.forget.status).toBe('live')
    expect(cleanup.forget.rows).toEqual(['live-1', 'saved-1', 'live-2'])
    expect(cleanup.removeDialog.text).toContain(CLEANUP_COPY.removeTitle)
    expect(cleanup.removeDialog.text).toContain('Its files are saved first and come back with Restore. Its branch stays.')
    expect(cleanup.removeDialog.button).toBe('Remove')
    expect(cleanup.removeCancelled).toEqual({ callsAdded: 0, row: true })
    expect(cleanup.actionError).toEqual({ text: "Couldn't trim Small thread. Thread is in use.", group: 'live' })
    // Clean up now runs the rules and shows the new last check; a failed run says so.
    expect(cleanup.enabled).toBe(true)
    expect(cleanup.run.error).toBe(false)
    expect(cleanup.run.summary).toContain(`trimmed 1 (${formatBytes(20 * MB)}), removed 0.`)
    expect(cleanup.failure).toBe('Cleanup did not finish. The cleanup service stopped.')

    // Extra folders to trim: saved with the project, read back, and a name with a slash never sent.
    expect(report.extraTrim).toEqual({
      initial: '',
      refused: { text: EXTRA_TRIM_COPY.invalid, calls: 0 },
      saved: { call: { projectId: 'p1', trimFolders: ['.venv', '.gradle'] }, shown: '.venv, .gradle', problem: false },
      otherProject: '.venv'
    })

    // Group by changes the table; each view shows its total once, as the sum of its rows, and one tile per row
    // whose colour matches the row's swatch; there is no separate legend.
    const { project, thread, kind } = report.usage.byGroup
    expect(project.rows.map((row: any) => row.label)).toEqual(['Mousse', 'Website', 'Other'])
    expect(thread.rows.map((row: any) => [row.label, row.bytes])).toEqual([['Fix storage', 500 * MB], ['Add search', 200 * MB], ['Landing page', 50 * MB], ['Gone thread', 30 * MB], ['Other', 300 * MB]])
    // Logs are one of Other's parts, listed under it.
    expect(kind.rows.map((row: any) => row.label)).toEqual(['Worktrees', 'Browser data', 'Threads', 'Other'])
    expect([project.rows.length, thread.rows.length, kind.rows.length]).toEqual([3, 5, 4])
    for (const view of [project, thread, kind]) {
      const total = view.rows.reduce((sum: number, row: any) => sum + row.bytes, 0)
      expect(view.total).toBe(`${formatBytes(total)} in total`)
      expect(view.tiles).toBe(view.rows.length)
      expect(view.legend).toBe(0)
      expect(view.swatchesMatch).toBe(true)
    }
    expect(report.usage.sortedByName).toEqual(['Browser data', 'Threads', 'Worktrees', 'Other'])
    expect(report.usage.sortedByNameDesc).toEqual(['Worktrees', 'Threads', 'Browser data', 'Other'])

    // Refresh measures again for this computer only; another machine is just read again.
    expect(report.usage.refreshLocal).toEqual({ options: { refresh: true }, measured: 'Measured just now' })
    expect(report.usage.machineOptions).toEqual(['self', 'nod_laptop', 'nod_server', 'nod_phone', 'all'])
    expect(report.usage.laptop.hubCalls).toEqual([{ target: 'nod_laptop' }])
    expect(report.usage.laptop.rows.map((row: any) => [row.label, row.bytes])).toEqual([['Laptop project', 300 * MB], ['Other', 20 * MB]])
    expect(report.usage.laptopRefresh).toEqual({ localCallsAdded: 0, hubCallsAdded: 1, hubParams: { target: 'nod_laptop' } })

    // A machine that refuses or is offline is Unavailable with the reason, never a zero.
    expect(report.usage.server.table).toBe(false)
    expect(report.usage.server.text).toBe('Server: Unavailable · Older version or no permission')
    expect(report.usage.server.none).toBe('No usage to show.')
    expect(report.usage.phone).toEqual({ text: 'Phone: Unavailable · Offline', asked: 0 })
    const all = report.usage.all
    expect(all.project.unavailable).toContain('Server: Unavailable · Older version or no permission')
    expect(all.project.unavailable).toContain('Phone: Unavailable · Offline')
    expect(all.project.total).toContain('in total')
    expect(all.project.rows.map((row: any) => row.key)).toEqual(expect.arrayContaining(['self:p1', 'nod_laptop:p9']))
    expect(all.project.machineColumn).toBe(true)
    expect(all.kind.machineColumn).toBe(false)
    expect(all.kind.rows.find((row: any) => row.label === 'Worktrees').bytes).toBe(980 * MB)

    // A reply that fails validation is refused before anything is drawn.
    expect(report.usage.malformed).toMatchObject({ table: false, rows: 0, none: 'No usage to show.' })
    expect(report.usage.malformed.text).toBe('This computer: Unavailable · Sent an unreadable reply')

    // The files of archived threads go only once confirmed, with their size said; the numbers are measured again.
    expect(report.usage.archivedFiles).toMatchObject({ calls: 0, removed: 1, refreshed: [{ refresh: true }] })
    expect(report.usage.archivedFiles.dialog).toContain(ARCHIVED_FILES_COPY.title)
    expect(report.usage.archivedFiles.dialog).toContain(ARCHIVED_FILES_COPY.body(formatBytes(18 * MB)))

    // Selecting a row goes somewhere.
    // A measured thread that is no longer in the thread list is a label, not a link.
    expect(report.links.goneThread).toEqual({ listed: true, linked: false })
    expect(report.links.localThread).toEqual({ select: 't1', settingsOpen: false })
    expect(report.links.project).toEqual({ select: 't2' })
    expect(report.links.kind).toEqual({ scrolledTo: 'storage-worktrees', logsIsLabel: true })
    expect(report.links.remoteThread).toEqual({ select: 'nod_laptop:r1', dialog: false })

    // With every rule off, Clean up now says why it is disabled and asks for nothing.
    expect(report.noRule).toEqual({ disabled: true, title: CLEANUP_COPY.noRule, policy: { schemaVersion: 1, worktrees: { removeDays: null, subagentDays: null, cacheGb: null, lowDiskFreeGb: null } }, runCallsAdded: 0 })
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited?.catch(() => undefined) }
    if (dirname(directory) !== temporaryRoot || !basename(directory).startsWith('mousse-storage-settings-')) throw new Error('Refusing cleanup outside owned storage settings fixture directory')
    rmSync(directory, { recursive: true, force: true })
  }
}, 90000)
