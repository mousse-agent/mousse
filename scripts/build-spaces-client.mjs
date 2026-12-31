// Builds the chat Group client, `mousse-spaces-client` of mousse-spaces at the commit pinned in
// `native/spaces-client/SPACES_COMMIT`, with its mousse-net sibling at `native/spaces-client/NET_COMMIT`, and puts it
// in `native/spaces-client/target/package`, which electron-builder copies to `resources/spaces-client`
// (package.json "build.extraResources"). `src/mms/groups/pipe.ts` looks for it there; without it, Groups are not
// offered.
//
//   node scripts/build-spaces-client.mjs            build it; without Rust or git, or when the build fails, say so and do nothing
//   node scripts/build-spaces-client.mjs --require  the same, but fail when it cannot be built here (packaging)
//     --arch <x64|arm64>                            for that architecture of this OS (default: this computer's)
//     --target <triple>                             for that Rust target triple (one of the six in net-helper-build.mjs)
//
// The sources are checkouts of exactly those commits in `native/spaces-client/source/mousse-spaces` and
// `.../source/mousse-net` (Cargo finds the sibling by path), fetched from MOUSSE_SPACES_REPO and MOUSSE_NET_REPO (a
// URL or a local repository; GitHub by default). A checkout with changes, untracked or ignored files is left alone and the
// build stops. It is built with `--locked --target <triple>`; CARGO_TARGET_DIR is honoured. On Windows it builds with
// MSVC and links the C runtime in, as the network helper does.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildOrReuse, HELPER_TARGETS, targetName, windowsToolchain } from './net-helper-build.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const folder = join(project, 'native', 'spaces-client')
const packageDir = join(folder, 'target', 'package')
const targetDir = process.env.CARGO_TARGET_DIR || join(folder, 'target', 'cargo')
const args = process.argv.slice(2)
const required = args.includes('--require')
const option = (flag) => {
  const at = args.indexOf(flag)
  return at < 0 ? undefined : args[at + 1]
}

function skip(message) {
  rmSync(packageDir, { recursive: true, force: true })
  console.log(`spaces client: ${message}; Groups will not be offered.`)
  process.exit(0)
}

function fail(message) {
  console.error(`spaces client: ${message}`)
  process.exit(1)
}

function stop(message) {
  if (required) fail(message)
  skip(message)
}

let triple
try {
  triple = option('--target') ?? HELPER_TARGETS[targetName(process.platform, option('--arch') ?? process.arch)]
} catch (error) {
  stop(error.message)
}
if (!Object.values(HELPER_TARGETS).includes(triple))
  stop(`${triple} is not one of the desktop targets (${Object.values(HELPER_TARGETS).join(', ')})`)
const name = triple.includes('-windows-') ? 'mousse-spaces-client.exe' : 'mousse-spaces-client'

/** A pinned commit: a full SHA-1 or SHA-256 object id (mousse-spaces uses SHA-256). */
function pin(file) {
  const commit = readFileSync(join(folder, file), 'utf8').trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) stop(`${file} is not a full commit id: ${commit}`)
  return commit
}
const sources = [
  {
    dir: join(folder, 'source', 'mousse-spaces'),
    commit: pin('SPACES_COMMIT'),
    repo: process.env.MOUSSE_SPACES_REPO || 'https://github.com/mousse-agent/mousse-spaces.git'
  },
  {
    dir: join(folder, 'source', 'mousse-net'),
    commit: pin('NET_COMMIT'),
    repo: process.env.MOUSSE_NET_REPO || 'https://github.com/mousse-agent/mousse-net.git'
  }
]

// A package never carries a client from an earlier build.
rmSync(packageDir, { recursive: true, force: true })

const run = (command, args, options = {}) =>
  spawnSync(command, args, { encoding: 'utf8', windowsHide: true, ...options })

if (run('git', ['--version']).status !== 0) stop('git was not found')

// Each pinned commit, checked out alone: fetched by id, or with every branch when the repository does not serve ids.
for (const { dir, commit, repo } of sources) {
  const git = (...args) => run('git', ['-C', dir, ...args])
  const fresh = !existsSync(join(dir, '.git'))
  if (fresh) {
    mkdirSync(dir, { recursive: true })
    const format = commit.length === 64 ? 'sha256' : 'sha1'
    if (run('git', ['init', '-q', `--object-format=${format}`, dir]).status !== 0) stop(`could not create ${dir}`)
  } else {
    // Ignored files count too: a stray `.cargo/config.toml` or `.env` would change what Cargo builds.
    const status = git('status', '--porcelain', '--untracked-files=all', '--ignored')
    if (status.status !== 0) stop(`${dir} is not a readable git checkout`)
    const changed = status.stdout.split(/\r?\n/).filter(Boolean)
    if (changed.length > 0)
      stop(
        `${dir} has ${changed.length} changed, untracked or ignored file(s) (${changed.slice(0, 3).map((line) => line.slice(3)).join(', ')}); ` +
          'move them, or delete the checkout, before it checks out the pinned commit'
      )
  }
  if (git('cat-file', '-e', `${commit}^{commit}`).status !== 0) {
    const byId = git('fetch', '-q', ...(fresh ? ['--depth', '1'] : []), repo, commit)
    if (byId.status !== 0 && git('fetch', '-q', repo, '+refs/heads/*:refs/spaces-client-build/*').status !== 0)
      stop(`could not fetch ${repo}`)
    if (git('cat-file', '-e', `${commit}^{commit}`).status !== 0) stop(`${repo} has no commit ${commit}`)
  }
  if (git('checkout', '-q', '--detach', commit).status !== 0) stop(`could not check out ${commit} in ${dir}`)
  if (git('rev-parse', 'HEAD').stdout.trim() !== commit) stop(`${dir} is not at ${commit}`)
}

if (run('cargo', ['--version']).status !== 0) stop('Rust was not found (install it from https://rustup.rs)')
const rustHost = (env) => /^host: (.+)$/m.exec(run('rustc', ['-vV'], { env }).stdout ?? '')?.[1]?.trim() ?? ''
const rustEnv = { ...process.env }
let host = rustHost(rustEnv)
if (process.platform === 'win32') {
  const choice = windowsToolchain({
    arch: process.arch,
    host,
    chosen: process.env.RUSTUP_TOOLCHAIN,
    hostOf: (toolchain) => rustHost({ ...process.env, RUSTUP_TOOLCHAIN: toolchain })
  })
  if (choice.fail) fail(choice.fail)
  if (choice.toolchain) {
    rustEnv.RUSTUP_TOOLCHAIN = choice.toolchain
    host = rustHost(rustEnv)
  }
}
if (triple !== host) {
  const installed = run('rustup', ['target', 'list', '--installed'], { env: rustEnv })
  if (installed.status === 0 && !installed.stdout.split(/\r?\n/).includes(triple))
    stop(`the Rust target ${triple} is not installed (rustup target add ${triple})`)
}

const env = { ...rustEnv, CARGO_TARGET_DIR: targetDir }
if (triple.endsWith('-windows-msvc')) {
  const variable = `CARGO_TARGET_${triple.toUpperCase().replace(/-/g, '_')}_RUSTFLAGS`
  env[variable] = [process.env[variable], '-C target-feature=+crt-static'].filter(Boolean).join(' ')
}
const { output, reused } = buildOrReuse({
  mode: process.env.MOUSSE_NIGHTLY_SPACES_CLIENT,
  dir: join(folder, 'target', 'nightly-cache', sources.map((source) => source.commit.slice(0, 12)).join('-'), triple),
  name,
  build: () => {
    const built = run('cargo', ['build', '--release', '--locked', '--target', triple, '-p', 'mousse-spaces-client'], {
      cwd: sources[0].dir,
      stdio: 'inherit',
      env
    })
    if (built.status !== 0) stop('the build failed')
    const file = join(targetDir, triple, 'release', name)
    if (!existsSync(file)) stop(`the build left no ${file}`)
    return file
  }
})
if (reused) console.log(`spaces client: restored ${triple}`)

mkdirSync(packageDir, { recursive: true })
copyFileSync(output, join(packageDir, name))
writeFileSync(join(packageDir, 'SPACES_COMMIT'), `${sources[0].commit}\n`)
writeFileSync(join(packageDir, 'TARGET'), `${triple}\n`)
const size = Math.round(statSync(output).size / 1024 / 1024)
console.log(`spaces client: ${packageDir} (${triple}, ${sources[0].commit.slice(0, 12)}, ${size} MiB)`)
