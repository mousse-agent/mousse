import type { FileHandle } from 'node:fs/promises'
import { constants, createInflateRaw } from 'node:zlib'

/** The last record of a ZIP file, which says where its list of parts is: only a comment of up to 64 KB comes after it. */
const END = Buffer.from('PK\x05\x06', 'latin1')
const END_BYTES = 22 + 0xffff
/** The most read of the list of parts. */
const LIST_BYTES = 1024 * 1024
const LISTED = 0x02014b50
const DEFLATED = 8

/**
 * How the parts `names` of an open ZIP file of `size` bytes start: the first `most` bytes of each, as text. Only the list
 * of parts and those bytes are read and unpacked, whatever the file says of its sizes, and the unpacking is not on the
 * main thread.
 */
export async function zipParts(file: FileHandle, size: number, names: readonly string[], most: number): Promise<Partial<Record<string, string>>> {
  const read = async (from: number, length: number): Promise<Buffer> => {
    const bytes = Buffer.alloc(length)
    return bytes.subarray(0, (await file.read(bytes, 0, length, from)).bytesRead)
  }
  const tail = await read(Math.max(0, size - END_BYTES), Math.min(size, END_BYTES))
  const end = tail.lastIndexOf(END)
  if (end < 0) return {}
  const list = await read(tail.readUInt32LE(end + 16), Math.min(tail.readUInt32LE(end + 12), LIST_BYTES))
  const parts: Partial<Record<string, string>> = {}
  for (let at = 0; at + 46 <= list.length && list.readUInt32LE(at) === LISTED; ) {
    const nameEnd = at + 46 + list.readUInt16LE(at + 28)
    const name = list.toString('utf8', at + 46, nameEnd)
    if (names.includes(name) && parts[name] === undefined) {
      const from = list.readUInt32LE(at + 42)
      // The part's own header repeats its name, with extras of another length than the list's.
      const header = await read(from, 30)
      const packed = await read(from + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), Math.min(list.readUInt32LE(at + 20), most))
      parts[name] = (list.readUInt16LE(at + 10) === DEFLATED ? await unpacked(packed, most) : packed).toString('utf8')
    }
    at = nameEnd + list.readUInt16LE(at + 30) + list.readUInt16LE(at + 32)
  }
  return parts
}

/** The first `most` bytes `packed` unpacks to; it may itself be cut off. */
async function unpacked(packed: Buffer, most: number): Promise<Buffer> {
  const stream = createInflateRaw({ finishFlush: constants.Z_SYNC_FLUSH })
  stream.end(packed)
  const pieces: Buffer[] = []
  let length = 0
  for await (const piece of stream as AsyncIterable<Buffer>) {
    pieces.push(piece)
    length += piece.length
    if (length >= most) break
  }
  return Buffer.concat(pieces).subarray(0, most)
}
