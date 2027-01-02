import { useCallback, useEffect, useRef, useState } from 'react'
import { SETUP_CHANGED, type GroupSetup, type GroupSetupCalls, type SetupStep } from '../../../shared/groupSetup'
import { Check, CircleAlert, Loader2 } from '../../lib/icons'
import { NeedsYouItem } from './BotNeedsYouSlot'
import '../../styles/computerUse.css'
import '../../styles/groupSetup.css'

const request = <M extends keyof GroupSetupCalls>(method: M, input: GroupSetupCalls[M][0]) =>
  window.mousse.platformRequest.request<GroupSetupCalls[M][1]>(method, input)
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code

/** Why a step did not finish, for the person. A code never shows. */
const WHY: Record<string, string> = {
  unauthorized: 'Sign in to Mousse Plus first.',
  access_denied: 'The Group doesn’t let you do this.',
  bot_elsewhere: 'This bot is in the Group already, in another channel.',
  bot_cannot_answer: 'This bot’s model can’t answer in Groups. Choose another one for it first.',
  bot_not_placed: 'The bot is in the Group, but the channel didn’t take it.',
  not_available: 'This Group or this version of its server can’t do this yet.',
  not_found: 'It is not there any more.',
  unprotected: 'This computer has no secure storage, so nothing can be kept.',
  no_capacity: 'Mousse Plus has no room for another Group right now.'
}
export const stepReason = ({ state, reason }: Pick<SetupStep, 'state' | 'reason'>): string =>
  (reason && WHY[reason]) || (state === 'uncertain' ? 'It isn’t clear yet whether this worked. Trying again checks first and makes nothing twice.' : 'This didn’t work.')

function Steps({ steps }: { steps: SetupStep[] }) {
  return (
    <ol className="group-setup-steps" aria-label="Progress">
      {steps.map((step) => (
        <li key={step.id} className={`is-${step.state}`}>
          {step.state === 'done' ? <Check size={13} aria-label="Done" />
            : step.state === 'running' ? <Loader2 size={13} className="chat-spin" aria-label="Under way" />
              : step.state === 'waiting' ? <span className="group-setup-gap" aria-hidden="true" />
                : <CircleAlert size={13} aria-label="Not finished" />}
          <span>{step.text}{step.state === 'uncertain' || step.state === 'refused' ? <small>{stepReason(step)}</small> : null}</span>
        </li>
      ))}
    </ol>
  )
}

/**
 * The one card for a whole Group setup that this bot proposed (`groupSetup.ts`): everything it makes and gives, the
 * owner's one answer, and then how far it came. The system's own check follows the press, in the app.
 */
export function BotGroupSetupCard({ botId, botName }: { botId: string; botName: string }) {
  const [setup, setSetup] = useState<GroupSetup | null>(null)
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  /** The latest read. An answer to an earlier one, or about another bot, shows nothing. */
  const latest = useRef(0)

  const load = useCallback(async () => {
    const mine = ++latest.current
    try {
      const { setups } = await request('groups.setup.list', { mousseBotId: botId })
      if (latest.current !== mine) return
      // One at a time: what goes on or stopped comes before a newer proposal.
      setSetup(setups.find(({ state }) => state === 'running' || state === 'stopped') ?? setups.find(({ state }) => state === 'proposed') ?? null)
    } catch {
      // Signed out, or a service from before setups: nothing to answer here.
      if (latest.current === mine) setSetup(null)
    }
  }, [botId])

  useEffect(() => {
    setSetup(null)
    setAlert(null)
    setBusy(false)
    void load()
    const off = window.mousse?.chats?.onGroupSetupChanged?.((change) => {
      if (!change.mousseBotId || change.mousseBotId === botId) void load()
    })
    return () => {
      latest.current++
      off?.()
    }
  }, [botId, load])

  async function answer(yes: boolean) {
    if (!setup || busy) return
    const { setupId, digest } = setup
    setBusy(true)
    setAlert(null)
    try {
      if (yes) await request('groups.setup.approve', { setupId, digest })
      else await request('groups.setup.end', { setupId })
    } catch (error) {
      const code = codeOf(error)
      setAlert(code === 'not_confirmed' ? 'Not confirmed, so nothing was made.'
        : code === SETUP_CHANGED || code === 'stale_revision' ? 'This changed since you read it. Look through it again.'
          : code === 'access_denied' ? 'This can’t be allowed any more.'
            : 'That didn’t work. Try again.')
    } finally {
      setBusy(false)
      void load()
    }
  }

  const going = setup?.state === 'running'
  const stopped = setup?.state === 'stopped'
  const again = stopped || !!setup?.waits
  const title = !setup ? '' : setup.waits ? `${setup.groupName} isn’t finished yet` : going ? `Setting up ${setup.groupName}` : stopped ? `${setup.groupName} isn’t finished` : `${botName} wants to set up ${setup.groupName}`
  const progress = setup && (going || stopped)
  return (
    <NeedsYouItem itemKey={`group-setup:${setup?.setupId ?? ''}`} line={title}>
      {setup ? (
        <div className="cu-setup-card group-setup-card" role="group" aria-label={title}>
          <p className="cu-setup-title">{title}</p>
          {progress ? <Steps steps={setup.steps} /> : null}
          {!going && setup.lines.length ? (
            <div className="group-setup-lines" role="region" tabIndex={0} aria-label="Everything it does">
              {stopped ? <p className="cu-setup-line">You agreed to all of this. Trying again does only what is left.</p> : null}
              {setup.lines.map((part) => (
                <section key={part.title}>
                  <h4>{part.title}</h4>
                  <ul>{part.lines.map((line, at) => <li key={at} className={line.grants ? 'is-grant' : undefined}>{line.text}</li>)}</ul>
                </section>
              ))}
            </div>
          ) : null}
          {!going && !setup.lines.length ? <p className="cu-setup-line">This plan can’t be shown any more. What was made stays.</p> : null}
          {alert ? <p className="cu-setup-line is-error" role="alert">{alert}</p> : null}
          <div className="cu-setup-actions">
            <button type="button" className="composer-question-btn is-quiet" disabled={busy} onClick={() => void answer(false)}>
              {going || stopped ? 'Stop here' : 'Not now'}
            </button>
            {(!going || setup.waits) && setup.digest ? (
              <button type="button" className="composer-question-btn is-primary" disabled={busy} onClick={() => void answer(true)}>
                {again ? 'Try again' : 'Allow once'}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </NeedsYouItem>
  )
}
