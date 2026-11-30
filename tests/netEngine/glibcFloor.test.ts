/**
 * A packaged Linux helper must load on Ubuntu 22.04 (glibc 2.35): the package job fails when `mousse-helper`,
 * `mousse-input` or `mousse-voice` names a newer glibc version in its `.gnu.version_r`, as the dynamic loader reads
 * it. The ELF files here are hand-authored with only that section; the PR checks the real helpers built on Ubuntu
 * 22.04 and the 24.04-built nightly helper of issue #2450.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
// @ts-expect-error a script module without types
import * as floor from '../../scripts/glibc-floor.mjs'
// @ts-expect-error a script module without types
import * as check from '../../scripts/check-packaged-net-helper.mjs'

const root = mkdtempSync(join(tmpdir(), 'glibc-floor-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const WEAK = 0x2

/**
 * A 64-bit little-endian ELF file whose `.gnu.version_r` lists, per library, the versions it needs (`[name, flags]`);
 * without libraries it has no such section.
 */
function elf(needs: Array<[string, Array<[string, number?]>]>): Buffer {
  const strings: string[] = ['']
  const at = (text: string) => {
    const offset = strings.join('\0').length + 1
    strings.push(text)
    return offset
  }
  const entries: Buffer[] = []
  needs.forEach(([file, versions], n) => {
    const entry = Buffer.alloc(16 + 16 * versions.length)
    entry.writeUInt16LE(1, 0)
    entry.writeUInt16LE(versions.length, 2)
    entry.writeUInt32LE(at(file), 4)
    entry.writeUInt32LE(16, 8)
    entry.writeUInt32LE(n < needs.length - 1 ? entry.length : 0, 12)
    versions.forEach(([name, flags = 0], a) => {
      const aux = 16 + 16 * a
      entry.writeUInt16LE(flags, aux + 4)
      entry.writeUInt32LE(at(name), aux + 8)
      entry.writeUInt32LE(a < versions.length - 1 ? 16 : 0, aux + 12)
    })
    entries.push(entry)
  })
  const dynstr = Buffer.from(`${strings.join('\0')}\0`, 'latin1')
  const verneed = Buffer.concat(entries)
  const sections: Array<{ type: number; offset: number; link?: number; info?: number }> = [{ type: 0, offset: 0 }]
  if (needs.length) {
    sections.push({ type: 3, offset: 64 })
    sections.push({ type: 0x6ffffffe, offset: 64 + dynstr.length, link: 1, info: needs.length })
  }
  const shoff = 64 + dynstr.length + verneed.length
  const header = Buffer.alloc(64)
  header.writeUInt32BE(0x7f454c46, 0)
  header[4] = 2
  header[5] = 1
  header[6] = 1
  header.writeBigUInt64LE(BigInt(shoff), 0x28)
  header.writeUInt16LE(64, 0x3a)
  header.writeUInt16LE(sections.length, 0x3c)
  const table = Buffer.alloc(64 * sections.length)
  sections.forEach((section, i) => {
    table.writeUInt32LE(section.type, i * 64 + 4)
    table.writeBigUInt64LE(BigInt(section.offset), i * 64 + 0x18)
    table.writeUInt32LE(section.link ?? 0, i * 64 + 0x28)
    table.writeUInt32LE(section.info ?? 0, i * 64 + 0x2c)
  })
  return Buffer.concat([header, dynstr, verneed, table])
}

const libc = (...versions: Array<[string, number?]>): [string, Array<[string, number?]>] => ['libc.so.6', versions]

describe('the glibc a Linux helper needs', () => {
  // Inputs: versions at, below and above the floor; a weak need (Rust's std probes pidfd_* that way); versions
  // whose text order is not their order; other libraries' versions; needs spread over two libraries; no needs.
  const rows: Array<[string, Buffer, string | undefined, boolean]> = [
    ['up to the floor', elf([libc(['GLIBC_2.2.5'], ['GLIBC_2.34'], ['GLIBC_2.35'])]), '2.35', true],
    ['a hard need above it (__isoc23_sscanf)', elf([libc(['GLIBC_2.34'], ['GLIBC_2.38'])]), '2.38', false],
    ['a weak need above it only', elf([libc(['GLIBC_2.34'], ['GLIBC_2.39', WEAK])]), '2.34', true],
    ['2.4 is older than 2.38', elf([libc(['GLIBC_2.38'], ['GLIBC_2.4'])]), '2.38', false],
    ['another library versions', elf([['libgcc_s.so.1', [['GCC_4.2.0'], ['GLIBC_PRIVATE']]], libc(['GLIBC_2.17'])]), '2.17', true],
    ['a need in a second library', elf([libc(['GLIBC_2.34']), ['libm.so.6', [['GLIBC_2.38']]]]), '2.38', false],
    ['no versioned needs', elf([]), undefined, true]
  ]
  it.each(rows.map((row, index) => [row[0], index] as const))('%s', (_name, index) => {
    const [, bytes, newest, loads] = rows[index]!
    expect(floor.newestGlibcNeeded(bytes)).toBe(newest)
    const file = join(root, `case-${index}`)
    writeFileSync(file, bytes)
    expect(floor.isElf(file)).toBe(true)
    expect(floor.glibcFloorProblem(file) === undefined).toBe(loads)
  })

  // libstdc++'s versions: Ubuntu 22.04 has GLIBCXX_3.4.30; a voice engine linked to GCC 14's libstdc++ needs 3.4.31+.
  it.each([
    ['libstdc++ up to the floor', [['GLIBCXX_3.4.29'], ['GLIBCXX_3.4.30']], true],
    ['libstdc++ above it', [['GLIBCXX_3.4.9'], ['GLIBCXX_3.4.31']], false]
  ] as Array<[string, Array<[string, number?]>, boolean]>)('%s', (name, versions, loads) => {
    const file = join(root, name.replace(/\W+/g, '-'))
    writeFileSync(file, elf([libc(['GLIBC_2.34']), ['libstdc++.so.6', versions]]))
    expect(floor.glibcFloorProblem(file) === undefined).toBe(loads)
  })

  it('refuses a file that is not ELF', () => {
    const file = join(root, 'script')
    writeFileSync(file, '#!/bin/sh\n')
    expect(floor.isElf(file)).toBe(false)
    expect(floor.glibcFloorProblem(file)).toMatch(/not an ELF file/)
  })
})

describe('the packaged network helper check', () => {
  /** An unpacked Linux app whose helper is `helper`. */
  function linuxApp(name: string, helper: Buffer) {
    const dir = join(root, name, 'linux-unpacked')
    mkdirSync(join(dir, 'resources', 'net-helper'), { recursive: true })
    writeFileSync(join(dir, 'resources', 'net-helper', 'mousse-helper'), helper)
    return dir
  }
  const runs = () => ({ status: 0, stdout: 'mousse-helper 0.1.0 build 1234567+release control none', stderr: '' })

  it('fails a helper that needs a glibc above the floor, before running it', () => {
    let ran = false
    const run = () => ((ran = true), runs())
    expect(() => check.checkHelper(linuxApp('new', elf([libc(['GLIBC_2.38'])])), '1234567+release', run)).toThrow(
      expect.objectContaining({ reason: 'glibc_too_new', message: expect.stringContaining('needs glibc 2.38') })
    )
    expect(ran).toBe(false)
  })

  it('passes one that needs no more than the floor', () => {
    expect(check.checkHelper(linuxApp('old', elf([libc(['GLIBC_2.35'])])), '1234567+release', runs).build).toBe(
      '1234567+release'
    )
  })
})
