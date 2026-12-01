// Builds the programs bots' command sandbox uses on Linux and WSL 2 (src/mms/bots/sandbox/linuxHelpers.ts) and puts them
// in `native/sandbox-helpers/target/package`, which electron-builder copies to `resources/sandbox-helpers` of the Linux
// app and CLI (package.json "build.linux.extraResources", electron-builder.cli.yml):
//
//   bwrap/bwrap                         bubblewrap, from its release source (LGPL-2.0-or-later)
//   socat/socat                         socat, from its release source (GPL-2.0), for Claude Code's own sandbox
//   relay/mousse-sandbox-relay          Mousse's relay (native/sandbox-helpers, MIT), for Mousse's runner's public web
//   sources/                            what the licenses ask to ship with them: the exact source archives bwrap and socat
//                                       were built from, this script (how they were built), and libcap's copyright
//                                       and license (it is linked into bwrap)
//
//   node scripts/build-sandbox-helpers.mjs            build them on Linux; elsewhere, or without the tools, say so and stop
//   node scripts/build-sandbox-helpers.mjs --require  the same, but fail on Linux when they cannot be built (packaging)
//
// For this computer's architecture only (x64 or arm64; the packaging jobs run one of each). The sources are downloaded
// once to `target/downloads` and checked against the SHA-256 pinned below; a mismatch always fails. bubblewrap links
// libcap in (the archive, through a pkg-config file of its own), so each program needs only glibc, which the packaging
// job checks against the oldest supported one (scripts/glibc-floor.mjs). Needs: a C compiler, make, meson, ninja,
// pkg-config, libcap's static archive (Debian and Ubuntu: `libcap-dev`), and cargo.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The pinned sources. bubblewrap's hash is the one its release notes publish; socat publishes none, so it is the hash
 * of the archive checked when it was pinned.
 */
export const SANDBOX_HELPER_SOURCES = {
  bubblewrap: {
    version: '0.13.1',
    url: 'https://github.com/containers/bubblewrap/releases/download/v0.13.1/bubblewrap-0.13.1.tar.xz',
    sha256: '0e85c8702248b8dd64144f594147553650cdd0e4c951690345faace79c217c4d'
  },
  socat: {
    version: '1.8.1.3',
    // Its site's HTTPS certificate is self-signed for another name; the pinned hash is what makes the download safe.
    url: 'http://www.dest-unreach.org/socat/download/socat-1.8.1.3.tar.gz',
    sha256: '06602ffd591e98c75b3dc1d66f0f19136cc666b0b2d95caad987d6ab2cb28097'
  }
}

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const crate = join(project, 'native', 'sandbox-helpers')
const target = join(crate, 'target')
const downloads = join(target, 'downloads')
const work = join(target, 'build')
const packageDir = join(target, 'package')
const required = process.argv.includes('--require')

function stop(message) {
  rmSync(packageDir, { recursive: true, force: true })
  if (required) {
    console.error(`sandbox helpers: ${message}`)
    process.exit(1)
  }
  console.log(`sandbox helpers: ${message}; bots' sandbox will use the system's bubblewrap and socat.`)
  process.exit(0)
}

/** Fails the build, also without --require: a source that is not the pinned one is never passed over quietly. */
function fail(message) {
  rmSync(packageDir, { recursive: true, force: true })
  console.error(`sandbox helpers: ${message}`)
  process.exit(1)
}

function run(program, args, options = {}) {
  const result = spawnSync(program, args, { stdio: 'inherit', ...options })
  if (result.status !== 0) stop(`${program} ${args.join(' ')} failed${result.error ? ` (${result.error.message})` : ''}`)
}

function has(program, args = ['--version']) {
  return spawnSync(program, args, { stdio: 'ignore' }).status === 0
}

if (process.platform !== 'linux') {
  console.log('sandbox helpers: only built on Linux.')
  process.exit(0)
}

const missing = [['cc', ['--version']], ['make', ['--version']], ['meson', ['--version']], ['ninja', ['--version']], ['pkg-config', ['--version']], ['cargo', ['--version']], ['tar', ['--version']]]
  .filter(([program, args]) => !has(program, args))
  .map(([program]) => program)
if (missing.length) stop(`${missing.join(', ')} not found`)
const libcap = spawnSync('cc', ['-print-file-name=libcap.a'], { encoding: 'utf8' }).stdout.trim()
if (!libcap.startsWith('/') || !existsSync(libcap)) stop("libcap's static archive (libcap.a) was not found; install libcap-dev")
// libcap's copyright and license as the distribution ships them (Debian and Ubuntu), to go beside bwrap.
const libcapCopyright = ['/usr/share/doc/libcap-dev/copyright', '/usr/share/doc/libcap2/copyright'].find((path) => existsSync(path))
if (!libcapCopyright) stop("libcap's copyright file was not found (/usr/share/doc/libcap-dev/copyright)")

/** Downloads a pinned source once and checks it; the archive's path. */
async function source(name) {
  const { url, sha256 } = SANDBOX_HELPER_SOURCES[name]
  const file = join(downloads, url.slice(url.lastIndexOf('/') + 1))
  mkdirSync(downloads, { recursive: true })
  if (!existsSync(file)) {
    let response
    try {
      response = await fetch(url, { redirect: 'follow' })
    } catch (error) {
      stop(`${url} could not be downloaded (${error.message})`)
    }
    if (!response.ok) stop(`${url} could not be downloaded (HTTP ${response.status})`)
    writeFileSync(`${file}.part`, Buffer.from(await response.arrayBuffer()))
    const got = createHash('sha256').update(readFileSync(`${file}.part`)).digest('hex')
    if (got !== sha256) {
      rmSync(`${file}.part`, { force: true })
      fail(`${url} is not the pinned source (SHA-256 ${got}, pinned ${sha256})`)
    }
    copyFileSync(`${file}.part`, file)
    rmSync(`${file}.part`, { force: true })
  }
  const got = createHash('sha256').update(readFileSync(file)).digest('hex')
  if (got !== sha256) fail(`${file} is not the pinned source (SHA-256 ${got}, pinned ${sha256})`)
  return file
}

rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })
const archives = {}
for (const name of Object.keys(SANDBOX_HELPER_SOURCES)) {
  archives[name] = await source(name)
  run('tar', ['-xf', archives[name], '-C', work])
}

// bubblewrap, with libcap's archive linked in.
const bubblewrapSource = join(work, `bubblewrap-${SANDBOX_HELPER_SOURCES.bubblewrap.version}`)
const pkgconfig = join(work, 'pkgconfig')
mkdirSync(pkgconfig, { recursive: true })
writeFileSync(join(pkgconfig, 'libcap.pc'), 'Name: libcap\nDescription: libcap, linked in\nVersion: 2.0\nLibs: -l:libcap.a\nCflags:\n')
const bubblewrapBuild = join(work, 'bubblewrap-build')
run('meson', ['setup', bubblewrapBuild, bubblewrapSource, '--buildtype=release', '-Dman=disabled', '-Dtests=false', '-Dselinux=disabled', '-Dbash_completion=disabled', '-Dzsh_completion=disabled'], {
  env: { ...process.env, PKG_CONFIG_PATH: pkgconfig }
})
run('ninja', ['-C', bubblewrapBuild, 'bwrap'])

// socat, with nothing but the C library: no TLS, readline or TCP wrappers.
const socatSource = join(work, `socat-${SANDBOX_HELPER_SOURCES.socat.version}`)
run('./configure', ['--disable-openssl', '--disable-readline', '--disable-libwrap'], { cwd: socatSource })
run('make', [`-j${Math.max(1, Math.min(8, availableParallelism()))}`, 'socat'], { cwd: socatSource })

// Mousse's relay.
run('cargo', ['build', '--release', '--locked'], { cwd: crate })

rmSync(packageDir, { recursive: true, force: true })
const programs = [
  [join(bubblewrapBuild, 'bwrap'), join(packageDir, 'bwrap', 'bwrap')],
  [join(socatSource, 'socat'), join(packageDir, 'socat', 'socat')],
  [join(target, 'release', 'mousse-sandbox-relay'), join(packageDir, 'relay', 'mousse-sandbox-relay')]
]
for (const [from, to] of programs) {
  if (!existsSync(from)) stop(`the build left no ${from}`)
  mkdirSync(dirname(to), { recursive: true })
  copyFileSync(from, to)
  chmodSync(to, 0o755)
  if (has('strip', ['--version'])) run('strip', [to])
  // A helper this size is far too large for what it does: something unexpected was linked in.
  if (statSync(to).size > 4 * 1024 * 1024) stop(`${to} is ${statSync(to).size} bytes`)
}
mkdirSync(join(packageDir, 'sources'), { recursive: true })
for (const file of Object.values(archives)) {
  const copy = join(packageDir, 'sources', file.slice(file.lastIndexOf('/') + 1))
  copyFileSync(file, copy)
  chmodSync(copy, 0o644)
}
for (const [from, name] of [[fileURLToPath(import.meta.url), 'build-sandbox-helpers.mjs'], [libcapCopyright, 'libcap-copyright']]) {
  copyFileSync(from, join(packageDir, 'sources', name))
  chmodSync(join(packageDir, 'sources', name), 0o644)
}

// Each runs here and is the version pinned; the relay refuses a call without a command, as a command that never started.
const said = (program, args) => {
  const result = spawnSync(program, args, { encoding: 'utf8' })
  return { status: result.status, text: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}
const bwrap = said(join(packageDir, 'bwrap', 'bwrap'), ['--version'])
if (bwrap.status !== 0 || !bwrap.text.includes(`bubblewrap ${SANDBOX_HELPER_SOURCES.bubblewrap.version}`)) fail(`the built bwrap says ${JSON.stringify(bwrap.text.trim())}`)
const socat = said(join(packageDir, 'socat', 'socat'), ['-V'])
if (socat.status !== 0 || !socat.text.includes(`socat version ${SANDBOX_HELPER_SOURCES.socat.version}`)) fail(`the built socat says ${JSON.stringify(socat.text.trim().split('\n').slice(0, 3).join(' '))}`)
const relay = said(join(packageDir, 'relay', 'mousse-sandbox-relay'), [])
if (relay.status !== 125 || !relay.text.startsWith('mousse-sandbox-relay: ')) fail(`the built relay says ${JSON.stringify(relay.text.trim())} (exit ${relay.status})`)
rmSync(work, { recursive: true, force: true })
console.log(`sandbox helpers: ${packageDir} (bubblewrap ${SANDBOX_HELPER_SOURCES.bubblewrap.version}, socat ${SANDBOX_HELPER_SOURCES.socat.version}, relay)`)
