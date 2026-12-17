// Builds a combined commit for Mousse localstaging from a warm cache: the source comes from `git archive` (no
// checkout), dependencies are installed once per lockfile and linked in, the Rust helpers are built once per source
// and reused, and the typecheck runs beside the build. A typecheck failure is traced to the PRs that cause it.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { foldPullRequests, git } from './combine.mjs'

/** Helpers the app ships in resources/<name>. Only the network helper is required: without it there is no networking. */
export const HELPERS = [
  { name: 'net-helper', script: 'build-net-helper.mjs', required: true, cargoTarget: true },
  { name: 'spaces-client', script: 'build-spaces-client.mjs', cargoTarget: true },
  { name: 'input-helper', script: 'build-input-helper.mjs' },
  { name: 'voice-engine', script: 'build-voice-engine.mjs' },
  { name: 'sandbox-helpers', script: 'build-sandbox-helpers.mjs', platforms: ['linux'] }
]

/** Runs a command limited to `cores` CPUs (Linux), logging to `log`. Resolves with its exit code and duration. */
export function run(command, args, { cwd, env = process.env, cores, log } = {}) {
  const limited = cores && process.platform === 'linux' && spawnSync('taskset', ['--version'], { stdio: 'ignore' }).status === 0
  const [file, argv] = limited ? ['taskset', ['-c', `0-${cores - 1}`, 'nice', '-n', '10', command, ...args]] : [command, args]
  const started = Date.now()
  return new Promise((done) => {
    const out = log ? openSync(log, 'a') : 'ignore'
    const child = spawn(file, argv, { cwd, env, stdio: ['ignore', out, out] })
    child.on('error', () => done({ code: 127, ms: Date.now() - started }))
    child.on('exit', (code) => done({ code: code ?? 1, ms: Date.now() - started }))
  })
}

export function hashOf(...parts) {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(String(part)).update('\0')
  return hash.digest('hex').slice(0, 16)
}

/** The dependency cache key: the lockfile, Node and the platform. */
export function lockHash(src) {
  return hashOf(readFileSync(join(src, 'package-lock.json')), process.version, process.platform, process.arch)
}

export function archiveSource(mirror, commit, dir) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const archive = spawnSync('sh', ['-c', `git -C "$0" archive "$1" | tar -x -C "$2"`, mirror, commit, dir], { stdio: ['ignore', 'ignore', 'pipe'] })
  if (archive.status !== 0) throw new Error(`git archive failed: ${archive.stderr}`)
}

/** Links the cached dependencies into `src`, installing them first (`npm ci`) when this lockfile is new. */
export async function linkDependencies({ src, cache, cores, log, env }) {
  const hash = lockHash(src)
  const dir = join(cache, 'deps', hash)
  let installed = false
  let ms = 0
  if (!existsSync(join(dir, '.complete'))) {
    const result = await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: src, env, cores, log })
    if (result.code !== 0) throw new Error(`npm ci failed (see ${log})`)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    renameSync(join(src, 'node_modules'), join(dir, 'node_modules'))
    writeFileSync(join(dir, '.complete'), hash)
    installed = true
    ms = result.ms
  }
  rmSync(join(src, 'node_modules'), { recursive: true, force: true })
  symlinkSync(join(dir, 'node_modules'), join(src, 'node_modules'))
  return { hash, nodeModules: join(dir, 'node_modules'), installed, ms }
}

const TS_ERROR = /^(.+?)\(\d+,\d+\): error TS\d+/

/** `tsc --noEmit` on both projects. Returns the error count and the files with errors. */
export async function typecheck({ src, env, cores, log }) {
  const files = new Map()
  let errors = 0
  const started = Date.now()
  for (const project of ['tsconfig.node.json', 'tsconfig.web.json']) {
    const out = join(src, `.typecheck-${project}.log`)
    rmSync(out, { force: true })
    await run(join(src, 'node_modules', '.bin', 'tsc'), ['--noEmit', '-p', project], { cwd: src, env, cores, log: out })
    const text = existsSync(out) ? readFileSync(out, 'utf8') : ''
    if (log) writeFileSync(log, text, { flag: 'a' })
    for (const line of text.split('\n')) {
      const match = TS_ERROR.exec(line.trim())
      if (!match) continue
      errors++
      files.set(match[1], (files.get(match[1]) ?? 0) + 1)
    }
  }
  return { errors, files: [...files.keys()], ms: Date.now() - started }
}

/**
 * Which included PRs make the typecheck fail. Suspects are the PRs that change a file with errors. Each is checked
 * alone on master: failing alone means it is broken on today's master. When every suspect passes alone, the last
 * one folded breaks it together with the others. `check(commit)` typechecks a commit.
 */
export async function typecheckCulprits({ mirror, base, included, errorFiles, attributes, check }) {
  const suspects = included.filter((pr) => pr.files.some((file) => errorFiles.includes(file)))
  const culprits = []
  for (const pr of suspects) {
    const alone = foldPullRequests({ mirror, base, order: [pr], attributes })
    const result = await check(alone.commit)
    if (result.errors > 0) culprits.push({ ...pr, reason: 'typecheck', errors: result.errors, files: result.files })
  }
  if (!culprits.length && suspects.length > 1) {
    const last = suspects[suspects.length - 1]
    culprits.push({ ...last, reason: 'typecheck-together', with: suspects.slice(0, -1).map((pr) => pr.number), files: errorFiles })
  }
  return { suspects, culprits }
}

/** The cache key of a helper: its source tree and its build script, at `commit`. */
export function helperKey(mirror, commit, helper) {
  const tree = git(mirror, ['rev-parse', `${commit}:native/${helper.name}`])
  const script = git(mirror, ['rev-parse', `${commit}:scripts/${helper.script}`])
  return hashOf(tree, script, process.platform, process.arch)
}

function rustEnv(env, cache, helper) {
  const cargo = join(homedir(), '.cargo', 'bin')
  const out = { ...env, PATH: existsSync(cargo) ? `${cargo}${delimiter}${env.PATH ?? ''}` : env.PATH }
  // Only some build scripts read their output from CARGO_TARGET_DIR; the others expect target/ beside the source.
  if (helper.cargoTarget) out.CARGO_TARGET_DIR = join(cache, 'cargo', helper.name)
  else delete out.CARGO_TARGET_DIR
  return out
}

/** Keeps a local mirror of mousse-net, so the network helper's source is not cloned from GitHub on every build. */
function netMirror(cache, log) {
  const mirror = join(cache, 'mousse-net.git')
  if (!existsSync(join(mirror, 'HEAD'))) {
    const cloned = spawnSync('git', ['clone', '--mirror', '--quiet', 'https://github.com/mousse-agent/mousse-net.git', mirror], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' })
    if (cloned.status !== 0) { if (log) writeFileSync(log, cloned.stderr, { flag: 'a' }); return undefined }
  } else {
    spawnSync('git', ['-C', mirror, 'fetch', '--quiet', '--prune'], { stdio: 'ignore' })
  }
  return mirror
}

/**
 * Builds (or takes from the cache) every helper for `commit`. Returns the folders to copy into resources/<name>,
 * and the helpers that are missing. A missing required helper throws.
 */
export async function buildHelpers({ mirror, commit, src, cache, cores, env, log }) {
  const dirs = {}
  const missing = []
  const built = []
  for (const helper of HELPERS) {
    if (helper.platforms && !helper.platforms.includes(process.platform)) continue
    let key
    try { key = helperKey(mirror, commit, helper) } catch { missing.push(helper.name); continue }
    const cached = join(cache, 'helpers', helper.name, key)
    if (!existsSync(join(cached, '.complete'))) {
      const helperEnv = rustEnv(env, cache, helper)
      if (helper.name === 'net-helper') {
        const local = netMirror(cache, log)
        if (local) helperEnv.MOUSSE_NET_REPO = local
      }
      const result = await run(process.execPath, [join('scripts', helper.script), '--require'], { cwd: src, env: helperEnv, cores, log })
      const output = join(src, 'native', helper.name, 'target', 'package')
      if (result.code !== 0 || !existsSync(output)) {
        if (helper.required) throw new Error(`The ${helper.name} build failed (see ${log}).`)
        missing.push(helper.name)
        continue
      }
      rmSync(cached, { recursive: true, force: true })
      mkdirSync(cached, { recursive: true })
      cpSync(output, cached, { recursive: true })
      writeFileSync(join(cached, '.complete'), key)
      built.push(`${helper.name} (${Math.round(result.ms / 1000)} s)`)
    }
    dirs[helper.name] = cached
  }
  return { dirs, missing, built }
}
