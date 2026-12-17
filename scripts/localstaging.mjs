#!/usr/bin/env node
// Mousse localstaging: a second Mousse beside the installed one, kept up to date with the open `ready` pull requests.
// `update` combines them onto master (no checkout), builds from a warm cache, stages the new version beside the old
// one and restarts localstaging on it, rolling back when it does not start. Mousse itself is never stopped or touched.
// docs/localstaging.md has the layout and the commands; Loki runs `update` when the owner says "localstaging".
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { combineReport, fetchHeads, foldPullRequests, git, leftOutLine, listPullRequests, nothingToTry, orderPullRequests, writeUnionAttributes } from './localstaging/combine.mjs'
import { archiveSource, buildHelpers, linkDependencies, run, typecheck, typecheckCulprits } from './localstaging/build.mjs'
import { appEnvironment, assertLocalstagingHome, currentVersion, defaultPaths, isRunning, listVersions, localstagingVersion, pruneVersions, stageVersion, startLocalstaging, stopLocalstaging, switchAndRestart, switchCurrent, versionId, writeDesktopEntry } from './localstaging/install.mjs'

const HELP = `Usage: node scripts/localstaging.mjs [update|combine|status|open|rollback|remove] [options]

  update     combine the ready PRs onto master, build, and restart localstaging on the new version (default)
  combine    only combine and report what gets in and what is left out, and why
  status     the version in use, its PRs, and whether it is running
  open       start localstaging if it is not running
  rollback   go back to the previous version and restart
  remove     stop localstaging and delete its install and launcher (--with-profile also deletes its home)

Options:
  --prs 3298,3311      only these PRs (default: every open PR labelled ready)
  --label <name>       the label to combine (default ready)
  --repo <owner/name>  default mousse-agent/mousse
  --remote <url>       where to fetch from (default https://github.com/<repo>.git)
  --install <dir>      default ~/.local/share/mousse-localstaging
  --home <dir>         localstaging's own home (default ~/.mousse-localstaging); never ~/.mousse
  --cache <dir>        build cache (default /var/tmp/mousse-localstaging)
  --applications <dir> where the launcher entry goes (default ~/.local/share/applications)
  --cores <n>          CPUs to use (default 6)
  --app-arg <arg>      an extra argument for the app (repeatable)
  --app-env <K=V>      an extra environment variable for the app (repeatable)
  --no-restart         stage and switch, but do not restart
  --force              rebuild even when nothing changed
  --json               print the result as JSON`

function parse(argv) {
  const options = { command: 'update', appArgs: [], appEnv: {}, prs: [], label: 'ready', repo: 'mousse-agent/mousse', cores: 6, restart: true, keep: 2, minFreeGb: 20 }
  const defaults = defaultPaths()
  Object.assign(options, { install: defaults.install, home: defaults.home, applications: defaults.applications, cache: '/var/tmp/mousse-localstaging' })
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].startsWith('--') && argv[i].includes('=') ? [argv[i].slice(0, argv[i].indexOf('=')), argv[i].slice(argv[i].indexOf('=') + 1)] : [argv[i], undefined]
    const value = () => inline ?? argv[++i]
    switch (flag) {
      case 'update': case 'combine': case 'status': case 'open': case 'rollback': case 'remove': options.command = flag; break
      case '--prs': options.prs = value().split(/[,\s]+/).filter(Boolean).map((n) => Number(n.replace(/^#/, ''))); break
      case '--label': options.label = value(); break
      case '--repo': options.repo = value(); break
      case '--remote': options.remote = value(); break
      case '--install': options.install = resolve(value()); break
      case '--home': options.home = resolve(value()); break
      case '--cache': options.cache = resolve(value()); break
      case '--applications': options.applications = resolve(value()); break
      case '--cores': options.cores = Number(value()); break
      case '--app-arg': options.appArgs.push(value()); break
      case '--app-env': { const pair = value(); const at = pair.indexOf('='); if (at < 1) throw new Error('--app-env takes NAME=value.'); options.appEnv[pair.slice(0, at)] = pair.slice(at + 1); break }
      case '--prs-json': options.prsJson = resolve(value()); break
      case '--no-restart': options.restart = false; break
      case '--force': options.force = true; break
      case '--with-profile': options.withProfile = true; break
      case '--json': options.json = true; break
      case '--min-free-gb': options.minFreeGb = Number(value()); break
      case '-h': case '--help': options.command = 'help'; break
      default: throw new Error(`Unknown argument ${argv[i]}. Run with --help.`)
    }
  }
  if (options.prs.some((n) => !Number.isInteger(n) || n <= 0)) throw new Error('--prs takes PR numbers, such as --prs 3298,3311.')
  options.remote ??= `https://github.com/${options.repo}.git`
  return options
}

const log = (options, line) => { if (!options.json) process.stderr.write(`${line}\n`) }
const seconds = (ms) => (ms >= 90000 ? `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s` : `${Math.round(ms / 1000)} s`)

function readManifest(install, id) {
  try { return JSON.parse(readFileSync(join(install, 'versions', id, 'resources', 'app', 'localstaging.json'), 'utf8')) } catch { return undefined }
}

function checkFreeSpace(paths, minGb) {
  for (const path of paths) {
    let dir = path
    while (!existsSync(dir)) dir = resolve(dir, '..')
    const stats = statfsSync(dir)
    const free = (stats.bavail * stats.bsize) / 1024 ** 3
    if (free < minGb) throw new Error(`Only ${free.toFixed(1)} GB free at ${dir}; localstaging needs ${minGb} GB. Nothing was changed.`)
  }
}

function ensureMirror(cache, remote) {
  const mirror = join(cache, 'repo.git')
  if (!existsSync(join(mirror, 'HEAD'))) {
    mkdirSync(mirror, { recursive: true })
    git(mirror, ['init', '--quiet', '--bare'])
    git(mirror, ['remote', 'add', 'origin', remote])
  } else if (git(mirror, ['remote', 'get-url', 'origin']) !== remote) {
    git(mirror, ['remote', 'set-url', 'origin', remote])
  }
  return mirror
}

/** PRs found to break the typecheck, by master and PR head: the same pair is left out again without checking. */
const culpritKey = (base, pr) => `${base}:${pr.number}:${pr.head}`
function readCulprits(cache) {
  try { return JSON.parse(readFileSync(join(cache, 'typecheck-culprits.json'), 'utf8')) } catch { return {} }
}
function rememberCulprits(cache, base, culprits) {
  const known = Object.fromEntries(Object.entries(readCulprits(cache)).filter(([key]) => key.startsWith(`${base}:`)))
  for (const pr of culprits) known[culpritKey(base, pr)] = { reason: pr.reason, errors: pr.errors, with: pr.with, files: pr.files }
  writeFileSync(join(cache, 'typecheck-culprits.json'), `${JSON.stringify(known, null, 2)}\n`)
}

async function combine(options) {
  const mirror = ensureMirror(options.cache, options.remote)
  const prs = options.prsJson ? JSON.parse(readFileSync(options.prsJson, 'utf8')) : listPullRequests({ repo: options.repo, label: options.label, named: options.prs })
  fetchHeads(mirror, prs)
  const attributes = writeUnionAttributes(options.cache)
  const base = git(mirror, ['rev-parse', 'refs/heads/master'])
  const known = readCulprits(options.cache)
  const remembered = prs.filter((pr) => known[culpritKey(base, pr)]).map((pr) => ({ ...pr, ...known[culpritKey(base, pr)] }))
  const order = orderPullRequests(prs.filter((pr) => !remembered.some((r) => r.number === pr.number)))
  const fold = foldPullRequests({ mirror, base: 'refs/heads/master', order, attributes })
  fold.leftOut.push(...remembered)
  return { mirror, attributes, order, fold }
}

function hasFlavour(mirror, commit) {
  try {
    return git(mirror, ['show', `${commit}:src/shared/appFlavour.ts`]).includes("'localstaging'")
  } catch {
    return false
  }
}

async function update(options) {
  const started = Date.now()
  const timings = {}
  assertLocalstagingHome(options.home)
  mkdirSync(options.cache, { recursive: true })
  checkFreeSpace([options.cache, options.install], options.minFreeGb)
  const env = { ...process.env, TMPDIR: join(options.cache, 'tmp') }
  mkdirSync(env.TMPDIR, { recursive: true })
  const logFile = join(options.cache, 'logs', `${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
  mkdirSync(join(options.cache, 'logs'), { recursive: true })

  let t = Date.now()
  let { mirror, attributes, order, fold } = await combine(options)
  timings.combine = Date.now() - t
  log(options, combineReport(fold))
  if (!hasFlavour(mirror, fold.commit)) {
    throw new Error('This combination has no Mousse localstaging flavour (src/shared/appFlavour.ts). Include the PR that adds it, or wait until it is on master.')
  }
  const previous = currentVersion(options.install)
  const previousManifest = previous && readManifest(options.install, previous)
  if (previousManifest?.tree === fold.tree && !options.force) {
    const running = isRunning(options.install)
    if (!running && options.restart) await openApp(options)
    return { status: 'unchanged', id: previous, manifest: previousManifest, report: `Localstaging is already on this combination (${previous}).${running ? '' : ' Started it.'}`, ms: Date.now() - started }
  }

  const src = join(options.cache, 'work', 'src')
  const leftOut = [...fold.leftOut]
  let checks = { typecheck: undefined }
  let deps
  for (let round = 0; ; round++) {
    t = Date.now()
    archiveSource(mirror, fold.commit, src)
    deps = await linkDependencies({ src, cache: options.cache, cores: options.cores, log: logFile, env })
    timings.dependencies = (timings.dependencies ?? 0) + (deps.installed ? deps.ms : 0)
    t = Date.now()
    const [built, checked] = await Promise.all([
      run('npm', ['run', 'build'], { cwd: src, env, cores: options.cores, log: logFile }),
      typecheck({ src, env, cores: options.cores })
    ])
    timings.build = built.ms
    timings.typecheck = checked.ms
    checks.typecheck = { errors: checked.errors, files: checked.files }
    if (built.code !== 0 && !checked.errors) throw new Error(`The build failed (see ${logFile}). Localstaging was not changed.`)
    if (!checked.errors) {
      if (built.code !== 0) throw new Error(`The build failed (see ${logFile}). Localstaging was not changed.`)
      break
    }
    if (round >= 2) throw new Error(`The typecheck still fails after leaving PRs out (${checked.errors} errors in ${checked.files.slice(0, 3).join(', ')}). Localstaging was not changed.`)
    t = Date.now()
    const checkDir = join(options.cache, 'work', 'check')
    const { culprits } = await typecheckCulprits({
      mirror, base: fold.base, included: fold.included, errorFiles: checked.files, attributes,
      check: async (commit) => {
        archiveSource(mirror, commit, checkDir)
        await linkDependencies({ src: checkDir, cache: options.cache, cores: options.cores, log: logFile, env })
        return typecheck({ src: checkDir, env, cores: options.cores })
      }
    })
    timings.culprits = (timings.culprits ?? 0) + (Date.now() - t)
    if (!culprits.length) {
      // The errors come from master itself: say so and go on with the build that worked.
      checks.typecheck.onMaster = true
      if (built.code !== 0) throw new Error(`The build failed (see ${logFile}). Localstaging was not changed.`)
      break
    }
    leftOut.push(...culprits)
    rememberCulprits(options.cache, fold.base, culprits)
    log(options, culprits.map((pr) => `- ${leftOutLine(pr)}`).join('\n'))
    order = order.filter((pr) => !culprits.some((c) => c.number === pr.number))
    fold = foldPullRequests({ mirror, base: 'refs/heads/master', order, attributes })
  }

  t = Date.now()
  const helpers = await buildHelpers({ mirror, commit: fold.commit, src, cache: options.cache, cores: options.cores, env, log: logFile })
  timings.helpers = Date.now() - t

  t = Date.now()
  const id = versionId(new Date(), fold.commit)
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
  const appVersion = localstagingVersion(pkg.version, id)
  const electron = JSON.parse(readFileSync(join(deps.nodeModules, 'electron', 'package.json'), 'utf8')).version
  const manifest = {
    id, version: appVersion, base: fold.base, commit: fold.commit, tree: fold.tree, builtAt: new Date().toISOString(), electron, repo: options.repo,
    included: fold.included.map((pr) => ({ number: pr.number, title: pr.title, url: pr.url, head: pr.head, files: pr.files, nothingToTry: nothingToTry(pr.files) })),
    leftOut: leftOut.map((pr) => ({ number: pr.number, title: pr.title, url: pr.url, head: pr.head, reason: pr.reason, with: pr.with, files: pr.files, errors: pr.errors, line: leftOutLine(pr) })),
    checks, helpersMissing: helpers.missing
  }
  const icon = join(src, 'resources', 'localstaging', 'icon.png')
  stageVersion({ install: options.install, id, build: { src, nodeModules: deps.nodeModules }, appVersion, manifest, icon: existsSync(icon) ? icon : undefined, helpers: helpers.dirs, depsHash: deps.hash })
  timings.stage = Date.now() - t

  const appEnv = appEnvironment(env, { home: options.home, defaultHome: defaultPaths().home, extra: options.appEnv })
  delete appEnv.TMPDIR
  let restart = { ok: true, skipped: !options.restart }
  t = Date.now()
  if (options.restart) {
    restart = await switchAndRestart({
      install: options.install, id, previous, home: options.home, env: appEnv, args: appArgs(options), expectVersion: appVersion,
      previousVersion: previousManifest?.version, log: join(options.cache, 'logs', 'app.log')
    })
  } else {
    switchCurrent(options.install, id)
  }
  timings.restart = Date.now() - t

  if (process.platform === 'linux') writeDesktopEntry(options.applications, options.install, appArgs(options))
  installScript(src, options.install)
  pruneVersions(options.install, options.keep)

  const ms = Date.now() - started
  const lines = [restart.ok
    ? `Localstaging ${restart.skipped ? 'staged' : 'updated'} to ${id} in ${seconds(ms)} (master ${fold.base.slice(0, 7)} + ${fold.included.length} PRs).`
    : `The new build did not start (${restart.reason}); localstaging is back on ${previous ?? 'nothing'}.`,
  combineReport({ ...fold, leftOut })]
  if (helpers.missing.length) lines.push(`Not in this build: ${helpers.missing.join(', ')}.`)
  if (checks.typecheck?.onMaster) lines.push(`The typecheck fails on master itself (${checks.typecheck.errors} errors); built anyway.`)
  return { status: restart.ok ? 'updated' : 'rolled-back', id, manifest, timings, ms, report: lines.join('\n'), log: logFile }
}

function appArgs(options) {
  return process.platform === 'linux' ? ['--no-sandbox', ...options.appArgs] : options.appArgs
}

/**
 * Keeps a copy of this script in the install, so Loki always has one to run: the build's own when it has one,
 * otherwise the one running now.
 */
function installScript(src, install) {
  const fromBuild = join(src, 'scripts')
  const from = existsSync(join(fromBuild, 'localstaging.mjs')) ? fromBuild : dirname(fileURLToPath(import.meta.url))
  if (resolve(from) === resolve(install, 'bin')) return
  const bin = join(install, 'bin')
  rmSync(`${bin}.next`, { recursive: true, force: true })
  mkdirSync(`${bin}.next`, { recursive: true })
  cpSync(join(from, 'localstaging.mjs'), join(`${bin}.next`, 'localstaging.mjs'))
  cpSync(join(from, 'localstaging'), join(`${bin}.next`, 'localstaging'), { recursive: true })
  rmSync(bin, { recursive: true, force: true })
  renameSync(`${bin}.next`, bin)
}

async function openApp(options) {
  assertLocalstagingHome(options.home)
  if (isRunning(options.install)) return { status: 'running' }
  const id = currentVersion(options.install)
  if (!id) throw new Error('Localstaging is not installed yet. Run update first.')
  const env = appEnvironment(process.env, { home: options.home, defaultHome: defaultPaths().home, extra: options.appEnv })
  const started = await startLocalstaging({ install: options.install, home: options.home, env, args: appArgs(options), expectVersion: readManifest(options.install, id)?.version })
  return { status: started.ok ? 'started' : 'failed', id, reason: started.reason }
}

async function main() {
  const options = parse(process.argv.slice(2))
  let result
  switch (options.command) {
    case 'help': process.stdout.write(`${HELP}\n`); return
    case 'combine': {
      mkdirSync(options.cache, { recursive: true })
      const { fold } = await combine(options)
      result = { status: 'combined', base: fold.base, commit: fold.commit, included: fold.included.map((pr) => pr.number), leftOut: fold.leftOut.map((pr) => ({ number: pr.number, line: leftOutLine(pr) })), report: combineReport(fold) }
      break
    }
    case 'update': result = await update(options); break
    case 'status': {
      const id = currentVersion(options.install)
      const manifest = id && readManifest(options.install, id)
      result = { status: id ? (isRunning(options.install) ? 'running' : 'stopped') : 'not-installed', id, versions: listVersions(options.install), manifest,
        report: id ? `Localstaging ${id} (${manifest?.included?.length ?? '?'} PRs) is ${isRunning(options.install) ? 'running' : 'not running'}.` : 'Localstaging is not installed.' }
      break
    }
    case 'open': result = await openApp(options); result.report = `Localstaging: ${result.status}${result.reason ? ` (${result.reason})` : ''}.`; break
    case 'rollback': {
      const versions = listVersions(options.install)
      const current = currentVersion(options.install)
      const previous = versions.filter((id) => id !== current).pop()
      if (!previous) throw new Error('There is no earlier version to go back to.')
      const env = appEnvironment(process.env, { home: options.home, defaultHome: defaultPaths().home, extra: options.appEnv })
      await stopLocalstaging({ install: options.install, env })
      switchCurrent(options.install, previous)
      const started = await startLocalstaging({ install: options.install, home: options.home, env, args: appArgs(options), expectVersion: readManifest(options.install, previous)?.version })
      result = { status: started.ok ? 'rolled-back' : 'failed', id: previous, report: `Localstaging is back on ${previous}${started.ok ? '' : ` but did not start (${started.reason})`}.` }
      break
    }
    case 'remove': {
      assertLocalstagingHome(options.home)
      const env = appEnvironment(process.env, { home: options.home, defaultHome: defaultPaths().home, extra: options.appEnv })
      await stopLocalstaging({ install: options.install, env })
      rmSync(options.install, { recursive: true, force: true })
      rmSync(join(options.applications, 'mousse-localstaging.desktop'), { force: true })
      if (options.withProfile) rmSync(options.home, { recursive: true, force: true })
      result = { status: 'removed', report: `Localstaging is removed${options.withProfile ? ', with its profile' : `; its profile stays in ${options.home}`}.` }
      break
    }
  }
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else process.stdout.write(`${result.report}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`localstaging: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}

export { parse, readCulprits, rememberCulprits }
