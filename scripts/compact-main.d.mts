import type { Plugin, transformWithEsbuild } from 'vite'

export const COMPACT_MAIN_LINE_LIMIT: number
export function compactMainChunk(
  code: string,
  options?: { fileName?: string; format?: string; sourcemap?: boolean }
): Promise<{ code: string; map: Awaited<ReturnType<typeof transformWithEsbuild>>['map'] | null }>
export function compactMainPlugin(): Plugin
