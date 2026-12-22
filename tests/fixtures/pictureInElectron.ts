/**
 * Reads a picture's colour and draws it smaller with the service's own code, inside Electron running as Node, and
 * prints what came out. With `no-koffi` as its argument, koffi can't be loaded.
 */
import Module from 'node:module'
import { fitImageForDelivery, pictureColour, thumbnail } from '../../src/mms/pictures/pictureCodec'

if (process.argv[2] === 'no-koffi') {
  const modules = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown }
  const load = modules._load
  modules._load = function (request, ...rest) {
    if (request === 'koffi') throw new Error('koffi is missing')
    return load.call(this, request, ...rest)
  }
}

/** A 2 by 2 PNG, every pixel #ce23f6. */
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGM4p/ztnPI3BggFADSyB50V8yvDAAAAAElFTkSuQmCC', 'base64')

void (async () => {
  const colour = await pictureColour(picture)
  const drawn = await thumbnail(picture, 1)
  const fitted = await fitImageForDelivery(picture, 'image/png', { maxEdgePx: 1 })
  console.log(JSON.stringify({
    insideElectron: Boolean(process.versions.electron),
    colour: colour ?? null,
    thumbnail: drawn ? [drawn.width, drawn.height] : null,
    fitted: fitted ? [fitted.width, fitted.height] : null
  }))
})()
