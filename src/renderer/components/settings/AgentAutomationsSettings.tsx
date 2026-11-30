import { useEffect, useState } from 'react'
import type { ScheduledSettings, ScheduledSettingsUpdate } from '../../../shared/types'
import { AgentJobLimitFields } from './AgentJobLimitFields'
import { MoreDetails, SettingsGroup } from './SettingsRow'
import { Repeat } from '../../lib/icons'
import { errorText } from '../../lib/errorText'

export const AGENT_AUTOMATIONS_HELP =
  "Agents add, change, pause and remove automations within these limits. Automations agents add run no wider than that agent and end after the days below unless you Keep them."

/**
 * Settings → Agents → Automations: the limits on the automations agents add. Agents add them without asking, so there is no switch.
 */
export function AgentAutomationsSettings() {
  const [settings, setSettings] = useState<ScheduledSettings | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    // A window without the scheduler bridge (a test, an older preload) shows the rows without values.
    window.mousse?.scheduled?.settings?.get?.().then((value) => { if (live) setSettings(value) }, () => undefined)
    return () => { live = false }
  }, [])

  const save = async (update: ScheduledSettingsUpdate) => {
    setError(null)
    try {
      setSettings(await window.mousse.scheduled.settings.set(update))
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  return (
    <SettingsGroup
      title="Automations"
      icon={Repeat}
      anchor="agents-automations"
      description={<>
        Limits on the automations agents add.
        <MoreDetails>{AGENT_AUTOMATIONS_HELP}</MoreDetails>
      </>}
    >
      <AgentJobLimitFields settings={settings} save={save} />
      {error ? <p className="agent-job-limit-error" role="alert">{error}</p> : null}
    </SettingsGroup>
  )
}
