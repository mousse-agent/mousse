import { createHash } from 'node:crypto'
import { once } from 'node:events'
import type { FileHandle } from 'node:fs/promises'
import { Transform, Writable, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

/**
 * `byte-shuffle-gzip`: the repository gzips the file after splitting each 1 MiB block into its four
 * byte planes (byte 0 of every four-byte word, then byte 1, 2 and 3; a tail of under four bytes is
 * left as it is). Float and 4-bit weights compress far better that way. Restoring interleaves the
 * planes again; the transform is lossless for any bytes.
 */
export const SHUFFLE_BLOCK_BYTES = 1 << 20

/** Interleaves the four byte planes of one block (`SHUFFLE_BLOCK_BYTES`, or fewer for the last). */
export function unshuffleBlock(block: Uint8Array): Uint8Array {
  const length = block.length
  const plane = Math.floor(length / 4)
  const out = new Uint8Array(length)
  for (let index = 0; index < plane; index += 1) {
    out[4 * index] = block[index]
    out[4 * index + 1] = block[plane + index]
    out[4 * index + 2] = block[2 * plane + index]
    out[4 * index + 3] = block[3 * plane + index]
  }
  out.set(block.subarray(4 * plane), 4 * plane)
  return out
}

/** Restores gunzipped `byte-shuffle-gzip` data block by block, whatever size its chunks arrive in. */
export class UnshuffleStream extends Transform {
  private pending: Buffer[] = []
  private pendingBytes = 0

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.pending.push(chunk)
    this.pendingBytes += chunk.length
    if (this.pendingBytes >= SHUFFLE_BLOCK_BYTES) {
      let buffered = Buffer.concat(this.pending, this.pendingBytes)
      while (buffered.length >= SHUFFLE_BLOCK_BYTES) {
        this.push(unshuffleBlock(buffered.subarray(0, SHUFFLE_BLOCK_BYTES)))
        buffered = buffered.subarray(SHUFFLE_BLOCK_BYTES)
      }
      this.pending = buffered.length > 0 ? [buffered] : []
      this.pendingBytes = buffered.length
    }
    done()
  }

  override _flush(done: TransformCallback): void {
    if (this.pendingBytes > 0) this.push(unshuffleBlock(Buffer.concat(this.pending, this.pendingBytes)))
    this.pending = []
    this.pendingBytes = 0
    done()
  }
}

export interface RestoredFile {
  bytes: number
  sha256: string
}

export interface PackedFileRestorer {
  /** Takes the next downloaded (packed) bytes; resolves once they can be accepted. */
  write: (chunk: Uint8Array) => Promise<void>
  /** Ends the packed input and resolves with the size and hash of what was written. */
  end: () => Promise<RestoredFile>
  /** Stops after a failed or cancelled download. */
  abort: () => void
}

/**
 * Writes the restored form of a packed download (`gzip`, or `byte-shuffle-gzip` by default) to
 * `output` as the packed bytes arrive. More than `maxBytes` of restored data fails the download, so
 * a damaged or hostile file cannot fill the disk.
 */
export function restorePackedFile(
  output: FileHandle,
  maxBytes: number,
  encoding: 'gzip' | 'byte-shuffle-gzip' = 'byte-shuffle-gzip'
): PackedFileRestorer {
  const gunzip = createGunzip()
  const hash = createHash('sha256')
  let bytes = 0
  const sink = new Writable({
    write(chunk: Uint8Array, _encoding, done) {
      bytes += chunk.byteLength
      if (bytes > maxBytes) {
        done(new Error('the restored file is larger than expected'))
        return
      }
      hash.update(chunk)
      output.writeFile(chunk).then(() => done(), done)
    }
  })
  const finished = encoding === 'gzip' ? pipeline(gunzip, sink) : pipeline(gunzip, new UnshuffleStream(), sink)
  // Reported by `write` or `end`; never left unhandled when the download stops first.
  finished.catch(() => undefined)

  return {
    write: async (chunk) => {
      if (gunzip.write(chunk)) return
      await Promise.race([once(gunzip, 'drain'), finished])
    },
    end: async () => {
      gunzip.end()
      await finished
      return { bytes, sha256: hash.digest('hex') }
    },
    abort: () => gunzip.destroy()
  }
}
