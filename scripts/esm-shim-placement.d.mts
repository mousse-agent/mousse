import type { Plugin } from 'vite'

export function placeEsmShim(code: string): string
export function esmShimPlacementPlugin(): Plugin
