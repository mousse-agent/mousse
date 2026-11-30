// The SHA-256 of a 64-bit Mach-O file with its code signature left out. Plain JavaScript so the
// build script (scripts/build-owned-process.mjs) and the loader (darwinProcess.ts) hash the same way.
//
// Packaging signs every native file in the app (electron-builder, after the build recorded its
// hash). Signing replaces the signature blob at the end of __LINKEDIT and rewrites three size
// fields: the blob's size in LC_CODE_SIGNATURE and __LINKEDIT's file and memory sizes. Everything
// else stays byte for byte, so this hash covers every other byte up to the signature and zeroes
// only those three fields. A changed instruction, segment, load command or signature offset still
// changes it.
import { createHash } from 'node:crypto'

const MH_MAGIC_64 = 0xfeedfacf
const LC_SEGMENT_64 = 0x19
const LC_CODE_SIGNATURE = 0x1d
const HEADER_SIZE = 32

/** @param {Uint8Array} bytes */
export function machoContentSha256(bytes) {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (file.length < HEADER_SIZE || file.readUInt32LE(0) !== MH_MAGIC_64)
    throw new Error('Not a 64-bit little-endian Mach-O file')
  const ncmds = file.readUInt32LE(16)
  const sizeofcmds = file.readUInt32LE(20)
  if (HEADER_SIZE + sizeofcmds > file.length) throw new Error('Mach-O load commands run past the file')
  let signature, linkedit
  const segments = []
  let offset = HEADER_SIZE
  for (let index = 0; index < ncmds; index += 1) {
    if (offset + 8 > HEADER_SIZE + sizeofcmds) throw new Error('Mach-O load command out of range')
    const cmd = file.readUInt32LE(offset)
    const cmdsize = file.readUInt32LE(offset + 4)
    if (cmdsize < 8 || offset + cmdsize > HEADER_SIZE + sizeofcmds) throw new Error('Mach-O load command out of range')
    if (cmd === LC_CODE_SIGNATURE) {
      if (signature || cmdsize < 16) throw new Error('Mach-O has an unexpected code signature command')
      signature = { at: offset, dataoff: file.readUInt32LE(offset + 8) }
    } else if (cmd === LC_SEGMENT_64) {
      if (cmdsize < 72) throw new Error('Mach-O segment command too small')
      const name = file.subarray(offset + 8, offset + 24).toString('latin1').replace(/\0+$/, '')
      const segment = { at: offset, name, fileoff: Number(file.readBigUInt64LE(offset + 40)), filesize: Number(file.readBigUInt64LE(offset + 48)) }
      if (name === '__LINKEDIT') {
        if (linkedit) throw new Error('Mach-O has two __LINKEDIT segments')
        linkedit = segment
      } else segments.push(segment)
    }
    offset += cmdsize
  }
  if (!signature) throw new Error('Mach-O has no code signature')
  if (!linkedit) throw new Error('Mach-O has no __LINKEDIT segment')
  const end = signature.dataoff
  // The signature must sit inside __LINKEDIT and after every other segment's bytes, so nothing
  // the loader maps is left out of the hash.
  if (end > file.length || end < linkedit.fileoff || end < HEADER_SIZE + sizeofcmds)
    throw new Error('Mach-O code signature offset out of range')
  for (const segment of segments)
    if (segment.fileoff + segment.filesize > end) throw new Error('Mach-O segment overlaps the code signature')
  const copy = Buffer.from(file.subarray(0, end))
  copy.writeUInt32LE(0, signature.at + 12) // LC_CODE_SIGNATURE datasize
  copy.writeBigUInt64LE(0n, linkedit.at + 32) // __LINKEDIT vmsize
  copy.writeBigUInt64LE(0n, linkedit.at + 48) // __LINKEDIT filesize
  return createHash('sha256').update(copy).digest('hex')
}
