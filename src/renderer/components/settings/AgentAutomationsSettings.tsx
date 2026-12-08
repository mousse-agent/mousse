import { useEffect, useState } from 'react'
import type { ScheduledSettings, ScheduledSettingsUpdate } from '../../../shared/types'
import { AgentJobLimitFields } from './AgentJobLimitFields'
import { SettingsGroup } from './SettingsRow'
import { Repeat } from '../../lib/icons'
import { errorText } from '../../lib/errorText'

/**
 * Settings → Agents → Guardrails → Automations & schedules: the limits on the automations agents add. Agents add them
 * without asking, so there is no switch.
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
      title="Automations & schedules"
      icon={Repeat}
      anchor="guardrails-automations"
      description="Set the shortest time between runs for automations agents add."
    >
      <AgentJobLimitFields settings={settings} save={save} />
      {error ? <p className="agent-job-limit-error" role="alert">{error}</p> : null}
    </SettingsGroup>
  )
}
