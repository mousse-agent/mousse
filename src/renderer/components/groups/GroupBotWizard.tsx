import { type FormEvent, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { type BotLook, normalizeBotLook, pickDistinctLook, wireBotLook } from '../../../shared/bots/personal/look'
import type { ResponderModel } from '../../../shared/groupResponders'
import { Eye, Loader2, Lock, Users } from '../../lib/icons'
import { normalizeName, validName, type GroupView } from '../../stores/groupsStore'
import { BotModelRows, NEW_BOT_MODEL_ROW, offeredListing } from '../bots/BotRunsOn'
import { BotLookPicker } from '../bots/face/BotLookPicker'
import { LivesOnRow, LOOK_PREVIEW_SIZE, NEW_BOT_STEPS } from '../bots/newBotSteps'
import { Modal } from '../ui/Modal'
import { WizardSteps } from '../ui/WizardSteps'
import { useChannelAudience } from './GroupAudience'
import { GroupFact } from './GroupPane'
import { parseWireBotLook } from './groupBotLooks'
import { CHECKING, readerWords } from './readerWords'
import { useGroupBotChoices, useGroupBotComputers } from './useGroupBotChoices'
import { canAddBot, INSTRUCTIONS_MAX, whyNotThere, type GroupResponders } from './useGroupResponders'
import '../../styles/chats.css'
import '../../styles/bots.css'
import '../../styles/group-responders.css'

/**
 * New bot, for a Group: the same two steps as a person's own (`NewBotDialog`), for a bot of the channel shown. It opens at
 * once: the Look needs nothing read, and the computers and models come in behind it.
 *
 * A bot made on another computer runs there, on that computer's models. That computer stays picked while it is offline or
 * does not answer, and this one never takes its place. A request whose answer was lost is shown as it was sent, and only
 * that request goes again, to the same computer.
 */
export function GroupBotWizard({ view, responders, onClose }: { view: GroupView; responders: GroupResponders; onClose: () => void }) {
  const { group, channel } = view
  const place = { groupId: group.groupId, channelId: channel.channelId, memberId: group.myMemberId }
  const { audience, checking } = useChannelAudience(view)
  const looks = group.bots.flatMap((bot) => parseWireBotLook(bot.look) ?? [])

  const [step, setStep] = useState(0)
  const [look, setLook] = useState<BotLook>(() => pickDistinctLook(looks))
  const [name, setName] = useState('')
  const [instructions, setInstructions] = useState('')
  const [home, setHome] = useState<{ node: string; name: string }>()
  /** The person's own pick, for the computer picked. Until there is one, the suggested model is shown. */
  const [model, setModel] = useState<ResponderModel>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState<ReturnType<GroupResponders['waiting']>>()

  const { computers, failed: unlisted, reload: listComputers } = useGroupBotComputers(place)
  const node = sent ? sent.node : home?.node
  const target = node ? computers.find((computer) => computer.node === node) : undefined
  const homeName = node ? target?.name ?? home?.name ?? 'The computer picked' : 'This computer'
  const reachable = !node || (!!target && !target.offline && !target.unavailable)
  const choices = useGroupBotChoices(place, node, reachable)
  const providers = choices.answer?.providers ?? []

  // Whose bot this is, as this computer says. Somebody else signed in: what is written here is not theirs to see.
  const known = useRef<string | undefined>(undefined)
  if (!node && choices.answer) known.current ??= choices.answer.account
  const account = responders.listed?.account ?? (node ? undefined : choices.answer?.account) ?? known.current
  known.current ??= account
  const other = !!account && account !== known.current
  useEffect(() => {
    if (other) onClose()
  }, [other, onClose])
  // What was sent and never answered is finished first, exactly as it was sent.
  const { waiting } = responders
  const unanswered = account && !saving ? waiting(undefined, account) : undefined
  useEffect(() => {
    if (!unanswered) return
    setSent(unanswered)
    setStep(1)
    setError((now) => now || 'Can’t confirm yet. Try again to finish.')
  }, [unanswered])

  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    panel.current?.querySelector<HTMLElement>('input:not(:disabled), button:not(:disabled), [tabindex="0"]')?.focus()
  }, [step])
  if (other) return null

  const last = step === 1
  const locked = saving || !!sent
  const written = sent?.name ?? name
  const told = sent?.instructions ?? instructions
  const named = validName(written, false)
  const { suggested } = choices.answer ?? {}
  const shown: ResponderModel | undefined = sent ?? model ?? (suggested && offeredListing(providers, suggested) ? suggested : undefined)
  const offered = shown && offeredListing(providers, shown)
  const allowed = canAddBot(view)
  const ready = !saving && responders.online && allowed && (!!sent || (named && !!offered && choices.ready && !!account))

  async function submit() {
    if (!ready || !account) return
    setSaving(true)
    setError('')
    const settings = sent ?? {
      name: normalizeName(name),
      instructions: instructions.trim(),
      instanceId: shown!.instanceId,
      model: shown!.model,
      look: wireBotLook(normalizeBotLook(look)),
      // Nobody is granted anything by it. Who can ask is the Group's to say.
      allowed: [group.myMemberId]
    }
    const done = await responders.save(settings, undefined, { account, ...(node ? { node, name: homeName } : {}) })
    setSaving(false)
    if (typeof done === 'string') return onClose()
    setError(done.error)
    setSent(done.unanswered ? waiting(undefined, account) : undefined)
    if (done.unanswered) return
    // Refused: what can be picked may be what changed.
    void choices.reload()
    void listComputers()
  }
  /** The lost request may have made a bot, so only the person lets go of it. What was written stays, to change. */
  function createAnew() {
    if (!sent || !account || saving) return
    responders.letGo(account)
    setName(sent.name)
    setInstructions(sent.instructions)
    setLook(parseWireBotLook(sent.look) ?? look)
    setModel({ instanceId: sent.instanceId, model: sent.model })
    setHome(sent.node ? { node: sent.node, name: homeName } : undefined)
    setSent(undefined)
    setError('')
  }
  function primary(event: FormEvent) {
    event.preventDefault()
    if (!last) setStep(1)
    else if (!sent && !named) panel.current?.querySelector<HTMLElement>('#group-bot-name')?.focus()
    else void submit()
  }
  function pickHome(next: string | null) {
    if (locked || (next ?? undefined) === node) return
    const computer = computers.find((one) => one.node === next)
    setHome(computer && { node: computer.node, name: computer.name })
    // Another computer has models of its own.
    setModel(undefined)
    setError('')
  }

  const left = INSTRUCTIONS_MAX - told.length
  const note = !allowed
    ? 'You can’t add a bot to this channel any more.'
    : !responders.online
      ? 'Reconnect to create the bot.'
      : sent
        ? ''
        : node && !target
          ? `${homeName} can’t be used any more. Pick another computer.`
          : target?.unavailable
            ? `${homeName}: ${target.unavailable}`
            : target?.offline
              ? `${homeName} is offline. Create bot waits until it’s back, or pick another computer.`
              : choices.failed
                ? node
                  ? whyNotThere(choices.failed, homeName) ?? `${homeName} didn’t answer. Try again, or pick another computer.`
                  : 'This computer’s models couldn’t be read.'
                : choices.ready && !providers.length
                  ? `None of the models on ${node ? homeName : 'this computer'} can answer in a Group.`
                  : ''
  return createPortal(
    <Modal open title="New group bot" className="chat-dialog bot-dialog new-bot-dialog group-bot-wizard" onClose={onClose}>
      <form className="bot-new-form" aria-busy={saving} onSubmit={primary}>
        <WizardSteps steps={NEW_BOT_STEPS} current={step} disabled={locked} onStep={setStep} />
        <div ref={panel} className="bot-new-step" data-step={last ? 'about' : 'look'}>
          {!last ? (
            <BotLookPicker look={look} previewSize={LOOK_PREVIEW_SIZE} onChange={setLook} existingLooks={looks} />
          ) : (
            <>
              <label className="bot-new-label" htmlFor="group-bot-name">Name</label>
              <input
                id="group-bot-name"
                className="bot-new-name"
                aria-label="Bot name"
                aria-invalid={!!written && !named}
                placeholder="For example: Release helper"
                value={written}
                disabled={locked}
                onChange={(event) => setName(event.target.value)}
              />
              <label className="bot-new-label" htmlFor="group-bot-text">What should it do?</label>
              <textarea
                id="group-bot-text"
                className="bot-new-text"
                aria-label="Instructions"
                maxLength={INSTRUCTIONS_MAX}
                placeholder="For example: answer questions about our release steps."
                value={told}
                disabled={locked}
                onChange={(event) => setInstructions(event.target.value)}
              />
              <div className="bot-new-runs-on bot-new-model">
                {(!!node || computers.length > 0) && (
                  <LivesOnRow
                    node={node ?? null}
                    computers={computers}
                    home={homeName}
                    disabled={locked}
                    title="The bot answers while Mousse runs on this computer"
                    onPick={pickHome}
                  />
                )}
                <BotModelRows
                  name="New bot"
                  rows={NEW_BOT_MODEL_ROW}
                  providers={providers}
                  slots={{ talk: shown ? { instanceId: shown.instanceId, model: shown.model } : null, work: null }}
                  disabled={locked || !providers.length}
                  {...(node ? { offeredBy: node } : {})}
                  onPick={(_row, pick) => pick && !locked && setModel({ instanceId: pick.instanceId, model: pick.model })}
                />
              </div>
              <div className="group-bot-facts">
                <GroupFact icon={Eye}>
                  {audience
                    ? `${audience.everyone ? 'Everyone in the Group' : readerWords(audience, group.myMemberId).replace(/^you/, 'You')} can read its answers in #${channel.name}.`
                    : checking ? CHECKING : 'Can’t check who can read its answers right now.'}
                </GroupFact>
                <GroupFact icon={Lock}>
                  Its answers can give away what you write here, so leave out anything private.
                  {left <= 200 && ` ${left} characters left.`}
                </GroupFact>
                <GroupFact icon={Users}>
                  Nobody can ask it at first. The Group owner or an admin chooses who can, under “Can use” in its Agent settings. Their questions use your account.
                </GroupFact>
              </div>
            </>
          )}
        </div>
        <div className="bot-new-notes">
          {last && !!written && !named && <p role="alert" className="chat-error bot-new-error">Choose a name of up to 120 characters.</p>}
          {last && note && (
            <p className="bot-about-next" role="status">
              {note}
              {choices.failed && !sent && reachable && (
                <button type="button" className="bot-ghost-button" onClick={() => void choices.reload()}>Try again</button>
              )}
            </p>
          )}
          {last && unlisted && !sent && (
            <p className="bot-about-next" role="status">
              Your other computers couldn’t be read.
              <button type="button" className="bot-ghost-button" aria-label="Check your computers again" onClick={() => void listComputers()}>Try again</button>
            </p>
          )}
          {last && error && <p role="alert" className="chat-error bot-new-error">{error}</p>}
        </div>
        <div className="bot-new-foot">
          {sent && (
            <button type="button" className="bot-ghost-button" disabled={saving} onClick={createAnew} title="Change the bot and send it as a new request. The first one may still have made a bot.">
              Make a new request
            </button>
          )}
          {last && !sent && <button type="button" className="bot-ghost-button" disabled={saving} onClick={() => setStep(0)}>Back</button>}
          <button type="submit" className="chat-primary-button" disabled={last && !ready && (locked || named)} title={last && !sent && named && !offered ? 'Pick a model' : undefined}>
            {!last ? 'Next' : saving ? <><Loader2 size={14} className="chat-spin" aria-hidden />Creating…</> : sent ? 'Try again' : 'Create bot'}
          </button>
        </div>
      </form>
    </Modal>,
    document.body
  )
}
