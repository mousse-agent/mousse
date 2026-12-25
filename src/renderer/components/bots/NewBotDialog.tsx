import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Loader2 } from '../../lib/icons'
import { pickDistinctLook } from '../../../shared/bots/personal/look'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { BOT_MODEL_SLOT_KEYS, type BotModelPick, type BotModelSlotKey, type BotModelSlots } from '../../../shared/bots/personal/definition'
import type { BotRunsOnChoices, BotShownRows, BotsPersonalV2Result } from '../../../shared/bots/personal/methods'
import type { LlmProviderOption } from '../../../shared/settings'
import { isPinned } from '../../../shared/bots/personal/modelSlots'
import { NEW_BOT_HOST, botsClient, onNewBotConfirmed, useBotsStore, type NewBotSent, type NewBotStep } from '../../stores/botsStore'
import { useChatsStore } from '../../stores/chatsStore'
import { useAppStore } from '../../stores/appStore'
import { WizardSteps } from '../ui/WizardSteps'
import { ReportButton } from '../bugReports/ReportButton'
import { Modal } from '../ui/Modal'
import { BotComputerSelect, BotModelRows, NEW_BOT_MODEL_ROW, NEW_BOT_WORK_ROW, offeredListing, SAME_MODEL } from './BotRunsOn'
import { Select } from '../ui/Select'
import { BotLookPicker } from './face/BotLookPicker'
import { BOT_DEVICES_TIP, type BotDeviceAccess } from '../../../shared/bots/personal/deviceAccess'
import { BotDeviceSwitches, accessOf } from './BotDevices'
import { BotSandboxControls } from './BotSandboxSettings'
import { OWNER_NAME_MAX, ownerNameFieldDue } from '../../../shared/ownerAddress'
import { claimOwnerNameField, ownerNameRefusal, saveSetupOwnerName, useOwnerAddress } from '../../lib/ownerAddress'
import { awaitsFirstCheck, DEVICE_SCOPE, useProviderSnapshots } from '../../lib/providerSnapshots'
import { openConnectAi } from '../../lib/settingsNavigation'
import { useExtensionsStore } from '../../stores/extensionsStore'
import { Check } from '../../lib/icons'
import { Puzzle } from '../extensions/extensionIcons'
import '../extensions/extensionPanels.css'
import '../../styles/chats.css'
import '../../styles/bots.css'

const STEPS = ['Look', 'What it does']
/** The Look step's face: larger than Change look's, with the tiles still eight to a row at this width. */
const LOOK_PREVIEW_SIZE = 150
const FOCUSABLE = 'input:not(:disabled), textarea:not(:disabled), button:not(:disabled), [tabindex="0"]'

/**
 * New bot (bot-ui §4.2) in the steps Add provider uses: Look (one the owner's other bots don't wear, already picked) and
 * What it does (an optional name, one sentence and the model, always shown), where Create bot opens its chat. The model
 * starts as the owner's last bot's, else one that is never billed by use (`suggested`); with only an API key it is left
 * for the owner to pick, and with no AI at all the row is Connect an AI, which comes back here. The rest has defaults and
 * sits under More options: a model of its own for its work, pictures, the sandbox, and which devices reach it (this
 * computer always, each other one only when turned on).
 * Where this computer has Full bot access on another computer, Lives on sits above the model (this computer by
 * default), as it decides which models there are: a bot made there lives there, with that computer's models and devices,
 * and this computer always reaches it. That computer stays picked while it is offline, leaves the list or does not answer: Create bot waits for it (#2746).
 * What the owner puts in, and the step, are the store's draft, so closing, a click beside the dialog or a remount never
 * loses them; once anything is put in, only Close or Escape closes the dialog. A refused create returns to the step
 * that can fix it. A create whose answer never came stays on its step as unconfirmed, through closing and opening
 * again, until it is confirmed: asked again by itself once its computer answers, or with Try again, always as it was
 * sent; Make a new request lets the draft change and go as a new request. From Automations it opens on What it does
 * with the automation's words and, once made, returns there with the bot picked (`onCreated`) instead.
 */
export function NewBotDialog({ initialDescription = '', onCreated, onClose }: { initialDescription?: string; onCreated?: (bot: BotSummary) => void; onClose?: () => void } = {}) {
  const bots = useBotsStore((s) => s.bots)
  const busy = useBotsStore((s) => s.busy)
  // Only an error about no bot is New bot's: another bot's stays in that bot's chat.
  const error = useBotsStore((s) => (s.errorBotId === null ? s.error : null))
  const draft = useBotsStore((s) => s.newBotDraft)
  // A create sent and not confirmed (#2746), and one set aside for a new request.
  const sent = useBotsStore((s) => s.newBotSent)
  const earlier = useBotsStore((s) => s.newBotEarlier)
  const { setNewBotDraft, setNewBotStep } = useBotsStore.getState()
  // Which New bot sends a create (#2746): App's own is one New bot however often it opens; each one opened for an
  // automation is its own, so a bot confirmed later goes back only to the automation it was made for.
  const [from] = useState(() => (onCreated ? `${NEW_BOT_HOST}:${crypto.randomUUID()}` : NEW_BOT_HOST))
  // Extensions to connect at once: ready ones installed in this profile, for a bot made on this computer.
  const installedExtensions = useExtensionsStore((s) => s.installed)
  const readyExtensions = installedExtensions.filter((summary) => summary.record.status === 'ready')
  const [pickedExtensions, setPickedExtensions] = useState<string[]>([])
  const toggleExtension = (extensionId: string) => setPickedExtensions((picked) =>
    picked.includes(extensionId) ? picked.filter((id) => id !== extensionId) : [...picked, extensionId])
  const created = useRef(onCreated)
  created.current = onCreated
  const made = useRef<string | null>(null)
  const finish = async (bot: BotSummary) => {
    if (made.current === bot.id) return
    made.current = bot.id
    if (created.current) created.current(bot)
    else await useChatsStore.getState().openBot(bot.id)
  }
  // A create this New bot sent and that was confirmed by asking again (Try again, or by itself once its computer
  // answers) opens as Create bot's would, while this New bot is open: closed or unmounted, the bot is only listed.
  const stopConfirmed = useRef<(() => void) | null>(null)
  useEffect(() => {
    const stop = onNewBotConfirmed(from, (bot) => { void finish(bot) })
    stopConfirmed.current = stop
    // Once per mount: `finish` reads only refs.
    return stop
  }, [from])
  const close = () => { stopConfirmed.current?.(); useBotsStore.getState().closeNewBot(); onClose?.() }
  // Opened from Automations: the automation's words become the draft's sentence, shown on its step, before the first
  // paint. While another create is on its way or unconfirmed, the draft is that create's; these words come in once it is
  // settled or set aside.
  const seeded = useRef<string | null>(null)
  const sending = useBotsStore((s) => s.newBotSending)
  const held = sent !== null || sending
  useLayoutEffect(() => {
    if (!initialDescription.trim() || seeded.current === initialDescription || held) return
    seeded.current = initialDescription
    setNewBotDraft({ description: initialDescription.slice(0, 500) })
    setNewBotStep('about')
  }, [initialDescription, held, setNewBotDraft, setNewBotStep])
  // Connect an AI: New bot steps aside, as it is, while Settings is open for it, then shows again over the page it was on.
  const { snapshots } = useProviderSnapshots(DEVICE_SCOPE)
  const settingsOpen = useAppStore((s) => s.settingsOpen)
  const [connecting, setConnecting] = useState<{ fromAutomations: boolean } | null>(null)
  const connectAi = () => {
    setConnecting({ fromAutomations: useAppStore.getState().scheduledOpen })
    openConnectAi(snapshots)
  }
  // What the owner changes on the steps, never while a create is on its way or unconfirmed: what was sent stays what
  // Try again sends, even from a menu left open.
  const editDraft = (change: Parameters<typeof setNewBotDraft>[0]) => {
    const state = useBotsStore.getState()
    if (!state.busy && !state.newBotSending && !state.newBotSent) setNewBotDraft(change)
  }
  // The first time it opens, a look is picked and kept with the draft.
  const [firstLook] = useState(() => pickDistinctLook(bots.map((bot) => bot.look)))
  const look = draft.look ?? firstLook
  useEffect(() => {
    if (!useBotsStore.getState().newBotDraft.look) useBotsStore.setState((state) => ({ newBotDraft: { ...state.newBotDraft, look: firstLook } }))
  }, [firstLook])
  // Lives on: the other computers where this computer has Full bot access. The one picked stays picked while it is
  // offline, leaves the list or does not answer (#2746): Create bot waits for it, and only the owner picks another.
  const livesOn = useBotsStore((s) => s.remoteComputers)
  const node = draft.node
  const target = node ? livesOn.find((computer) => computer.node === node) : undefined
  const lastHome = useRef<string | undefined>(undefined)
  if (target) lastHome.current = target.name
  const home = node ? target?.name ?? lastHome.current ?? 'The computer picked' : undefined
  const reachable = !node || Boolean(target && !target.offline)
  // Lives on is asked only while there is another computer to pick, or one is picked.
  const homes = Boolean(node) || livesOn.some((computer) => !computer.offline)
  // The computer picked as the reads below name it: its node, or '' for this computer.
  const here = node ?? ''
  // The computer picked whose models could not be read just now.
  const [unanswered, setUnanswered] = useState<string | null>(null)
  const [choices, setChoices] = useState<BotsPersonalV2Result<'bots.model.choices'>>()
  // The computer whose offer `choices` is (null: this one's), for the pickers: another's is shown as it lists it.
  const [choicesOf, setChoicesOf] = useState<string | null>(null)
  // The computer (this one too, as '') whose choices were read since it was last picked, went offline or was asked
  // again, a refused create among them: Create bot goes there only then. What was read before stays shown meanwhile.
  const [readFrom, setReadFrom] = useState<string | undefined>(undefined)
  // Each read of the choices, numbered: only the newest, for the computer still picked, is applied, whether it is the
  // read on picking, Try again, or the read after a refused create, and whatever order the answers come in.
  const choicesRead = useRef(0)
  const loadChoices = useCallback(() => {
    const read = ++choicesRead.current
    const live = () => read === choicesRead.current && useBotsStore.getState().newBotDraft.node === node
    setReadFrom(undefined)
    // A computer that is offline or gone is not asked; it is asked again once it is back.
    if (!reachable) return
    // Another computer's choices are its own: its models, and its devices.
    botsClient().modelChoices(node ?? undefined).then((next) => {
      if (!live()) return
      setUnanswered(null)
      setChoices(next)
      setChoicesOf(node)
      setReadFrom(node ?? '')
      // The rows start from the draft's, else the owner's last bot's picks; a pick no longer offered is empty again.
      useBotsStore.getState().seedNewBotRows(next.last, (pick) => Boolean(offeredListing(next.providers, pick)), next.suggested)
      // An image model no longer offered is Automatic again (#1088).
      const image = useBotsStore.getState().newBotDraft.image
      if (image && !offeredListing(next.imageProviders ?? [], image)) useBotsStore.setState((state) => ({ newBotDraft: { ...state.newBotDraft, image: null } }))
    }, () => {
      if (!live()) return
      // The computer did not answer: it stays picked, what it offered before stays shown, and Create bot waits until its
      // models are read again.
      setUnanswered(node ?? '')
    })
  }, [node, reachable])
  // Another computer picked, or this one going offline, leaves any read on its way unapplied.
  useEffect(() => { loadChoices(); return () => { choicesRead.current += 1 } }, [loadChoices])
  useEffect(() => {
    if (!connecting || settingsOpen) return
    setConnecting(null)
    const app = useAppStore.getState()
    if (connecting.fromAutomations && !app.usageOpen && !app.extensionsOpen) app.setScheduledOpen(true)
    loadChoices()
  }, [connecting, settingsOpen, loadChoices])
  // A refused create (a model gone there, say) reads the choices again, whichever way it was sent.
  const refusals = useBotsStore((s) => s.newBotRefusals)
  const seenRefusals = useRef(refusals)
  useEffect(() => {
    if (refusals === seenRefusals.current) return
    seenRefusals.current = refusals
    loadChoices()
  }, [refusals, loadChoices])
  // Create bot goes to the computer picked only once it is online and its own models were read since.
  const homeReady = reachable && readFrom === here
  const homeNote = homeReady ? null
    : node && !target ? `${home} no longer gives this computer Full control. Pick another computer to create the bot.`
      : target?.offline ? `${home} is offline. Create bot waits until it’s back, or pick another computer.`
        : unanswered === here ? (node ? `${home} didn’t answer. Create bot waits until it does, or pick another computer.` : 'This computer’s models couldn’t be read. Create bot waits until they are.') : null
  const pickHome = (next: string | null) => {
    const state = useBotsStore.getState()
    if (next === node || state.busy || state.newBotSending || state.newBotSent) return
    setUnanswered(null)
    setReadFrom(undefined)
    setChoices(undefined)
    editDraft({ node: next, slots: null, image: null, devices: [], everyDevice: null })
  }

  // What should bots call you? (docs/plans/what-bots-call-you.md): on What it does, in the one window that claims it,
  // while no name is set and no bot asked yet, once per profile. Only for a bot sure to live on this computer (a bot on
  // another computer reads that computer's name): with another computer to pick under Lives on, it is not asked here, and never used up. A field this window holds comes back on any step (New bot closed and
  // opened again on More options), with the name the draft keeps, which Create saves.
  const profileId = useAppStore((s) => s.profileId)
  const owner = useOwnerAddress()
  const listed = useBotsStore((s) => s.loaded)
  const homeHere = listed && !livesOn.some((computer) => !computer.offline)
  const [claimedOn, setClaimedOn] = useState<string | null>(null)
  const askName = claimedOn === profileId && !node && owner?.name === null && !owner.invitation?.spentAt
  useEffect(() => {
    if (claimedOn === profileId || owner === undefined) return
    const due = draft.step === 'about' && homeHere && ownerNameFieldDue(owner ?? undefined, 'newBot')
    void claimOwnerNameField(profileId, 'newBot', due).then((claimed) => { if (claimed) setClaimedOn(profileId) })
  }, [claimedOn, profileId, draft.step, homeHere, owner])

  // Devices wherever the service can save the choice, with no other device yet too: the bot can be on the ones added
  // later. On another computer, this one (`caller` in its list) always reaches the bot, so it has no switch.
  const otherDevices = choices?.reachOnCreate ? (choices.devices ?? []).filter((device) => !device.caller) : []
  // Off, or as the owner's last new bot there, until it is switched here.
  const everyDevice = draft.everyDevice ?? choices?.lastEveryDevice === true
  const step = draft.step
  const last = step !== 'look'
  const described = draft.description.trim().length > 0
  // Create bot waits for Talk's model; Work runs on it unless it has its own (#673).
  const picked = isPinned(draft.slots?.talk)
  const canGo = !busy && (!last || (described && choices !== undefined && picked && homeReady))
  // Nothing here can answer for a bot. Another computer's models are set up there.
  const empty = choices !== undefined && choicesOf === null && choices.providers.length === 0
  // Just after Mousse starts, what is connected may not be checked yet: the choices are read again once it is.
  const checking = snapshots?.some((entry) => awaitsFirstCheck(entry.instanceId, snapshots)) ?? false
  const noAi = empty && !checking
  const wasChecking = useRef(checking)
  useEffect(() => {
    if (wasChecking.current && !checking && empty) loadChoices()
    wasChecking.current = checking
  }, [checking, empty, loadChoices])

  // Focus lands on the step's first control, also when the dialog opens.
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => { panel.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus() }, [step])

  // Unconfirmed, New bot stays on the step it was sent from, which says so: nothing on the others can change.
  const goTo = (next: NewBotStep) => { if (!busy && !sent) setNewBotStep(next) }
  const submit = async () => {
    // Read now, not from this render: a second click before the next render must not create again.
    const state = useBotsStore.getState()
    if (state.busy) return
    // Unconfirmed (#2746): only that request goes, as it was sent; the New bot it was sent from is handed the bot.
    if (state.newBotSent) { void state.retryCreate(); return }
    const description = state.newBotDraft.description.trim()
    if (!description) return
    // Send only to the selected computer, once it is online and its choices have been read.
    const dest = state.newBotDraft.node
    if (choices === undefined || dest !== node || !homeReady || (dest && !state.remoteComputers.some((computer) => computer.node === dest && !computer.offline))) return
    const name = state.newBotDraft.name.trim()
    const drafted = state.newBotDraft.slots
    if (!drafted || !isPinned(drafted.talk)) return
    // The Images row (#1088) only to a service that offers it.
    const image = choices.imageProviders ? state.newBotDraft.image : null
    // Devices only to a service that takes it (an older one refuses the key): every device, or this computer plus the
    // devices turned on that are still offered.
    const offered = new Set(otherDevices.map((device) => device.node))
    const access: BotDeviceAccess | null = !choices.reachOnCreate ? null
      : (state.newBotDraft.everyDevice ?? choices.lastEveryDevice === true) ? { mode: 'every_device' }
        : accessOf(state.newBotDraft.devices.filter((node) => offered.has(node)))
    // The Sandbox step, only to a service that takes it.
    const sandbox = choices?.sandboxOnCreate ? state.newBotDraft.sandbox : null
    // The name first, so the new bot's greeting already uses it, and only while the field shows: the service saves it
    // only while no name is set, so a name saved since stays. The bot is made whether or not it was saved; a name not
    // saved (refused, or a name set elsewhere meanwhile) is said in the new chat.
    const ownerName = askName ? state.newBotDraft.ownerName.trim() : ''
    let nameNotSaved: string | undefined
    if (ownerName) await saveSetupOwnerName(ownerName).then((saved) => { if (!saved) nameNotSaved = '' }, (failure: unknown) => {
      const refused = ownerNameRefusal(failure)
      nameNotSaved = refused ? `: ${refused}` : ''
    })
    const ready = new Set(useExtensionsStore.getState().installed.filter((summary) => summary.record.status === 'ready').map((summary) => summary.record.extensionId))
    const extensions = dest ? [] : pickedExtensions.filter((id) => ready.has(id))
    const bot = await state.create({ look: state.newBotDraft.look ?? look, description, ...(name ? { name } : {}), ...(extensions.length ? { extensions } : {}), slots: drafted, ...(image ? { image } : {}), ...(access ? { access } : {}), ...(sandbox ? { sandbox } : {}), ...(dest ? { node: dest } : {}) }, from)
    // Refused because a pick is gone: the store returns to its row, and the choices are read again (`newBotRefusals`).
    if (bot) await finish(bot)
    if (bot && nameNotSaved !== undefined) useBotsStore.setState({ error: `What bots call you wasn't saved${nameNotSaved}. Set it in Settings → General.`, errorBotId: bot.id })
  }
  // Unconfirmed, Try again (and Ctrl+Enter) asks again from any step: nothing on the steps changes what it sends.
  const primary = () => {
    if (step === 'look' && !sent) goTo('about')
    else if (!sent && !described) panel.current?.querySelector<HTMLElement>('#bot-new-text')?.focus()
    else void submit()
  }
  // The rows' choices, disabled until they are read and while a create is on its way, which also closes a menu left open.
  const modelRows = {
    name: 'New bot', providers: choices?.providers ?? [], unavailableProviders: choices?.unavailableProviders, slots: draft.slots ?? EMPTY_ROWS, disabled: busy || !choices,
    ...(choicesOf ? { offeredBy: choicesOf } : {}),
    onPick: (row: BotModelSlotKey, pick: BotModelPick | null) => editDraft({ slots: { ...(draft.slots ?? EMPTY_ROWS), [row]: pick } })
  }
  if (connecting) return null

  return <Modal open title="New bot" className="chat-dialog bot-dialog new-bot-dialog" onClose={() => { if (!busy) close() }} closeDisabled={busy}>
    <form className="bot-new-form" aria-busy={busy} onSubmit={(event) => { event.preventDefault(); primary() }}
      onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); primary() } }}>
      {!sent && <WizardSteps steps={STEPS} current={last ? 1 : 0} disabled={busy} onStep={(next) => goTo(next ? 'about' : 'look')} />}
      {/* Unconfirmed: what was sent, which is what Try again sends, read from the request itself, not the draft or the
          choices read since; the steps come back after Make a new request. */}
      {sent ? <div ref={panel} className="bot-new-step" data-step="sent"><NewBotSentSummary sent={sent} {...(choices?.providers && choicesOf === (sent.input.node ?? null) ? { providers: choices.providers } : {})} /></div>
      : <div ref={panel} className="bot-new-step" data-step={step}>
        {step === 'look' && <BotLookPicker look={look} previewSize={LOOK_PREVIEW_SIZE} onChange={(next) => editDraft({ look: next })} existingLooks={bots.map((bot) => bot.look)} />}
        {step === 'about' && <>
          <label className="bot-new-label" htmlFor="bot-new-name">Name</label>
          <input id="bot-new-name" className="bot-new-name" maxLength={60} value={draft.name} placeholder="Optional. Leave it empty and the bot names itself." onChange={(event) => editDraft({ name: event.target.value })} />
          <label className="bot-new-label" htmlFor="bot-new-text">What should it do?</label>
          <textarea id="bot-new-text" className="bot-new-text" maxLength={500} value={draft.description} placeholder="For example: every morning, tell me which emails need a reply."
            onChange={(event) => editDraft({ description: event.target.value })} />
          <div className="bot-new-runs-on bot-new-model" data-testid="bot-new-model">
            {homes && <div className="bot-new-row">
              <span title="The computer that keeps the bot and does its work">Lives on</span>
              <Select ariaLabel="Computer the new bot lives on" size="small" value={node ?? ''} disabled={busy} onChange={(value) => pickHome(value || null)}
                title="Other computers show here where this computer has Full control"
                options={[{ value: '', label: 'This computer' }, ...livesOn.map((computer) => ({ value: computer.node, label: computer.offline ? `${computer.name} · offline` : computer.name, ...(computer.offline ? { disabled: true } : {}) })),
                  // The computer picked stays shown when it leaves the list.
                  ...(node && !target ? [{ value: node, label: `${home} · no access`, disabled: true }] : [])]} />
            </div>}
            {(!noAi || Boolean(choices.unavailableProviders?.length)) && <BotModelRows {...modelRows} rows={NEW_BOT_MODEL_ROW} />}
            {noAi && <div className="bot-new-row"><span>{choices.unavailableProviders?.length ? '' : 'Model'}</span><button type="button" className="bot-ghost-button" onClick={connectAi}>Connect an AI</button></div>}
          </div>
          {!node && readyExtensions.length > 0 && <>
            <span className="bot-new-label bot-new-label-gap" id="bot-new-extensions-label">Extensions</span>
            <div className="bot-new-extensions" role="group" aria-labelledby="bot-new-extensions-label">
              {readyExtensions.map(({ record }) => {
                const on = pickedExtensions.includes(record.extensionId)
                return <button key={record.extensionId} type="button" className="bot-new-extension-chip" aria-pressed={on} disabled={busy}
                  title={record.manifest.description ?? record.manifest.name} onClick={() => toggleExtension(record.extensionId)}>
                  {on ? <Check size={14} aria-hidden /> : <Puzzle size={14} aria-hidden />}{record.manifest.name}
                </button>
              })}
            </div>
          </>}
          {askName && <>
            <label className="bot-new-label bot-new-label-gap" htmlFor="bot-new-owner-name">What should bots call you?</label>
            <input id="bot-new-owner-name" className="bot-new-name" maxLength={OWNER_NAME_MAX} spellCheck={false} value={draft.ownerName}
              placeholder="Optional. Every bot will use this name." onChange={(event) => editDraft({ ownerName: event.target.value })} />
          </>}
        </>}
        {step === 'more' && <div className="bot-new-more" data-testid="bot-new-more">
          <div className="bot-new-runs-on" data-testid="bot-new-runs-on">
            {/* Computers this one can't make a bot on are listed greyed, with why. */}
            {choices && !homes && choices.computers.length > 1 && <div className="bot-new-row">
              <span>Computer</span>
              <BotComputerSelect ariaLabel="New bot's computer" title="A bot runs on the computer it is made on" choices={choices} />
            </div>}
            {choices && <BotModelRows {...modelRows} rows={NEW_BOT_WORK_ROW}
              {...(choices.imageProviders ? { image: { providers: choices.imageProviders, pick: draft.image, ...(choices.imagesMissing ? { missing: choices.imagesMissing } : {}), onPick: (image: BotModelPick | null) => editDraft({ image }) } } : {})} />}
          </div>
          {/* Sandbox and devices only where the bot's computer takes them on create: an older one refuses the keys. */}
          {choices?.sandboxOnCreate && <div className="bot-new-sandbox" data-testid="bot-new-sandbox">
            <p className="bot-new-label bot-new-label-gap">Sandbox{home ? ` on ${home}` : ''}</p>
            <BotSandboxControls value={draft.sandbox} busy={busy} onChange={(change) => editDraft({ sandbox: { ...draft.sandbox, ...change } })} />
          </div>}
          {choices?.reachOnCreate && <div className="bot-new-devices" data-testid="bot-new-devices">
            <p className="bot-new-label bot-new-label-gap" title={`${BOT_DEVICES_TIP} Change it later in About.`}>Devices that reach it</p>
            <BotDeviceSwitches name={draft.name.trim() || 'the new bot'} devices={otherDevices} chosen={draft.devices}
              every={everyDevice} onEvery={(on) => editDraft({ everyDevice: on })}
              onTick={(device, on) => editDraft({ devices: on ? [...draft.devices.filter((id) => id !== device), device] : draft.devices.filter((id) => id !== device) })}
              {...(home ? { home } : {})} />
          </div>}
        </div>}
      </div>}
      {/* Below the step, not in it: the Look step fills its height. */}
      <div className="bot-new-notes">
        {/* An unconfirmed create, said on every step, the last one too. */}
        {sent && <p className="bot-about-next" role="status" data-testid="bot-new-sent">{sentText(sent)}</p>}
        {sent?.lastError && <p role="alert" className="chat-error bot-new-error">{sent.lastError}</p>}
        {/* On the step with Create bot, where it matters. */}
        {!sent && earlier && last && <p className="bot-about-next" role="status">{earlier.where ? `The earlier request may still have made a bot on ${earlier.where}.` : 'The earlier request may still have made a bot.'}</p>}
        {/* Why Create bot waits. */}
        {!sent && homeNote && last && <p className="bot-about-next" role="status">
          {homeNote}
          {unanswered === here && reachable && <button type="button" className="bot-ghost-button" onClick={() => loadChoices()}>Try again</button>}
        </p>}
        {error && <p role="alert" className="chat-error bot-new-error">{error}</p>}
        {error && <ReportButton className="bot-new-report" error={{ title: 'New bot could not be created', message: error, surface: 'New bot dialog' }} />}
      </div>
      {sent ? <div className="bot-new-foot">
        <button type="button" className="bot-ghost-button" disabled={busy} onClick={() => useBotsStore.getState().createAnew()}
          title={`Change the bot or where it lives and send it as a new request. The first one may still have made a bot${sent.where ? ` on ${sent.where}` : ''}.`}>Make a new request</button>
        <button type="submit" className="chat-primary-button" disabled={busy} title="Asks again with the same request, so it won’t make a second bot">
          {busy ? <><Loader2 size={14} className="chat-spin" aria-hidden />Checking…</> : 'Try again'}
        </button>
      </div> : <div className="bot-new-foot">
        {step === 'about' && <button type="button" className="bot-new-more-button" disabled={busy} onClick={() => goTo('more')}>More options</button>}
        {last && <button type="button" className="bot-ghost-button" disabled={busy} onClick={() => goTo(step === 'more' ? 'about' : 'look')}>Back</button>}
        <button type="submit" className="chat-primary-button" disabled={!canGo} title={last ? (picked ? 'Change anything later by asking it' : noAi ? 'Connect an AI first' : 'Pick a model') : undefined}>
          {last ? (busy ? <><Loader2 size={14} className="chat-spin" aria-hidden />Creating…</> : 'Create bot') : 'Next'}
        </button>
      </div>}
    </form>
  </Modal>
}

const EMPTY_ROWS: BotShownRows = { talk: null, work: null }

/** An unconfirmed create (#2746) as New bot says it: it may already be made, and asking again never makes a second. */
function sentText(sent: NewBotSent): string {
  if (sent.phase === 'checking') return sent.where ? `Asking ${sent.where} about the new bot…` : 'Checking on the new bot…'
  const unknown = sent.where ? `${sent.where} didn’t confirm the new bot, so it may already be there.` : 'Mousse didn’t confirm the new bot, so it may already be made.'
  if (sent.phase === 'waiting') return `${unknown} Mousse asks again ${sent.where ? `once ${sent.where} answers` : 'in a moment'}.`
  return `${unknown} Try again asks with the same request, so it won’t make a second bot.`
}

/**
 * What an unconfirmed create sent (#2746), read only, from the request itself: what Try again sends, whatever the draft
 * or the computer's models say since. A model is named as the computer listed it when its choices are here, else by id.
 */
function NewBotSentSummary({ sent, providers }: { sent: NewBotSent; providers?: readonly LlmProviderOption[] }) {
  const { input } = sent
  const named = (pick: BotModelPick | null | undefined) => {
    if (!pick) return 'None'
    const model = (providers ? offeredListing(providers, pick) : undefined)?.models.find((entry) => entry.id === pick.model)
    return `${model?.label ?? pick.model}${pick.effort ? ` · ${pick.effort[0]!.toUpperCase()}${pick.effort.slice(1)}` : ''}`
  }
  const slots = input.slots
  const others = input.access?.mode === 'chosen' ? input.access.nodes.length : 0
  const more = others ? ` and ${others} other device${others === 1 ? '' : 's'}` : ''
  // Who reaches it: made on another computer, that computer and this one always (its `bots.create` keeps the caller),
  // then the devices ticked; made here, this computer and those, said only when Devices was sent.
  const reach = input.access?.mode === 'every_device' ? 'All my devices'
    : sent.where ? (others ? `${sent.where}, this computer${more}` : `${sent.where} and this computer`)
      : input.access ? (others ? `This computer${more}` : 'This computer only') : undefined
  const rows: Array<[string, string]> = [
    ['Name', input.name ?? 'It names itself'],
    ['What it does', input.description],
    ['Lives on', sent.where ?? 'This computer'],
    ...(slots
      ? [['Model', named(slots.talk)], ['Work', slots.work ? named(slots.work) : SAME_MODEL]] as Array<[string, string]>
      : []),
    ...(input.image ? [['Images', named(input.image)] as [string, string]] : []),
    ...(reach ? [['Devices', reach] as [string, string]] : []),
    ...(input.sandbox ? [['Sandbox', input.sandbox.sandbox === 'on' ? 'On' : 'Off'] as [string, string]] : [])
  ]
  return <dl className="bot-new-sent-summary" aria-label="What was sent">
    {rows.map(([term, value]) => <div key={term} className="bot-new-row"><dt>{term}</dt><dd title={value}>{value}</dd></div>)}
  </dl>
}

/** New bot wherever it is opened from: it stays mounted whichever pane shows. */
export function NewBotDialogHost() {
  const open = useBotsStore((s) => s.newBotOpen)
  return open ? <NewBotDialog /> : null
}
