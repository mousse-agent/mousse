/** Plenty for speech, and a fifth of what a WAV takes. */
const BITS_PER_SECOND = 48_000

type Part = Uint8Array | string | number[]

function join(parts: readonly Part[]): Uint8Array<ArrayBuffer> {
  const bytes = parts.map((part) => (typeof part === 'string' ? new TextEncoder().encode(part) : Uint8Array.from(part)))
  const joined = new Uint8Array(bytes.reduce((size, part) => size + part.length, 0))
  let offset = 0
  for (const part of bytes) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}

/** One WebM element: its id, its size in four bytes and its content. */
function element(id: number[], ...parts: Part[]): Uint8Array {
  const content = join(parts)
  const { length } = content
  return join([id, [0x10 | (length >> 24), (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff], content])
}

/**
 * `samples` (mono, at most 32 s) as the kind of file a browser records, WebM/Opus, which every online model takes. The
 * stop waits for this and for the upload: the encoder is set to do 10 s in about 15 ms.
 */
export async function encodeOpus(samples: Float32Array, sampleRate: number): Promise<Blob> {
  const frames: Uint8Array[] = []
  let head: Uint8Array = new Uint8Array()
  let failure: unknown
  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      const description = metadata?.decoderConfig?.description
      if (description) head = ArrayBuffer.isView(description) ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength) : new Uint8Array(description)
      const data = new Uint8Array(chunk.byteLength)
      chunk.copyTo(data)
      const at = Math.round(chunk.timestamp / 1000)
      frames.push(element([0xa3], [0x81, at >> 8, at & 0xff, 0x80], data))
    },
    error: (error) => { failure = error }
  })
  encoder.configure({ codec: 'opus', sampleRate, numberOfChannels: 1, bitrate: BITS_PER_SECOND, opus: { complexity: 5 } })
  const audio = new AudioData({ format: 'f32', sampleRate, numberOfFrames: samples.length, numberOfChannels: 1, timestamp: 0, data: samples as Float32Array<ArrayBuffer> })
  encoder.encode(audio)
  audio.close()
  await encoder.flush().catch((error: unknown) => { throw failure ?? error })
  encoder.close()
  const rate = new DataView(new ArrayBuffer(4))
  rate.setFloat32(0, 48_000)
  return new Blob([
    join([
      element([0x1a, 0x45, 0xdf, 0xa3], element([0x42, 0x82], 'webm'), element([0x42, 0x87], [4]), element([0x42, 0x85], [2])),
      element(
        [0x18, 0x53, 0x80, 0x67],
        // Times are in milliseconds.
        element([0x15, 0x49, 0xa9, 0x66], element([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40]), element([0x4d, 0x80], 'Mousse'), element([0x57, 0x41], 'Mousse')),
        element(
          [0x16, 0x54, 0xae, 0x6b],
          element([0xae], element([0xd7], [1]), element([0x73, 0xc5], [1]), element([0x83], [2]), element([0x86], 'A_OPUS'), element([0x63, 0xa2], head),
            element([0xe1], element([0xb5], new Uint8Array(rate.buffer)), element([0x9f], [1])))
        ),
        element([0x1f, 0x43, 0xb6, 0x75], element([0xe7], [0]), ...frames)
      )
    ])
  ], { type: 'audio/webm;codecs=opus' })
}
