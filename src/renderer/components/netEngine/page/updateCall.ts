import type { UpdateThereStep } from '../../../../shared/remoteUpdates'

export interface UpdateCall {
  node: string
  step: UpdateThereStep
  version?: string
  rollback?: true
  job?: string
  runningTurns?: number
}

/**
 * One step of updating `node`, asked by this computer, or by the one whose page this is (`at`). That one is told only
 * what to do: which version that means is its own to say.
 */
export function updateCall<T>(at: string | undefined, { node, step, version, rollback, ...rest }: UpdateCall): Promise<T> {
  const { request } = window.mousse.platformRequest
  if (!at) return request<T>('net.update.there', { node, step, ...(version ? { version } : {}), ...(rollback ? { rollback } : {}), ...rest })
  const asked = { node: at, device: node, ...rest }
  if (step === 'status' || step === 'version' || step === 'refresh') return request<T>('devices.updateStatus', asked)
  return request<T>('devices.update', { ...asked, do: step === 'prepare' ? (rollback ? 'back' : 'update') : step })
}
