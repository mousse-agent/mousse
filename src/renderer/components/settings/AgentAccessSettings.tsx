import type { MousseSettings, MousseSettingsUpdate } from '../../../shared/settings'
import type { ReactNode } from 'react'
import { SettingsGroup } from './SettingsRow'
import { GitFork } from '../../lib/icons'

/**
 * Settings > Agents > Subagents: the Subagents rows the page passes in. Agents read and manage every thread; there is no
 * level to choose (SPEC §15.1). What this computer's agents may do on the user's other computers is decided there, by
 * the access level each of them gives this one and its agent reach (Settings → Devices on that computer).
 */
export function AgentAccessSettings(props: {
  settings: MousseSettings
  updateSettings: (partial: MousseSettingsUpdate) => Promise<void>
  /** The rows of the Subagents group. */
  subagentRows?: ReactNode
}) {
  return (
    <SettingsGroup title="Subagents" icon={GitFork} anchor="agents-subagents">
      {props.subagentRows}
    </SettingsGroup>
  )
}
