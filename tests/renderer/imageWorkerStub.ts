import { crc32, deflateSync } from 'node:zlib'
import { vi } from 'vitest'
import { imageStructureOk } from '../../src/renderer/lib/imageIntegrity'

/**
 * The composer's image worker (`src/renderer/lib/imageFitWorker.ts`) for a jsdom test, which has no `Worker` and no
 * decoder. `verify` runs the worker's real structure check (`imageStructureOk`) and counts a whole file as decodable;
 * `decode` and `encode` fail, as they would with no decoder, so an image that would need resizing goes as a file.
 * Call it in `beforeEach`; `vi.unstubAllGlobals()` removes it.
 */
export function stubImageWorker(): void {
  vi.stubGlobal('Worker', class {
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: ((event: Event) => void) | null = null
    postMessage(message: { op: string; id?: number; blob?: Blob }): void {
      if (message.op === 'close') return
      void (async () => {
        const ok = message.op === 'verify' && message.blob
          ? imageStructureOk(new Uint8Array(await message.blob.arrayBuffer()), message.blob.type)
          : false
        this.onmessage?.({ data: { id: message.id, ok } } as MessageEvent)
      })()
    }
    terminate(): void {}
  })
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  out.set(Buffer.from(type, 'latin1'), 4)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

/** A whole grey PNG of `width` × `height`: every chunk and CRC in place, as a screenshot from the clipboard is. */
export function wholePng(width = 32, height = 32): Uint8Array {
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 0, 0, 0, 0], 8) // 8-bit greyscale, no interlace
  // Each row is a filter byte and one byte a pixel.
  const pixels = deflateSync(new Uint8Array(height * (width + 1)))
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', new Uint8Array())]
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  return bytes
}
