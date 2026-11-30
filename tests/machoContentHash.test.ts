import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { machoContentSha256 } from '../src/mms/terminals/machoContentHash.mjs'

// Hand-authored 64-bit Mach-O laid out like a linked addon: header and load commands, code,
// __LINKEDIT data, then the code signature blob at the end of the file. `resign` changes it the
// way codesign does (new blob, new blob size, new __LINKEDIT sizes). The darwin tests in
// darwinOwnedProcess.test.ts re-sign the real addon with the real codesign.
const TEXT_END = 0x200, SIGNATURE_AT = 0x240
const HEADER = 32, SEGMENT = 72, SIGNATURE_CMD = 16
const TEXT_CMD = HEADER, LINKEDIT_CMD = HEADER + SEGMENT, SIGNATURE_CMD_AT = HEADER + 2 * SEGMENT

function segment(file: Buffer, at: number, name: string, fileoff: number, filesize: number, vmsize = filesize) {
  file.writeUInt32LE(0x19, at); file.writeUInt32LE(SEGMENT, at + 4); file.write(name, at + 8, 'latin1')
  file.writeBigUInt64LE(BigInt(vmsize), at + 32); file.writeBigUInt64LE(BigInt(fileoff), at + 40); file.writeBigUInt64LE(BigInt(filesize), at + 48)
}
function addon(blob = Buffer.alloc(0x90, 0xaa)): Buffer {
  const file = Buffer.alloc(SIGNATURE_AT + blob.length)
  file.writeUInt32LE(0xfeedfacf, 0); file.writeUInt32LE(0x0100000c, 4); file.writeUInt32LE(6, 12)
  file.writeUInt32LE(3, 16); file.writeUInt32LE(2 * SEGMENT + SIGNATURE_CMD, 20)
  segment(file, TEXT_CMD, '__TEXT', 0, TEXT_END)
  segment(file, LINKEDIT_CMD, '__LINKEDIT', TEXT_END, file.length - TEXT_END, 0x4000)
  file.writeUInt32LE(0x1d, SIGNATURE_CMD_AT); file.writeUInt32LE(SIGNATURE_CMD, SIGNATURE_CMD_AT + 4)
  file.writeUInt32LE(SIGNATURE_AT, SIGNATURE_CMD_AT + 8); file.writeUInt32LE(blob.length, SIGNATURE_CMD_AT + 12)
  for (let at = 0x100; at < TEXT_END; at += 1) file[at] = at & 0xff // code
  for (let at = TEXT_END; at < SIGNATURE_AT; at += 1) file[at] = 0x55 // symbols
  blob.copy(file, SIGNATURE_AT)
  return file
}
function resign(file: Buffer, blob: Buffer): Buffer {
  const signed = Buffer.concat([file.subarray(0, SIGNATURE_AT), blob])
  signed.writeUInt32LE(blob.length, SIGNATURE_CMD_AT + 12)
  signed.writeBigUInt64LE(BigInt(signed.length - TEXT_END), LINKEDIT_CMD + 48)
  signed.writeBigUInt64LE(0x8000n, LINKEDIT_CMD + 32)
  return signed
}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const edit = (change: (file: Buffer) => void) => { const file = addon(); change(file); return file }

describe('Mach-O content hash', () => {
  const built = addon(), expected = machoContentSha256(built)

  it('stays the same when the file is signed again with a different signature', () => {
    for (const blob of [Buffer.alloc(0x90, 0x11), Buffer.alloc(0x1f30, 0x22), Buffer.alloc(0x10, 0x33)]) {
      const signed = resign(built, blob)
      expect(sha(signed)).not.toBe(sha(built))
      expect(machoContentSha256(signed)).toBe(expected)
    }
  })

  it.each([
    ['a code byte', (file: Buffer) => { file[0x180] ^= 1 }],
    ['a __LINKEDIT byte before the signature', (file: Buffer) => { file[SIGNATURE_AT - 1] ^= 1 }],
    ['a load command', (file: Buffer) => { file.writeUInt32LE(7, 12) }],
    ['the signature offset', (file: Buffer) => { file.writeUInt32LE(SIGNATURE_AT - 0x10, SIGNATURE_CMD_AT + 8) }]
  ])('changes when %s changes', (_name, change) => {
    expect(machoContentSha256(edit(change))).not.toBe(expected)
  })

  it.each([
    ['not a Mach-O file', Buffer.from('#!/bin/sh\nexit 0\n')],
    ['no code signature', edit((file) => { file.writeUInt32LE(2, 16) })],
    ['a signature offset past the end', edit((file) => { file.writeUInt32LE(0x10000, SIGNATURE_CMD_AT + 8) })],
    ['a segment that reaches into the signature', edit((file) => { file.writeBigUInt64LE(BigInt(SIGNATURE_AT + 8), TEXT_CMD + 48) })],
    ['load commands past the end', edit((file) => { file.writeUInt32LE(0x10000, 20) })]
  ])('refuses %s', (_name, file) => {
    expect(() => machoContentSha256(file)).toThrow()
  })
})
