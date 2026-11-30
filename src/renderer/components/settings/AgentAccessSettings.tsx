import { normalizeAgentAccessSettings, type MousseSettings, type MousseSettingsUpdate } from '../../../shared/settings'
import type { ReactNode } from 'react'
import { MoreDetails, SettingsGroup, SettingsRow, Switch } from './SettingsRow'
import { GitFork, ShieldCheck } from '../../lib/icons'

/**
 * Settings > Agents > Access and Subagents: whether agents may answer approvals on other threads, and the Subagents rows
 * the page passes in. Both write the one stored `agentAccess` setting. Agents read and manage every thread; there is no
 * level to choose (SPEC §15.1). What this computer's agents may do on the user's other computers is decided there, by
 * the access level each of them gives this one and its agent reach (Settings → Devices on that computer).
 */
export function AgentAccessSettings({
  settings,
  updateSettings,
  subagentRows
}: {
  settings: MousseSettings
  updateSettings: (partial: MousseSettingsUpdate) => Promise<void>
  /** The rows of the Subagents group. */
  subagentRows?: ReactNode
}) {
  const access = normalizeAgentAccessSettings(settings.agentAccess)
  // Always the whole setting: a partial write must not drop the other switches.
  const save = (next: Partial<typeof access>) => void updateSettings({ agentAccess: { ...access, ...next } })

  return (
    <>
      <SettingsGroup title="Access" icon={ShieldCheck} anchor="agents-access">
        <SettingsRow
          title="Answer approvals on other threads"
          anchor="agents-access-approvals"
          htmlFor="agent-access-answer-approvals"
          description={<>
            <strong>Use with care.</strong> Agents approve what other threads ask for, within their own permission mode.
            <MoreDetails>
              An agent can approve a command, a file change or a tool that another thread asked to run, without you seeing the request
              first. It can approve only what its own permission mode would allow without asking, never &ldquo;Always for this
              thread&rdquo;, and never its own thread. Each answer shows in that thread as approved by an agent. Requests the provider
              asks for itself (such as Claude Code&rsquo;s own safety check) and turns you started yourself stay yours. Off by default.
            </MoreDetails>
          </>}
          control={
            <Switch
              id="agent-access-answer-approvals"
              label="Answer approvals on other threads"
              checked={access.answerApprovals}
              onChange={(answerApprovals) => save({ answerApprovals })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Subagents" icon={GitFork} anchor="agents-subagents">
        {subagentRows}
      </SettingsGroup>
    </>
  )
}
