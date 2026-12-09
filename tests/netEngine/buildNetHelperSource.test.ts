/**
 * `scripts/build-net-helper.mjs` checks out the pinned engine commit in `native/net-helper/source`. A checkout
 * someone works in (signed check results, edits) must survive: the build stops instead of moving it. Real git
 * repositories; the script runs from a copy in a scratch project so the real checkout is never involved. Proceeding
 * cases stop later at the cargo build of a source without a Cargo.toml, which is past the checkout.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const SCRIPT = resolve(__dirname, '..', '..', 'scripts', 'build-net-helper.mjs')
const root = mkdtempSync(join(tmpdir(), 'build-net-helper-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]): string => {
  const out = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' })
  if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`)
  return out.stdout.trim()
}

/** A scratch project whose source checkout is at a later commit than the pinned one. */
function project(name: string): { source: string; pinned: string; later: string } {
  const folder = join(root, name)
  const source = join(folder, 'native', 'net-helper', 'source')
  mkdirSync(join(folder, 'scripts'), { recursive: true })
  mkdirSync(source, { recursive: true })
  copyFileSync(SCRIPT, join(folder, 'scripts', 'build-net-helper.mjs'))
  copyFileSync(join(SCRIPT, '..', 'net-helper-build.mjs'), join(folder, 'scripts', 'net-helper-build.mjs'))
  git(source, 'init', '-q')
  writeFileSync(join(source, '.gitignore'), '/target\n')
  writeFileSync(join(source, 'kept.txt'), 'pinned\n')
  git(source, 'add', '.')
  git(source, 'commit', '-q', '-m', 'pinned')
  const pinned = git(source, 'rev-parse', 'HEAD')
  writeFileSync(join(source, 'kept.txt'), 'later\n')
  git(source, 'commit', '-q', '-am', 'later')
  const later = git(source, 'rev-parse', 'HEAD')
  git(source, 'remote', 'add', 'origin', 'https://example.invalid/own-remote.git')
  writeFileSync(join(folder, 'native', 'net-helper', 'ENGINE_COMMIT'), `${pinned}\n`)
  return { source, pinned, later }
}

function build(source: string): string {
  const out = spawnSync(process.execPath, [join(source, '..', '..', '..', 'scripts', 'build-net-helper.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, MOUSSE_NET_REPO: join(root, 'no-such-repo'), CARGO_TARGET_DIR: join(root, 'cargo') }
  })
  return `${out.stdout}${out.stderr}`
}

// Inputs: what the source checkout holds when a build starts.
const rows: Array<{
  state: string
  prepare: (source: string) => string
  stops: boolean
}> = [
  { state: 'an untracked file (a signed check result)', prepare: (s) => file(s, 'checks/results/r.json'), stops: true },
  {
    state: 'an edited tracked file',
    prepare: (s) => {
      writeFileSync(join(s, 'kept.txt'), 'edited\n')
      return join(s, 'kept.txt')
    },
    stops: true
  },
  {
    state: 'a staged new file',
    prepare: (s) => {
      const path = file(s, 'staged.txt')
      git(s, 'add', 'staged.txt')
      return path
    },
    stops: true
  },
  { state: 'only an ignored file (build output)', prepare: (s) => file(s, 'target/out.bin'), stops: false },
  { state: 'nothing extra', prepare: (s) => join(s, 'kept.txt'), stops: false }
]

function file(source: string, relative: string, contents = "someone's work\n"): string {
  const path = join(source, relative)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, contents)
  return path
}

describe('the net helper build and its source checkout', () => {
  it.each(rows.map((row, index) => [row.state, index] as const))('with %s', (_state, index) => {
    const row = rows[index]
    const { source, pinned, later } = project(`case-${index}`)
    const path = row.prepare(source)
    const before = readFileSync(path, 'utf8')

    const output = build(source)

    expect(existsSync(path)).toBe(true)
    expect(git(source, 'remote', 'get-url', 'origin')).toBe('https://example.invalid/own-remote.git')
    if (row.stops) {
      expect(output).toMatch(/changed or untracked file/)
      expect(git(source, 'rev-parse', 'HEAD')).toBe(later)
      expect(readFileSync(path, 'utf8')).toBe(before)
    } else {
      expect(output).not.toMatch(/changed or untracked file/)
      expect(git(source, 'rev-parse', 'HEAD')).toBe(pinned)
    }
  })
})

it.runIf(process.platform !== 'win32' && spawnSync('cargo', ['--version']).status === 0)(
  'restores a verified nightly helper on a clean runner and rebuilds a damaged cache entry',
  () => {
    const { source } = project('cache')
    const folder = resolve(source, '../../..')
    file(source, 'Cargo.toml', '[package]\nname = "mousse-helper"\nversion = "0.1.0"\nedition = "2021"\n')
    file(source, 'Cargo.lock', 'version = 3\n[[package]]\nname = "mousse-helper"\nversion = "0.1.0"\n')
    file(source, 'build.rs', `fn main() {
      let pin = std::process::Command::new("git").args(["rev-parse", "HEAD"]).output().unwrap();
      println!("cargo:rustc-env=PIN={}", String::from_utf8(pin.stdout).unwrap().trim());
    }`)
    file(source, 'src/main.rs', 'fn main() { println!("mousse-helper 0.1.0 build {}+release control none", env!("PIN")); }')
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'buildable helper')
    const pin = git(source, 'rev-parse', 'HEAD')
    const native = join(folder, 'native', 'net-helper')
    writeFileSync(join(native, 'ENGINE_COMMIT'), pin)
    const pkg = join(native, 'target', 'package')
    const compile = (mode: string, targetDir: string) => {
      const result = spawnSync(process.execPath, [join(folder, 'scripts', 'build-net-helper.mjs'), '--require'], {
        encoding: 'utf8',
        env: { ...process.env, MOUSSE_NIGHTLY_HELPER_CACHE: mode, CARGO_TARGET_DIR: targetDir, CARGO_NET_OFFLINE: 'true' }
      })
      expect(result.status, result.stdout + result.stderr).toBe(0)
      return readFileSync(join(pkg, 'mousse-helper'))
    }

    const original = compile('save', join(folder, 'cold'))
    const warm = join(folder, 'warm')
    expect(compile('restore', warm).equals(original)).toBe(true)
    expect(existsSync(warm)).toBe(false)
    const triple = readFileSync(join(pkg, 'TARGET'), 'utf8').trim()
    writeFileSync(join(native, 'target', 'nightly-cache', pin, triple, 'mousse-helper'), 'damaged')
    compile('restore', warm)
    expect(existsSync(join(warm, triple, 'release', 'mousse-helper'))).toBe(true)
  }
)
