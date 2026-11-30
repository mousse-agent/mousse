/**
 * Which Codex executable an app-server starts by (`codexProgram`): its native executable by its resolved path on Linux
 * and macOS, so the path Codex starts its sandboxed helpers by is inside the package a bot's profile reads. Every other
 * launch keeps what the entry gave.
 */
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

function file(path: string, content: Buffer | string): string {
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

describe('codexProgram', () => {
  it.each(['darwin', 'linux'] as const)('%s: the standalone installer\'s link to a link starts the release\'s executable, whose package the profile reads', (platform) => {
    const release = join(root, '.codex', 'packages', 'standalone', 'releases', '0.172.0')
    const real = file(join(release, 'bin', 'codex'), MACH_O)
    link(release, join(root, '.codex', 'packages', 'standalone', 'current'), 'dir')
    const entry = link(join(root, '.codex', 'packages', 'standalone', 'current', 'bin', 'codex'), join(root, '.local', 'bin', 'codex'))
    expect(codexProgram(direct(entry), platform)).toEqual({ launch: direct(real), codexPackage: release })
  })

  it('an executable that is no link starts as it is', () => {
    const real = file(join(root, 'pkg', 'bin', 'codex'), MACH_O)
    expect(codexProgram(direct(real), 'darwin')).toEqual({ launch: direct(real), codexPackage: join(root, 'pkg') })
  })

  it('a link to a script (npm\'s codex.js) keeps the link: its interpreter starts Codex by its own path', () => {
    const script = file(join(root, 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '#!/usr/bin/env node\n')
    const entry = link(script, join(root, 'bin', 'codex'))
    expect(codexProgram(direct(entry), 'darwin')).toEqual({ launch: direct(entry), codexPackage: join(root, 'lib', 'node_modules', '@openai', 'codex') })
  })

  it('an entry script node runs starts as the entry gave it', () => {
    const script = file(join(root, 'pkg', 'bin', 'codex.js'), '#!/usr/bin/env node\n')
    const target = { path: script, command: join(root, 'node'), args: [script] }
    expect(codexProgram(target, 'darwin')).toEqual({ launch: target, codexPackage: join(root, 'pkg') })
  })

  it('Windows starts the path it was given', () => {
    const release = join(root, 'releases', '0.172.0')
    file(join(release, 'bin', 'codex'), MACH_O)
    const entry = link(join(release, 'bin', 'codex'), join(root, 'bin', 'codex'))
    expect(codexProgram(direct(entry), 'win32')).toEqual({ launch: direct(entry), codexPackage: release })
  })

  it('a link that leads nowhere starts as it is, with no package to read', () => {
    const entry = link(join(root, 'gone', 'bin', 'codex'), join(root, 'bin', 'codex'))
    expect(codexProgram(direct(entry), 'darwin')).toEqual({ launch: direct(entry), codexPackage: undefined })
  })
})
