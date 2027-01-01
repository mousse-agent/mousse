import type { Plugin } from 'vite'

export const COMPACT_MAIN_LINE_LIMIT: number
export function compactMainChunk(
  code: string,
  options?: { fileName?: string; format?: string; sourcemap?: boolean }
): Promise<{ code: string; map: { version: number; mappings: string } | null }>
export function compactMainPlugin(): Plugin
