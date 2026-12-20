/**
 * `scripts/build-spaces-client.mjs` reuses its checkout of mousse-spaces only when it holds nothing beyond the pinned
 * commit: an ignored file such as `.cargo/config.toml` would change the build, so the build stops instead. The script
 * runs from a copy in a scratch project so the real checkout is never involved.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const SCRIPTS = resolve(__dirname, '..', '..', '..', 'scripts')
const root = mkdtempSync(join(tmpdir(), 'build-spaces-client-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]): string => {
  const out = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' })
  if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`)
  return out.stdout.trim()
}

function build(name: string, extra: (source: string) => void) {
  const folder = join(root, name)
  const native = join(folder, 'native', 'spaces-client')
  const source = join(native, 'source', 'mousse-spaces')
  mkdirSync(join(folder, 'scripts'), { recursive: true })
  mkdirSync(source, { recursive: true })
  for (const file of ['build-spaces-client.mjs', 'net-helper-build.mjs'])
    copyFileSync(join(SCRIPTS, file), join(folder, 'scripts', file))
  git(source, 'init', '-q')
  writeFileSync(join(source, '.gitignore'), '/.cargo/\n')
  git(source, 'add', '.')
  git(source, 'commit', '-q', '-m', 'pinned')
  writeFileSync(join(native, 'SPACES_COMMIT'), git(source, 'rev-parse', 'HEAD') + '\n')
  writeFileSync(join(native, 'NET_COMMIT'), 'a'.repeat(40) + '\n')
  extra(source)
  return spawnSync(process.execPath, [join(folder, 'scripts', 'build-spaces-client.mjs'), '--require'], {
    encoding: 'utf8',
    // The sibling fetch fails here on purpose: it comes after the mousse-spaces check.
    env: { ...process.env, MOUSSE_NET_REPO: join(root, 'no-such-repo') }
  })
}

describe('build-spaces-client source checkout', () => {
  it('stops on an ignored file in the cached checkout', () => {
    const run = build('ignored', (source) => {
      mkdirSync(join(source, '.cargo'))
      writeFileSync(join(source, '.cargo', 'config.toml'), '[build]\nrustflags = ["--cfg", "x"]\n')
    })
    expect(run.status).toBe(1)
    expect(run.stderr).toMatch(/changed, untracked or ignored file\(s\) \(\.cargo\/config\.toml\)/)
  })

  it('goes on past a clean cached checkout', () => {
    const run = build('clean', () => {})
    expect(run.status).toBe(1)
    expect(run.stderr).toMatch(/could not fetch/)
  })
})
