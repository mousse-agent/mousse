#!/usr/bin/env node
// The oldest glibc and libstdc++ the Linux native helpers (mousse-helper, mousse-input, mousse-voice, and the sandbox
// helpers bwrap, socat and mousse-sandbox-relay) must load on,
// and the check that a built helper does. Ubuntu 22.04 LTS has glibc 2.35 and GCC 12's libstdc++ (GLIBCXX_3.4.30),
// so the Linux packages build on ubuntu-22.04 runners.
//
//   node scripts/glibc-floor.mjs <file>...   exits 1 when a file needs more than the floor, or is not an ELF file
//
// A file needs a version when its `.gnu.version_r` section names it: the dynamic loader refuses to start it, with
// "version `GLIBC_x.y' not found" (or `GLIBCXX_`), where the library lacks that version. A need marked weak
// (VER_FLG_WEAK) does not stop the loader and is not counted.
import { closeSync, openSync, readFileSync, readSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The newest glibc version a packaged Linux helper may need. */
export const GLIBC_FLOOR = '2.35'
/** The newest libstdc++ version a packaged Linux helper may need, when it links libstdc++ at all. */
export const GLIBCXX_FLOOR = '3.4.30'

const VER_FLG_WEAK = 0x2
const SHT_GNU_VERNEED = 0x6ffffffe

/** Orders two versions such as `2.35` and `2.4`; negative when `a` is older. */
export function compareVersions(a, b) {
  const x = a.split('.').map(Number),
    y = b.split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d) return d
  }
  return 0
}

/**
 * The versions of `prefix` (`GLIBC`: `2.34`, ...; `GLIBCXX`: `3.4.30`, ...) an ELF file needs, as its
 * `.gnu.version_r` section lists them, without weak ones. Throws when `bytes` is not an ELF file. An ELF file without
 * the section (static, or no versioned symbols) needs none.
 */
export function glibcVersionsNeeded(bytes, prefix = 'GLIBC') {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.length < 64 || buf.readUInt32BE(0) !== 0x7f454c46) throw new Error('not an ELF file')
  const is64 = buf[4] === 2
  const little = buf[5] === 1
  const u16 = (at) => (little ? buf.readUInt16LE(at) : buf.readUInt16BE(at))
  const u32 = (at) => (little ? buf.readUInt32LE(at) : buf.readUInt32BE(at))
  const word = (at) => (is64 ? Number(little ? buf.readBigUInt64LE(at) : buf.readBigUInt64BE(at)) : u32(at))
  const shoff = word(is64 ? 0x28 : 0x20)
  const shentsize = u16(is64 ? 0x3a : 0x2e)
  const shnum = u16(is64 ? 0x3c : 0x30)
  const section = (index) => {
    const at = shoff + index * shentsize
    return {
      type: u32(at + 4),
      offset: word(at + (is64 ? 0x18 : 0x10)),
      link: u32(at + (is64 ? 0x28 : 0x18)),
      info: u32(at + (is64 ? 0x2c : 0x1c))
    }
  }
  const cString = (at) => {
    const end = buf.indexOf(0, at)
    return buf.toString('latin1', at, end < 0 ? buf.length : end)
  }
  const versions = new Set()
  for (let i = 0; i < shnum; i++) {
    const need = section(i)
    if (need.type !== SHT_GNU_VERNEED) continue
    const strings = section(need.link).offset
    // Verneed entries (vn_cnt at 2, vn_aux at 8, vn_next at 12), `info` of them; each with vn_cnt Vernaux entries
    // (vna_flags at 4, vna_name at 8, vna_next at 12).
    let entry = need.offset
    for (let n = 0; n < need.info; n++) {
      let aux = entry + u32(entry + 8)
      for (let a = 0; a < u16(entry + 2); a++) {
        const name = cString(strings + u32(aux + 8))
        const version = name.startsWith(`${prefix}_`) ? name.slice(prefix.length + 1) : ''
        if (/^\d+(?:\.\d+)+$/.test(version) && !(u16(aux + 4) & VER_FLG_WEAK)) versions.add(version)
        const next = u32(aux + 12)
        if (!next) break
        aux += next
      }
      const next = u32(entry + 12)
      if (!next) break
      entry += next
    }
  }
  return [...versions].sort(compareVersions)
}

/** The newest version of `prefix` (glibc by default) an ELF file needs, or undefined when it needs none. */
export function newestGlibcNeeded(bytes, prefix = 'GLIBC') {
  return glibcVersionsNeeded(bytes, prefix).at(-1)
}

/** Whether a file is an ELF executable (Linux), not a Windows or macOS one. */
export function isElf(file) {
  const head = Buffer.alloc(4)
  const fd = openSync(file, 'r')
  try {
    return readSync(fd, head, 0, 4, 0) === 4 && head.readUInt32BE(0) === 0x7f454c46
  } finally {
    closeSync(fd)
  }
}

/** Answers `undefined` when the file loads on the floor's glibc and libstdc++, else why not. */
export function glibcFloorProblem(file) {
  try {
    const bytes = readFileSync(file)
    const glibc = newestGlibcNeeded(bytes)
    if (glibc && compareVersions(glibc, GLIBC_FLOOR) > 0) return `${file} needs glibc ${glibc}, above the floor ${GLIBC_FLOOR}`
    const cxx = newestGlibcNeeded(bytes, 'GLIBCXX')
    if (cxx && compareVersions(cxx, GLIBCXX_FLOOR) > 0)
      return `${file} needs libstdc++ GLIBCXX_${cxx}, above the floor ${GLIBCXX_FLOOR}`
  } catch (error) {
    return `${file}: ${error.message}`
  }
  return undefined
}

function main(files) {
  if (files.length === 0) {
    console.error('usage: node scripts/glibc-floor.mjs <file>...')
    process.exitCode = 1
    return
  }
  for (const file of files) {
    const problem = glibcFloorProblem(file)
    if (problem) {
      console.log(`glibc floor: FAIL ${problem}`)
      process.exitCode = 1
    } else {
      const bytes = readFileSync(file)
      const cxx = newestGlibcNeeded(bytes, 'GLIBCXX')
      console.log(`glibc floor: ok ${file} (needs glibc ${newestGlibcNeeded(bytes) ?? 'none'}${cxx ? `, GLIBCXX_${cxx}` : ''})`)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2))
