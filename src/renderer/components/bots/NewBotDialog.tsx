import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight, Loader2 } from '../../lib/icons'
import { normalizeBotLook, pickDistinctLook } from '../../../shared/bots/personal/look'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { BOT_MODEL_SLOT_KEYS, type BotModelPick, type BotModelSlotKey, type BotModelSlots } from '../../../shared/bots/personal/definition'
import type { BotRunsOnChoices, BotShownRows, BotsPersonalV2Result } from '../../../shared/bots/personal/methods'
import { isPinned } from '../../../shared/bots/personal/modelSlots'
import { botsClient, useBotsStore } from '../../stores/botsStore'
import { useChatsStore } from '../../stores/chatsStore'
import { ReportButton } from '../bugReports/ReportButton'
import { BotDialogFrame } from './BotDialogs'
import { BotComputerSelect, BotModelRows, BotModelSelect, offeredListing } from './BotRunsOn'
import { Select } from '../ui/Select'
import { BotFace } from './face/BotFace'
import { BotLookPicker, lookLabel } from './face/BotLookPicker'
import { BOT_DEVICES_TIP } from '../../../shared/bots/personal/deviceAccess'
import { BotDeviceSwitches, accessOf } from './BotDevices'
import '../../styles/chats.css'
import '../../styles/bots.css'

/** The look picker's face, once Change look opens it. */
const LOOK_PREVIEW_SIZE = 150
/** The face beside the name: the look picked for it, which opens the look picker. */
const FACE_SIZE = 56

/**
 * New bot (bot-ui §4.2) as one form: a look (one the owner's other bots don't wear, already picked; the face opens the
 * picker), an optional name, one sentence of what it does, which Create bot waits for, and Runs on (#673: this
 * computer, and a model for Talk and for Work, which Create bot waits for too). Create bot opens its chat. The first
 * bot's rows start empty; later ones start from the owner's last bot's picks that are still offered. A service without
 * `bots.model.choices` has no Runs on rows. Under More: Lives on, where this computer has Full bot access on another
 * computer (a bot made there lives there, with that computer's models and devices, and this computer always reaches
 * it), and, when the owner has another device (phones too), Devices: this computer always reaches the bot, and each
 * other device only when turned on. What the owner puts in is the store's draft, so closing, a click beside the dialog
 * or a remount never loses it; once anything is put in, only Close or Escape closes the dialog. From Automations it
 * opens with the automation's words and, once made, returns there with the bot picked (`onCreated`) instead.
 */
export function NewBotDialog({ initialDescription = '', onCreated, onClose }: { initialDescription?: string; onCreated?: (bot: BotSummary) => void; onClose?: () => void } = {}) {
  const bots = useBotsStore((s) => s.bots)
  const busy = useBotsStore((s) => s.busy)
  // Only an error about no bot is New bot's: another bot's stays in that bot's chat.
  const error = useBotsStore((s) => (s.errorBotId === null ? s.error : null))
  const draft = useBotsStore((s) => s.newBotDraft)
  const { setNewBotDraft } = useBotsStore.getState()
  const close = () => { useBotsStore.getState().closeNewBot(); onClose?.() }
  // Opened from Automations: the automation's words become the draft's sentence, before the first paint.
  useLayoutEffect(() => {
    if (!initialDescription.trim()) return
    setNewBotDraft({ description: initialDescription.slice(0, 500) })
  }, [initialDescription, setNewBotDraft])
  // The first time it opens, a look is picked and kept with the draft.
  const [firstLook] = useState(() => pickDistinctLook(bots.map((bot) => bot.look)))
  const look = draft.look ?? firstLook
  useEffect(() => {
    if (!useBotsStore.getState().newBotDraft.look) useBotsStore.setState((state) => ({ newBotDraft: { ...state.newBotDraft, look: firstLook } }))
  }, [firstLook])
  const [lookOpen, setLookOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  // Lives on: the other computers where this computer has Full bot access. One picked that is no longer among them, or
  // is offline now, is this computer again.
  const livesOn = useBotsStore((s) => s.remoteComputers)
  const node = draft.node && livesOn.some((computer) => computer.node === draft.node && !computer.offline) ? draft.node : null
  const home = node ? livesOn.find((computer) => computer.node === node)?.name : undefined
  // A computer picked under Lives on that did not answer, went offline or lowered this one to Use: said above the
  // rows, which are this computer's again.
  const [unreached, setUnreached] = useState<string | null>(null)
  const lastHome = useRef<string | undefined>(undefined)
  if (home) lastHome.current = home
  // undefined while asked; null from an older service, which has no `bots.model.choices`: no Runs on rows, by usage as before.
  const [choices, setChoices] = useState<BotsPersonalV2Result<'bots.model.choices'> | null | undefined>(undefined)
  const loadChoices = useCallback(() => {
    let live = true
    // Another computer's choices are its own: its models, and its devices.
    botsClient().modelChoices(node ?? undefined).then((next) => {
      if (!live) return
      setChoices(next)
      // The rows start from the draft's, else the owner's last bot's picks; a pick no longer offered is empty again.
      const providers = next.providers
      if (providers) useBotsStore.getState().seedNewBotRows(next.last, (pick) => Boolean(offeredListing(providers, pick)))
      // An image model no longer offered is None again (#1088).
      const image = useBotsStore.getState().newBotDraft.image
      if (image && !offeredListing(next.imageProviders ?? [], image)) useBotsStore.setState((state) => ({ newBotDraft: { ...state.newBotDraft, image: null } }))
    }, () => {
      if (!live) return
      if (!node) { setChoices((known) => known ?? null); return }
      // The other computer did not answer: the bot is made here unless it is picked again.
      setUnreached(`${home ?? 'The other computer'} did not answer, so the bot is made on this computer. Pick it again to retry.`)
      setNewBotDraft({ node: null, slots: null, image: null, model: null, devices: [] })
    })
    return () => { live = false }
  }, [node, home, setNewBotDraft])
  useEffect(loadChoices, [loadChoices])
  // The picked computer left Lives on, or is offline now: said, and its models and devices are no longer the draft's.
  useEffect(() => {
    if (!draft.node || node) return
    const gone = livesOn.find((computer) => computer.node === draft.node)
    const name = gone?.name ?? lastHome.current ?? 'The other computer'
    setUnreached(gone?.offline
      ? `${name} is offline now, so the bot is made on this computer.`
      : `${name} no longer gives this computer Full bot access, so the bot is made on this computer.`)
    setChoices(undefined)
    setNewBotDraft({ node: null, slots: null, image: null, model: null, devices: [] })
  }, [draft.node, node, livesOn, setNewBotDraft])
  const pickHome = (next: string | null) => {
    if (next === node) return
    setUnreached(null)
    setChoices(undefined)
    setNewBotDraft({ node: next, slots: null, image: null, model: null, devices: [] })
  }

  // Devices only when the owner has another device (phones too) and the service can save the choice. On another
  // computer, this one (`caller` in its list) always reaches the bot, so it has no switch.
  const otherDevices = choices?.reachOnCreate ? (choices.devices ?? []).filter((device) => !device.caller) : []
  const more = livesOn.length > 0 || otherDevices.length > 0
  const described = draft.description.trim().length > 0
  // With rows (#673), Create bot waits for a model on Talk and Work (every row under Advanced).
  const rows = draft.slots
  const picked = !choices?.providers || (rows !== null && BOT_MODEL_SLOT_KEYS.every((key) => isPinned(rows[key])))
  const modelsReady = choices === null || (choices !== undefined && picked)
  const canCreate = !busy && described && modelsReady

  // Focus lands on the sentence, the one thing to put in; on the name when the sentence came from Automations.
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    const filled = useBotsStore.getState().newBotDraft.description.trim().length > 0
    form.current?.querySelector<HTMLElement>(filled ? '#bot-new-name' : '#bot-new-text')?.focus()
  }, [])

  const submit = async () => {
    // Read now, not from this render: a second click before the next render must not create again.
    const state = useBotsStore.getState()
    const description = state.newBotDraft.description.trim()
    if (!description || state.busy) return
    const name = state.newBotDraft.name.trim()
    // Rows only to a service whose choices carry them, one model only with Runs on shown: an older service refuses the keys.
    const drafted = choices?.providers ? state.newBotDraft.slots : null
    const slots = drafted && BOT_MODEL_SLOT_KEYS.every((key) => isPinned(drafted[key])) ? drafted as BotModelSlots : null
    if (choices?.providers && !slots) return
    if (choices === undefined) return
    const model = choices && !choices.providers ? state.newBotDraft.model : null
    // The Images row (#1088) only to a service that offers it.
    const image = choices?.imageProviders && slots ? state.newBotDraft.image : null
    // Devices only to a service that takes it (an older one refuses the key): this computer, plus the devices turned on
    // that are still offered.
    const offered = new Set(otherDevices.map((device) => device.node))
    const access = choices?.reachOnCreate ? accessOf(state.newBotDraft.devices.filter((node) => offered.has(node))) : null
    const bot = await state.create({ look: state.newBotDraft.look ?? look, description, ...(name ? { name } : {}), ...(slots ? { slots } : model ? { model } : {}), ...(image ? { image } : {}), ...(access ? { access } : {}), ...(node ? { node } : {}) })
    if (bot && onCreated) onCreated(bot)
    else if (bot) await useChatsStore.getState().openBot(bot.id)
    // Refused because a pick is gone: the rows offer what is there now, and that row is empty.
    else if (slots || model) loadChoices()
  }
  // Enter in the name, or Cmd/Ctrl+Enter, with no sentence yet goes to the sentence.
  const primary = () => {
    if (!useBotsStore.getState().newBotDraft.description.trim()) { form.current?.querySelector<HTMLElement>('#bot-new-text')?.focus(); return }
    void submit()
  }

  return <BotDialogFrame title="New bot" onClose={close} busy={busy} keepOnBackdrop={draft.touched} width={600}>
    <form ref={form} className="bot-new-form" aria-busy={busy} onSubmit={(event) => { event.preventDefault(); primary() }}
      onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); primary() } }}>
      <div className="bot-new-body">
        <div className="bot-new-head">
          <button type="button" className="bot-new-face" aria-expanded={lookOpen} aria-label="Change look" title="Change look" disabled={busy} onClick={() => setLookOpen((open) => !open)}>
            <BotFace look={look} state="idle" size={FACE_SIZE} view="head" label={lookLabel(normalizeBotLook(look))} />
          </button>
          <div className="bot-new-head-name">
            <label className="bot-new-label" htmlFor="bot-new-name">Name</label>
            <input id="bot-new-name" className="bot-new-name" maxLength={60} value={draft.name} placeholder="Optional. Leave it empty and the bot names itself." onChange={(event) => setNewBotDraft({ name: event.target.value })} />
          </div>
        </div>
        {lookOpen && <BotLookPicker look={look} previewSize={LOOK_PREVIEW_SIZE} onChange={(next) => setNewBotDraft({ look: next })} existingLooks={bots.map((bot) => bot.look)} />}
        <label className="bot-new-label" htmlFor="bot-new-text">What should it do?</label>
        <textarea id="bot-new-text" className="bot-new-text" maxLength={500} value={draft.description} placeholder="For example: every morning, tell me which emails need a reply."
          onChange={(event) => setNewBotDraft({ description: event.target.value })} />
        {unreached && <p className="bot-about-next" role="status">{unreached}</p>}
        {choices ? <NewBotRunsOn choices={choices} model={draft.model} onModel={(model) => setNewBotDraft({ model })} rows={draft.slots}
          image={draft.image} onImage={(image) => setNewBotDraft({ image })}
          onPick={(keys, pick) => setNewBotDraft({ slots: { ...(draft.slots ?? EMPTY_ROWS), ...Object.fromEntries(keys.map((key) => [key, pick])) } })}
          onOneWork={() => { const rows = draft.slots ?? EMPTY_ROWS; setNewBotDraft({ slots: { ...rows, light: rows.medium, hard: rows.medium } }) }} /> : null}
        {more && <div className="bot-new-more">
          <button type="button" className="bot-new-more-toggle" aria-expanded={moreOpen} onClick={() => setMoreOpen((open) => !open)}>
            <ChevronRight size={14} aria-hidden className="bot-new-more-chevron" />More
          </button>
          {moreOpen && <div className="bot-new-runs-on bot-new-more-body">
            {livesOn.length > 0 && <div className="bot-new-row">
              <span title="The computer that keeps the bot and does its work">Lives on</span>
              <Select ariaLabel="Computer the new bot lives on" size="small" value={node ?? ''} disabled={busy} onChange={(value) => pickHome(value || null)}
                title="Other computers show here where this computer has Full bot access"
                options={[{ value: '', label: 'This computer' }, ...livesOn.map((computer) => ({ value: computer.node, label: computer.offline ? `${computer.name} · offline` : computer.name, ...(computer.offline ? { disabled: true } : {}) }))]} />
            </div>}
            {otherDevices.length > 0 && <div className="bot-new-devices" data-testid="bot-new-devices">
              <p className="bot-new-label" title={`${BOT_DEVICES_TIP} Change it later in About.`}>Devices that reach it</p>
              <BotDeviceSwitches name={draft.name.trim() || 'the new bot'} devices={otherDevices} chosen={draft.devices}
                onTick={(device, on) => setNewBotDraft({ devices: on ? [...draft.devices.filter((id) => id !== device), device] : draft.devices.filter((id) => id !== device) })}
                {...(home ? { home } : {})} />
            </div>}
          </div>}
        </div>}
        {error && <p role="alert" className="chat-error bot-new-error">{error}</p>}
        {error && <ReportButton className="bot-new-report" error={{ title: 'New bot could not be created', message: error, surface: 'New bot dialog' }} />}
      </div>
      <div className="bot-new-foot">
        <button type="submit" className="chat-primary-button" disabled={!canCreate}
          title={!described ? 'Say what it should do' : picked ? 'Change anything later by asking it' : 'Pick a model for Talk and Work'}>
          {busy ? <><Loader2 size={14} className="chat-spin" aria-hidden />Creating…</> : 'Create bot'}
        </button>
      </div>
    </form>
  </BotDialogFrame>
}

const EMPTY_ROWS: BotShownRows = { talk: null, light: null, medium: null, hard: null }

/**
 * Where the new bot will run (#673), as About → Runs on says it: its computer (a picker once there are two or more, the
 * others greyed), then the model rows, Talk and Work (and each kind of work under Advanced), in the app's model picker.
 * An older service without rows has its single Model picker, by usage unless a model is picked.
 */
function NewBotRunsOn({ choices, model, onModel, rows, image, onImage, onPick, onOneWork }: {
  choices: BotRunsOnChoices
  model: string | null
  onModel: (model: string | null) => void
  rows: BotShownRows | null
  image: BotModelPick | null
  onImage: (image: BotModelPick | null) => void
  onPick: (keys: readonly BotModelSlotKey[], pick: BotModelPick) => void
  onOneWork: () => void
}) {
  const here = choices.computers.find((computer) => computer.id === choices.computer)
  return <div className="bot-new-runs-on" data-testid="bot-new-runs-on">
    <div className="bot-new-row">
      <span>Computer</span>
      {choices.computers.length > 1
        ? <BotComputerSelect ariaLabel="New bot's computer" title="A bot runs on the computer it is made on" choices={choices} />
        : <span className="bot-new-runs-on-computer" title="A bot runs on the computer it is made on. Another computer: More, Lives on.">{here?.name ?? 'This computer'}</span>}
    </div>
    {choices.providers
      ? <BotModelRows name="New bot" providers={choices.providers} unavailableProviders={choices.unavailableProviders}
        slots={rows ?? EMPTY_ROWS}
        {...(choices.imageProviders ? { image: { providers: choices.imageProviders, pick: image, ...(choices.imagesMissing ? { missing: choices.imagesMissing } : {}), onPick: onImage } } : {})}
        onPick={onPick} onOneWork={onOneWork} />
      : <div className="bot-new-row">
        <span>Model</span>
        <BotModelSelect ariaLabel="New bot's model" models={choices.models} value={model} onChange={onModel} />
      </div>}
  </div>
}

/** New bot wherever it is opened from: it stays mounted whichever pane shows. */
export function NewBotDialogHost() {
  const open = useBotsStore((s) => s.newBotOpen)
  return open ? <NewBotDialog /> : null
}
