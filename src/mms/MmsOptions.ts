import type { OpenExternalFn } from './integrations/mcp/McpOAuthProvider'
import type { MmsOwnerKind } from './ownership/MmsOwnerLease'
import type { CalendarApprovalSource } from './groups/runtime/managedCalendar'
import type { CalendarJobs } from './groups/runtime/calendarWorker'

export interface MmsOptions {
  groupCalendarOwner?: CalendarApprovalSource
  groupCalendarJobs?: CalendarJobs
  homeDir?: string
  repoRoot?: string
  headless?: boolean
  openExternal?: OpenExternalFn
  /**
   * Owner surface kind for the exclusive home lease.
   * Production GUI / service / writable CLI must set this (or accept default 'cli').
   */
  ownerKind?: MmsOwnerKind
  version?: string
  build?: string
  /**
   * The owner lease's token, when whoever started this daemon chose it, so it can send the daemon a
   * stop before it holds the home. A new random token when unset.
   */
  ownerToken?: string
}
