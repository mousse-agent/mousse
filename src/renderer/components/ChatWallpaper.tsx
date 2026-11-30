import type { CSSProperties } from 'react'
import { useWallpaperLayer, useWallpaperPreview, type WallpaperLayer } from '../lib/wallpaper'

/**
 * Where a layer is drawn: `chat` behind a thread's or a bot's chat, always; `page` behind Settings, Usage or Automations,
 * only when the wallpaper's placement is chat-and-pages; `preview` over Settings while the dim slider moves, whatever the
 * placement, on a solid base so the dim never shows through to the window behind.
 */
export type WallpaperSurface = 'chat' | 'page' | 'preview'

/**
 * The layer's one background: the theme's background colour laid over the image as the scrim (one paint; no fixed
 * attachment, no blur). The colour also fills what `contain` leaves uncovered. Under acrylic the layer is see-through
 * instead: no solid colour, drawn at the layer's opacity so the window's glass shows through; `solid` always paints it.
 */
export function wallpaperLayerStyle(layer: WallpaperLayer, solid = false): CSSProperties {
  const scrim = `color-mix(in srgb, ${layer.base} ${Math.round(layer.scrim * 1000) / 10}%, transparent)`
  const seeThrough = !solid && layer.opacity < 1
  return {
    ...(seeThrough ? { opacity: layer.opacity } : { backgroundColor: layer.base }),
    backgroundImage: `linear-gradient(${scrim}, ${scrim}), url("${layer.url}")`,
    backgroundSize: `auto, ${layer.fit}`,
    backgroundPosition: `center, ${layer.position}`,
    backgroundRepeat: 'no-repeat'
  }
}

/**
 * The active theme's wallpaper behind the chat: one still layer under everything in the pane, outside the scrolling
 * transcript. Hidden while the theme pauses for a decision (app CSS).
 */
export function ChatWallpaper({ on = 'chat' }: { on?: WallpaperSurface }) {
  const layer = useWallpaperLayer()
  const previewing = useWallpaperPreview()
  if (!layer) return null
  if (on === 'preview') {
    if (!previewing) return null
    return <div className="chat-wallpaper wallpaper-preview" aria-hidden="true" style={wallpaperLayerStyle(layer, true)} />
  }
  if (on === 'page' && layer.placement !== 'chat-and-pages') return null
  return <div data-mousse="wallpaper" className="chat-wallpaper" aria-hidden="true" style={wallpaperLayerStyle(layer)} />
}
