/**
 * Reads the Opus frames out of a WebM recording while it is still arriving: the bytes a phone's MediaRecorder
 * writes (live WebM: a Segment and Clusters of unknown size, SimpleBlocks without lacing). Pure, so it runs in
 * tests. Anything else (another codec, laced blocks, a damaged file) throws, and the recording is transcribed
 * whole once it is complete instead.
 */

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  Audio: 0xe1,
  Channels: 0x9f,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1
} as const

/** Elements whose children are read in line; every other element is read whole or skipped. */
const CONTAINERS: ReadonlySet<number> = new Set([ID.Segment, ID.Info, ID.Tracks, ID.TrackEntry, ID.Audio, ID.Cluster, ID.BlockGroup])
/** Leaf elements the reader needs the bytes of. */
const READ: ReadonlySet<number> = new Set([
  ID.TimecodeScale,
  ID.TrackNumber,
  ID.CodecID,
  ID.CodecPrivate,
  ID.Channels,
  ID.Timecode,
  ID.SimpleBlock,
  ID.Block
])
/** No element the reader keeps is anywhere near this; a larger one means the bytes are not WebM. */
const MAX_READ_BYTES = 1 << 20

export interface OpusTrack {
  /** The OpusHead from CodecPrivate, which a decoder takes as its description. */
  head: Uint8Array | null
  channels: number
}

export interface OpusFrame {
  /** Presentation time in microseconds from the start of the recording. */
  timestamp: number
  data: Uint8Array
}

export class WebmOpusReader {
  private buffer = new Uint8Array(0)
  /** Bytes still to skip of an element the reader does not need, which may span several pushes. */
  private skipping = 0
  private started = false
  private timecodeScale = 1_000_000
  private clusterTime = 0
  private entry: { number?: number; codec?: string; head?: Uint8Array; channels?: number } | null = null
  private opusTrack: number | null = null
  /** The Opus track once the Tracks element has been read. */
  track: OpusTrack | null = null

  /** Adds the next bytes of the recording; returns the Opus frames they complete, in order. */
  push(bytes: Uint8Array): OpusFrame[] {
    const frames: OpusFrame[] = []
    if (this.skipping >= bytes.length) {
      this.skipping -= bytes.length
      return frames
    }
    let data = bytes.subarray(this.skipping)
    this.skipping = 0
    if (this.buffer.length) {
      const joined = new Uint8Array(this.buffer.length + data.length)
      joined.set(this.buffer)
      joined.set(data, this.buffer.length)
      data = joined
    }
    let at = 0
    for (;;) {
      const id = readId(data, at)
      if (!id) break
      const size = readSize(data, at + id.length)
      if (!size) break
      const body = at + id.length + size.length
      if (!this.started) {
        if (id.value !== ID.EBML) throw new Error('The recording is not WebM')
        this.started = true
      }
      if (CONTAINERS.has(id.value)) {
        this.open(id.value)
        at = body
        continue
      }
      if (size.value === null) throw new Error('The recording has an element of unknown size the reader cannot skip')
      if (READ.has(id.value)) {
        if (size.value > MAX_READ_BYTES) throw new Error('The recording is not WebM')
        if (body + size.value > data.length) break
        const frame = this.read(id.value, data.subarray(body, body + size.value))
        if (frame) frames.push(frame)
        at = body + size.value
        continue
      }
      // An element the reader does not need (the EBML header's fields, SeekHead, Cues, Tags, Void...).
      if (body + size.value > data.length) {
        this.skipping = body + size.value - data.length
        at = data.length
        break
      }
      at = body + size.value
    }
    this.buffer = data.slice(at)
    return frames
  }

  /**
   * The recording is complete. Throws when it stopped inside an element: a damaged size byte makes the reader wait
   * for bytes, or skip bytes, that never come, and the audio after it would be lost without a word.
   */
  end(): void {
    if (this.buffer.length || this.skipping) throw new Error('The recording ends inside an element')
  }

  private open(id: number): void {
    if (id === ID.TrackEntry) {
      this.closeEntry()
      this.entry = {}
    } else if (id === ID.Cluster) {
      this.closeEntry()
      if (this.opusTrack === null) throw new Error('The recording has no Opus track')
    }
  }

  /** A TrackEntry ends where the next element at its level or above begins; the Opus one becomes the track. */
  private closeEntry(): void {
    const entry = this.entry
    this.entry = null
    if (!entry || this.opusTrack !== null) return
    if (entry.codec === 'A_OPUS' && entry.number !== undefined) {
      this.opusTrack = entry.number
      this.track = { head: entry.head ?? null, channels: entry.channels ?? 1 }
    }
  }

  private read(id: number, body: Uint8Array): OpusFrame | null {
    switch (id) {
      case ID.TimecodeScale:
        this.timecodeScale = readUint(body) || 1_000_000
        return null
      case ID.TrackNumber:
        if (this.entry) this.entry.number = readUint(body)
        return null
      case ID.CodecID:
        if (this.entry) this.entry.codec = new TextDecoder().decode(body).replace(/\0+$/, '')
        return null
      case ID.CodecPrivate:
        if (this.entry) this.entry.head = body.slice()
        return null
      case ID.Channels:
        if (this.entry) this.entry.channels = readUint(body)
        return null
      case ID.Timecode:
        this.clusterTime = readUint(body)
        return null
      case ID.SimpleBlock:
      case ID.Block:
        return this.block(body)
    }
    return null
  }

  private block(body: Uint8Array): OpusFrame | null {
    const track = readSize(body, 0)
    if (!track || track.value === null || body.length < track.length + 3) throw new Error('The recording has a damaged block')
    if (track.value !== this.opusTrack) return null
    // A signed 16-bit offset from the cluster's time.
    const relative = (((body[track.length] << 8) | body[track.length + 1]) << 16) >> 16
    const flags = body[track.length + 2]
    if (flags & 0x06) throw new Error('The recording uses laced blocks')
    const time = ((this.clusterTime + relative) * this.timecodeScale) / 1000
    return { timestamp: Math.round(time), data: body.slice(track.length + 3) }
  }
}

/** An element ID: 1 to 4 bytes, the marker bit kept. */
function readId(data: Uint8Array, at: number): { value: number; length: number } | null {
  if (at >= data.length) return null
  const first = data[at]
  const length = first & 0x80 ? 1 : first & 0x40 ? 2 : first & 0x20 ? 3 : first & 0x10 ? 4 : 0
  if (!length) throw new Error('The recording is not WebM')
  if (at + length > data.length) return null
  let value = 0
  for (let index = 0; index < length; index += 1) value = value * 256 + data[at + index]
  return { value, length }
}

/** A size (or a block's track number): 1 to 8 bytes, the marker bit dropped; all ones is unknown (null). */
function readSize(data: Uint8Array, at: number): { value: number | null; length: number } | null {
  if (at >= data.length) return null
  const first = data[at]
  let length = 1
  while (length <= 8 && !(first & (0x100 >> length))) length += 1
  if (length > 8) throw new Error('The recording is not WebM')
  if (at + length > data.length) return null
  let value = first & (0xff >> length)
  let allOnes = value === 0xff >> length
  for (let index = 1; index < length; index += 1) {
    value = value * 256 + data[at + index]
    if (data[at + index] !== 0xff) allOnes = false
  }
  return { value: allOnes ? null : value, length }
}

function readUint(body: Uint8Array): number {
  let value = 0
  for (const byte of body) value = value * 256 + byte
  return value
}
