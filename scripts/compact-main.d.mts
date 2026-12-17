import type { Plugin } from 'vite'
import type { RawSourceMap } from 'source-map-js'

export const COMPACT_MAIN_LINE_LIMIT: number
export function compactMainChunk(
  code: string,
  options?: { fileName?: string; format?: string; sourcemap?: boolean }
): Promise<{ code: string; map: RawSourceMap | null }>
export function compactMainPlugin(): Plugin
