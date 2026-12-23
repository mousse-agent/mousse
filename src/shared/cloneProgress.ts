/** Where a clone is. `preparing` is GitHub packing the repository, `unpacking` Git putting the download together. */
export const CLONE_STAGES = ['checking', 'connecting', 'preparing', 'downloading', 'unpacking', 'files', 'large_files', 'finishing'] as const

export type CloneStage = (typeof CLONE_STAGES)[number]

export interface CloneProgress {
  stage: CloneStage
  /** How much of this stage is done, 0 to 100, when Git says. */
  percent?: number
  receivedBytes?: number
  bytesPerSecond?: number
}

const amount = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

/** Progress as another computer sent it: undefined unless it names a stage known here, and without figures that are none. */
export function readCloneProgress(value: unknown): CloneProgress | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const stage = CLONE_STAGES.find((known) => known === raw.stage)
  if (!stage) return undefined
  const percent = amount(raw.percent)
  const receivedBytes = amount(raw.receivedBytes)
  const bytesPerSecond = amount(raw.bytesPerSecond)
  return {
    stage,
    ...(percent === undefined ? {} : { percent: Math.min(100, Math.floor(percent)) }),
    ...(receivedBytes === undefined ? {} : { receivedBytes }),
    ...(bytesPerSecond === undefined ? {} : { bytesPerSecond })
  }
}
