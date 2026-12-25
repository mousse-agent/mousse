import { describePermissionMode, isStricter, type PermissionMode } from '../../shared/permissionMode'
import type { ScheduledJob } from '../../shared/types'
import { DomainRpcError } from '../protocol/domainRegistry'

/** What the rule reads: the mode a job's runs ask for now, else its thread's. */
export interface DeviceLimitDeps {
  scheduled: { permissionRequestNow(job: Pick<ScheduledJob, 'permissionMode' | 'permissionCeiling' | 'heldTo'>): PermissionMode | undefined }
  orchestrator: { scheduledCreatorCeiling(threadId?: string): PermissionMode }
}

/** The refusal of a mode a person on another computer picks above what this one lets that device use. */
export const deviceModeRefusal = (limit: PermissionMode): DomainRpcError =>
  new DomainRpcError('permission_mode_above_ceiling', `This computer lets your device use ${describePermissionMode(limit)} at most.`, { limit, reason: 'device_limit' })

/**
 * Run now, Resume and Resend from another computer (also an update that turns it on): the job's runs may not be wider
 * than what this computer lets that device run (its limit may have been lowered since the job was made, or the job may
 * be one a person made here). A run asks for the job's mode, else its thread's. A person here (no `limit`) is not
 * limited by it.
 */
export function refuseAboveDeviceLimit(deps: DeviceLimitDeps, limit: PermissionMode | undefined, job: ScheduledJob | null | undefined): void {
  if (!limit || !job) return
  // A job a bot made for another device is held to that device now too (`ScheduledJobService.permissionRequestNow`).
  const runs = deps.scheduled.permissionRequestNow(job) ?? deps.orchestrator.scheduledCreatorCeiling(job.threadId)
  if (!isStricter(limit, runs)) return
  throw new DomainRpcError('permission_mode_above_ceiling', `It runs in ${describePermissionMode(runs)}; this computer lets your device run ${describePermissionMode(limit)} at most. Lower its mode there, or raise the limit for this device on that computer, in Settings, Devices.`, { id: job.id, limit, reason: 'device_limit' })
}
