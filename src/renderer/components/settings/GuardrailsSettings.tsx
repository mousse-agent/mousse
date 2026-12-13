import { normalizeGuardrailSettings, normalizeRunSettings, type GuardrailSettings, type MousseSettings, type MousseSettingsUpdate, type RunSettings } from '../../../shared/settings'
import { GOAL_TURN_LIMIT_CHOICES } from '../../../shared/threadGoal'
import { MessagesSquare, Terminal, Workflow } from '../../lib/icons'
import { Select } from '../ui/Select'
import { AgentAutomationsSettings } from './AgentAutomationsSettings'
import { SettingsGroup, SettingsRow } from './SettingsRow'

/** The value each select shows for 0 (off, or no limit). */
const OFF = '0'

/** The choices each guardrail offers; a value saved outside them stays listed. 0 is the "off" choice where it has one. */
export const GUARDRAIL_CHOICES: { readonly [K in keyof GuardrailSettings]: readonly number[] } = {
  chainNudgeAt: [0, 25, 50, 100, 200],
  chainPauseAt: [0, 12, 25, 50, 100, 200],
  botExchangeLimit: [0, 25, 50, 100, 250, 500],
  botMessageMaxChars: [4_000, 8_000, 16_000, 32_000, 64_000],
  commandMaxHours: [0, 1, 12, 24, 168, 720],
  secretWaitMinutes: [1, 5, 10, 30, 60]
}

function choicesWith(listed: readonly number[], current: number): number[] {
  return [...new Set<number>([...listed, current])].sort((a, b) => (a === 0 ? -1 : b === 0 ? 1 : a - b))
}

const count = (value: number, unit: string): string => `${value.toLocaleString('en-US')} ${unit}`

function hoursLabel(hours: number): string {
  if (hours === 0) return 'No limit'
  if (hours % 24 === 0) return hours === 24 ? '1 day' : `${hours / 24} days`
  return hours === 1 ? '1 hour' : `${hours} hours`
}

/**
 * Settings → Agents → Guardrails: every limit that keeps agents and bots from running away, in one place. All are
 * generous by default and none blocks real work: a long chain of agent messages is only nudged unless a pause is set.
 * The goal turn limit keeps its key (`runs.goalTurnLimit`) and the automation limits theirs (scheduled settings).
 */
export function GuardrailsSettings({ settings, updateSettings }: { settings: MousseSettings; updateSettings: (partial: MousseSettingsUpdate) => Promise<void> }) {
  const runs = normalizeRunSettings(settings.runs)
  const guardrails = normalizeGuardrailSettings(settings.guardrails)
  // Only the field that changed is sent: two quick changes to different rows never write back each other's old value.
  // The daemon merges a section's patch into what it has, so one field is a whole update.
  const patch = (update: { guardrails?: Partial<GuardrailSettings>; runs?: Partial<RunSettings> }) => updateSettings(update as MousseSettingsUpdate)
  const set = (key: keyof GuardrailSettings, next: string) => {
    const value = Number(next)
    if (value === guardrails[key]) return
    void patch({ guardrails: { [key]: value } })
  }
  const select = (key: keyof GuardrailSettings, ariaLabel: string, label: (value: number) => string) => (
    <Select
      ariaLabel={ariaLabel}
      value={String(guardrails[key])}
      onChange={(next) => set(key, next)}
      options={choicesWith(GUARDRAIL_CHOICES[key], guardrails[key]).map((choice) => ({ value: String(choice), label: label(choice) }))}
    />
  )

  return (
    <section id="guardrails" className="settings-section">
      <SettingsGroup title="Goals & agent chains" icon={Workflow} anchor="guardrails-goals">
        <SettingsRow
          title="Goal turn limit"
          anchor="guardrails-goal-turns"
          description={<span title="A goal set with /goal keeps starting turns until the agent reports it met or blocked. After this many turns it stops; Continue on the goal allows as many again. Messages you send don't count.">Turns a /goal may run before it stops.</span>}
          control={
            <Select
              ariaLabel="Goal turn limit"
              value={String(runs.goalTurnLimit)}
              onChange={(next) => {
                if (Number(next) === runs.goalTurnLimit) return
                void patch({ runs: { goalTurnLimit: Number(next) } })
              }}
              options={[...new Set<number>([...GOAL_TURN_LIMIT_CHOICES, runs.goalTurnLimit])].sort((a, b) => a - b).map((choice) => ({ value: String(choice), label: `${choice} turns` }))}
            />
          }
        />
        <SettingsRow
          title="Agent chain nudge"
          anchor="guardrails-chain-nudge"
          description={<span title="Agents messaging each other without you count as one chain. At this many messages, and each time as many again, the agent sending is reminded to check it is not looping and to wrap up if stuck. Nothing waits. Your next message starts the count again.">Reminds agents to check for loops.</span>}
          control={select('chainNudgeAt', 'Agent chain nudge', (value) => (value === 0 ? 'Off' : count(value, 'messages')))}
        />
        <SettingsRow
          title="Agent chain pause"
          anchor="guardrails-chain-pause"
          description={<span title="At this many agent messages without you, the next one waits for your Continue or Stop on the thread the chain started in. Off: chains never pause.">Waits for your Continue after this many.</span>}
          control={select('chainPauseAt', 'Agent chain pause', (value) => (value === 0 ? 'Off' : count(value, 'messages')))}
        />
      </SettingsGroup>

      <SettingsGroup title="Bot messaging" icon={MessagesSquare} anchor="guardrails-bots">
        <SettingsRow
          title="Bot-to-bot exchange limit"
          anchor="guardrails-bot-exchange"
          description={<span title="Bots answering each other without a word from you count as one exchange. Past this many messages, what they send waits for your Continue. No limit: it never waits.">Messages bots trade before waiting for you.</span>}
          control={select('botExchangeLimit', 'Bot-to-bot exchange limit', (value) => (value === 0 ? 'No limit' : count(value, 'messages')))}
        />
        <SettingsRow
          title="Bot message length"
          anchor="guardrails-bot-message-length"
          description={<span title="The longest message a bot sends another bot, or a subagent or thread sends its parent or a bot.">Longest message to a bot or parent.</span>}
          control={select('botMessageMaxChars', 'Bot message length', (value) => count(value, 'characters'))}
        />
      </SettingsGroup>

      <AgentAutomationsSettings />

      <SettingsGroup title="Commands & watchers" icon={Terminal} anchor="guardrails-commands">
        <SettingsRow
          title="Max background command time"
          anchor="guardrails-command-time"
          description={<span title="The longest an agent's background command or a bot's watcher may run before it is stopped. It applies to commands started from now on.">Longest a background command may run.</span>}
          control={select('commandMaxHours', 'Max background command time', hoursLabel)}
        />
        <SettingsRow
          title="Secret request wait"
          anchor="guardrails-secret-wait"
          description={<span title="How long an agent waits for you to answer a secret request before it carries on. The request stays open in the thread for a day, and the agent hears when you answer or decline it.">How long an agent waits for a secret.</span>}
          control={select('secretWaitMinutes', 'Secret request wait', (value) => count(value, value === 1 ? 'minute' : 'minutes'))}
        />
      </SettingsGroup>
    </section>
  )
}
