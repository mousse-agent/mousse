/**
 * Which Codex executable an app-server starts by (`codexProgram`): on macOS, a Codex installed by its standalone
 * installer starts by its release's executable, so the path Codex starts its sandboxed helpers by is inside the package
 * a bot's profile reads. Every other launch keeps what the entry gave, with the package as before.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { codexProgram } from '../../src/mms/harness/vendors/codex/childPolicy'

const MACH_O = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01])

let root: string
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mousse-codex-program-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function file(path: string, content: Buffer | string = MACH_O): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  chmodSync(path, 0o755)
  return path
}
function link(target: string, path: string, type: 'file' | 'dir' = 'file'): string {
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path, type)
  return path
}
const direct = (path: string) => ({ path, command: path, args: [] as string[] })

/** The standalone installer's layout under `codexHome`: the release, `current` and the link on the PATH. */
function standalone(codexHome: string, executable: (path: string) => void = (path) => file(path), type: 'file' | 'dir' = 'file') {
  const release = join(codexHome, 'packages', 'standalone', 'releases', '0.172.0-aarch64-apple-darwin')
  const real = join(release, 'bin', 'codex')
  mkdirSync(dirname(real), { recursive: true })
  executable(real)
  link(release, join(codexHome, 'packages', 'standalone', 'current'), 'dir')
  const entry = link(join(codexHome, 'packages', 'standalone', 'current', 'bin', 'codex'), join(root, '.local', 'bin', 'codex'), type)
  return { release, real, entry }
}

describe('codexProgram', () => {
  it('macOS: the standalone installer\'s link to a link starts the release\'s executable, whose package the profile reads', () => {
    const { release, real, entry } = standalone(join(root, '.codex'))
    expect(codexProgram(direct(entry), 'darwin')).toEqual({ launch: direct(real), codexPackage: release })
  })

  it('macOS: the same under another CODEX_HOME', () => {
    const { release, real, entry } = standalone(join(root, 'elsewhere', 'codex-home'))
    expect(codexProgram(direct(entry), 'darwin')).toEqual({ launch: direct(real), codexPackage: release })
  })

  it.each(['linux', 'win32'] as const)('%s: the standalone install starts by the link, with the same package', (platform) => {
    const { release, entry } = standalone(join(root, '.codex'))
    expect(codexProgram(direct(entry), platform)).toEqual({ launch: direct(entry), codexPackage: release })
  })

  it('macOS: the release\'s executable named directly starts as it is', () => {
    const { release, real } = standalone(join(root, '.codex'))
    expect(codexProgram(direct(real), 'darwin')).toEqual({ launch: direct(real), codexPackage: release })
  })

  it('macOS: mise\'s shim keeps its link: it leads to mise\'s multi-call executable, which reads the name it was started by', () => {
    const mise = file(join(root, '.local', 'share', 'mise', 'bin', 'mise'))
    const shim = link(mise, join(root, '.local', 'share', 'mise', 'shims', 'codex'))
    expect(codexProgram(direct(shim), 'darwin')).toEqual({ launch: direct(shim), codexPackage: join(root, '.local', 'share', 'mise') })
  })

  it('macOS: npm\'s link to codex.js keeps its link', () => {
    const script = file(join(root, 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '#!/usr/bin/env node\n')
    const entry = link(script, join(root, 'bin', 'codex'))
    expect(codexProgram(direct(entry), 'darwin')).toEqual({ launch: direct(entry), codexPackage: join(root, 'lib', 'node_modules', '@openai', 'codex') })
  })

  it('macOS: an entry script node runs starts as the entry gave it', () => {
    const script = file(join(root, 'pkg', 'bin', 'codex.js'), '#!/usr/bin/env node\n')
    const target = { path: script, command: join(root, 'node'), args: [script] }
    expect(codexProgram(target, 'darwin')).toEqual({ launch: target, codexPackage: join(root, 'pkg') })
  })

  it('macOS: a link to a folder at the release\'s place keeps its link', () => {
    const { release, entry } = standalone(join(root, '.codex'), (path) => mkdirSync(path), 'dir')
    expect(codexProgram(direct(entry), 'darwin')).toEqual({ launch: direct(entry), codexPackage: release })
  })

  it.skipIf(process.platform === 'win32')('macOS: a link to a FIFO at the release\'s place keeps its link, and nothing opens it (an open would wait for a writer)', () => {
    const { release, entry } = standalone(join(root, '.codex'), (path) => execFileSync('mkfifo', [path]))
    expect(codexProgram(direct(entry), 'darwin')).toEqual({ launch: direct(entry), codexPackage: release })
  })

  it('macOS: a link that leads nowhere starts as it is, with no package to read', () => {
    const entry = link(join(root, 'gone', 'bin', 'codex'), join(root, 'bin', 'codex'))
    expect(codexProgram(direct(entry), 'darwin')).toEqual({ launch: direct(entry), codexPackage: undefined })
  })
})
