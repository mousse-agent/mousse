import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GroupInfo } from '../../../shared/groups'
import type { ResponderCalls, ResponderModel } from '../../../shared/groupResponders'
import { wireBotLook, type KnownBotLook } from '../../../shared/bots/personal/look'
import type { LlmProviderOption } from '../../../shared/settings'
import { BookOpen, Bot, Palette, Pause, Play, Settings, ShieldCheck, Trash2, Wrench } from '../../lib/icons'
import { useBotsStore } from '../../stores/botsStore'
import { openBotSettings } from '../../stores/chatsStore'
import { useGroupPermissions, useGroupRead, useOffered } from '../../stores/groupPermissions'
import { offers, removableBots, useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { AboutPage, NavRow } from '../bots/AgentSettingsParts'
import { PromptEditor } from '../bots/BotPrompt'
import { BotModelRows, TALK_ROW } from '../bots/BotRunsOn'
import { BotFace } from '../bots/face/BotFace'
import { BotLookPicker } from '../bots/face/BotLookPicker'
import { Modal } from '../ui/Modal'
import { DetailsPanel } from './DetailsPanel'
import { GroupBotAccess, type BotPage } from './GroupBotSheet'
import { openBotSheet, useDetails } from './groupDetails'
import { useBotElsewhere } from './useBotElsewhere'
import { GroupBotTools } from './GroupBotTools'
import { RIGHTS_STATUS, STATES } from './GroupResponders'
import { RemoveFromGroup } from './GroupSettings'
import { groupBotLook } from './groupBotLooks'
import { sameNames } from './sameNames'
import { Who } from './GroupWho'
import { useBotSettings } from './useBotSettings'
import { INSTRUCTIONS_MAX, useGroupResponders, type GroupResponders } from './useGroupResponders'
import { useWhoCanUse } from './useWhoCanUse'

type GroupBot = GroupInfo['bots'][number]
type Listed = ResponderCalls['groups.responders.list'][1]

/** The models by provider entry. An older service lists them flat. */
function providersOf({ providers, models }: Listed): LlmProviderOption[] {
  if (providers) return providers
  const entries = new Map<string, LlmProviderOption>()
  for (const { instanceId, model, label } of models) {
    const entry = entries.get(instanceId) ?? { id: instanceId.split(':').at(-1)!, instanceId, label: label.split(' · ')[0]!, models: [] }
    entry.models.push({ id: model, label: label.split(' · ').slice(1).join(' · ') || label })
    entries.set(instanceId, entry)
  }
  return [...entries.values()]
}

/** What Can use says in the list: what is being saved first, then how much is given. */
function useAccessSummary(groupId: string, botId: string, offered: boolean): { text?: string; personal?: boolean } {
  const { value } = useGroupRead('groups.rights.read', offered ? { groupId, botId } : undefined)
  const pending = useGroupPermissions((s) => s.pendingRights.get(JSON.stringify([groupId, botId])))
  if (pending) return { text: RIGHTS_STATUS[pending.status].text, personal: value?.personal }
  if (!value) return {}
  if (value.canEdit && value.agreements.length) return { text: 'Needs your answer', personal: value.personal }
  const on = value.set === false ? 0 : value.abilities.filter((a) => !a.paused && (!value.canEdit || a.to.length)).length
  return { text: on ? `${on} on` : !value.canEdit ? 'Nothing yet' : value.personal ? 'Only you' : 'Nobody yet', personal: value.personal }
}

/** Read again each time the list comes back, so it has what was just saved. */
function AccessRow({ groupId, botId, onOpen }: { groupId: string; botId: string; onOpen: () => void }) {
  return <NavRow icon={ShieldCheck} hue={3} title="Can use" page="use" summary={useAccessSummary(groupId, botId, true).text} onOpen={onOpen} />
}

/** Only a personal bot has its owner's tools to give. */
function ToolsRow({ groupId, botId, onOpen }: { groupId: string; botId: string; onOpen: () => void }) {
  return useAccessSummary(groupId, botId, true).personal ? <NavRow icon={Wrench} hue={2} title="Tools" page="tools" onOpen={onOpen} /> : null
}

/** Why a bot of this person has nothing to set here, now or at all. */
function SetElsewhere({ groupId, botId, offered, elsewhere }: {
  groupId: string
  botId: string
  offered: boolean
  elsewhere: ReturnType<typeof useBotElsewhere>
}) {
  const { personal } = useAccessSummary(groupId, botId, offered)
  const { looking, failed, unchecked, reload } = elsewhere
  if (!personal && looking) return <p className="group-agent-note" role="status">Looking for the computer that runs it…</p>
  if (!personal && (failed || unchecked.length))
    return (
      <div className="group-agent-notice" role="alert">
        <p>Can’t find the computer that runs it now. {unchecked.map((c) => c.unavailable).join(' ')}</p>
        <button type="button" className="settings-btn" onClick={() => void reload()}>
          Try again
        </button>
      </div>
    )
  return (
    <p className="group-agent-note">
      {personal
        ? 'This is your own bot. Its model, instructions and memory are in its own Agent settings.'
        : 'Its model and instructions can be changed in its channel, on the computer that runs it.'}
    </p>
  )
}

function LookDialog({ look: from, saveLabel, locked, onSave, onClose }: {
  look: KnownBotLook
  saveLabel: string
  locked: boolean
  onSave: (look: string) => Promise<string | undefined>
  onClose: () => void
}) {
  const [look, setLook] = useState(from)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  return createPortal(
    <Modal open title="Change look" className="chat-dialog bot-dialog bot-look-dialog" closeDisabled={busy} onClose={() => { if (!busy) onClose() }}>
      <BotLookPicker look={look} onChange={setLook} />
      <p className="group-agent-note">Everyone in the Group sees it.</p>
      {error && <p role="alert" className="chat-error">{error}</p>}
      <div className="bot-new-foot">
        <button
          type="button"
          className="chat-primary-button"
          disabled={busy || locked || wireBotLook(look) === wireBotLook(from)}
          onClick={() => {
            setBusy(true)
            setError(undefined)
            void onSave(wireBotLook(look)).then((failed) => {
              setBusy(false)
              if (failed) setError(failed)
              else onClose()
            })
          }}
        >
          {saveLabel}
        </button>
      </div>
    </Modal>,
    document.body
  )
}

/**
 * Agent settings of one bot in a Group, beside the messages, made of the personal bots' own parts. Its model, instructions
 * and look are there only for its owner, also from another of their computers; who can use it, for whoever the Group lets
 * change that. Nothing of a personal bot is read or shown here: that one has its own Agent settings, which open from here.
 */
function AgentSettings({ view, bot, page }: { view: GroupView; bot: GroupBot; page?: BotPage }) {
  const { group, channel } = view
  const { groupId, myMemberId } = group
  const state = useGroupsStore()
  const local = useGroupResponders(view)
  const own = bot.ownerMemberId === myMemberId
  const here = own ? local.listed?.bots.find((one) => one.botId === bot.botId) : undefined
  /** Which bot of this person it is, where that one is on this computer. */
  const personal = local.listed?.personal?.find((one) => one.botId === bot.botId)
  const itself = personal?.mousseBotId
  /**
   * Its owner's tools are given to a personal bot in the channel it answers in, which this computer runs. #general lists every
   * bot of the Group, also those that answer elsewhere: there is nothing to give them there.
   */
  const tools = !!personal && personal.channelId === channel.channelId
  const elsewhere = useBotElsewhere(view, bot.botId, own && !!local.listed && !here && !itself, local)
  /** Of the computer that runs it: nothing of this one's models stands in for it. */
  const responders: GroupResponders = elsewhere.remote ?? local
  const { listed } = responders
  const mine = here ?? elsewhere.remote?.listed.bots[0]
  const others = useBotsStore((s) => s.remoteComputers.length > 0)
  const settings = useBotSettings(mine, responders)
  const { shown, locked, save } = settings
  const access = useOffered(groupId)('groups.rights.read')
  const use = useWhoCanUse(view, bot.botId)
  const mark = sameNames(group.bots.map((b) => ({ id: b.botId, name: b.name }))).get(bot.botId)
  /** Picked for a paused bot: saving turns it on again, so that is asked first. */
  const [picked, setPicked] = useState<ResponderModel>()
  const [refused, setRefused] = useState<string>()
  const [looking, setLooking] = useState(false)
  const [removing, setRemoving] = useState(false)
  const close = useRef(() => openBotSheet(undefined)).current
  const panel = useRef<HTMLElement>(null)

  // What is set here is of one channel and one account. Neither is changed under what is open.
  const at = useRef(channel.channelId)
  const account = useRef(listed?.account)
  account.current ??= listed?.account
  const moved = at.current !== channel.channelId || (!!listed && account.current !== listed.account)
  useEffect(() => {
    if (moved) close()
  }, [moved, close])
  const last = useRef(page)
  useEffect(() => {
    const from = last.current
    last.current = page
    if (from && !page) panel.current?.querySelector<HTMLElement>(`[data-about-page="${from}"]`)?.focus({ preventScroll: true })
  }, [page])
  if (moved) return null

  const go = (next?: BotPage) => openBotSheet({ groupId, botId: bot.botId, ...(next ? { page: next } : {}) })
  const paused = mine?.state === 'paused'
  const saveLabel = paused ? 'Save and resume' : 'Save'
  const look = groupBotLook({ botId: bot.botId, look: shown?.look ?? bot.look })
  const canRemove = offers(state, 'groups.bots', groupId) && removableBots(group).some((one) => one.botId === bot.botId)
  const draft = paused ? picked : undefined
  const talk = draft ?? (shown?.model ? { instanceId: shown.instanceId, model: shown.model } : null)
  const setModel = async (model: ResponderModel) => {
    setPicked(undefined)
    setRefused(await save(model))
  }
  const unconfirmed = settings.unconfirmed && (
    <div className="group-agent-notice" role="alert">
      <p>{settings.unconfirmed}</p>
      <button type="button" className="settings-btn" disabled={!responders.online || settings.saving} onClick={() => void save().then(setRefused)}>
        Try again
      </button>
    </div>
  )

  let body
  if (page === 'use' && access) body = <GroupBotAccess view={view} botId={bot.botId} onClose={() => go()} />
  else if (page === 'tools' && tools) body = <GroupBotTools view={view} bot={bot} onBack={() => go()} />
  else if (page === 'prompt' && shown)
    body = (
      <AboutPage id="prompt" title="Instructions" onBack={() => go()}>
        {unconfirmed}
        <PromptEditor
          name={bot.name}
          text={shown.instructions}
          max={INSTRUCTIONS_MAX}
          empty="No instructions yet."
          locked={locked || !shown.model}
          saveLabel={saveLabel}
          keep={JSON.stringify([groupId, bot.botId])}
          onSave={(instructions) => save({ instructions })}
        />
        <p className="group-agent-note">
          {!shown.model ? 'Pick a model first.' : 'Its answers can give these away, so leave out anything private.'}
        </p>
      </AboutPage>
    )
  else
    body = (
      <div className="bot-about-scroll">
        <header className="bot-about-head">
          <BotFace look={look} state={paused ? 'paused' : 'idle'} size={52} view="full" />
          <div className="bot-about-id">
            <h2 title={bot.name}>{bot.name}</h2>
            <p className="bot-about-doing" role="status">
              {settings.saving ? 'Saving…' : mine ? STATES[mine.state].text : <OwnerLine view={view} bot={bot} />}
              {mark && ` · ID ${mark}`}
            </p>
            {use && <p className="bot-about-doing" role="status">{use}</p>}
          </div>
          <div className="bot-about-actions">
            {mine && mine.state !== 'not_set_up' && (
              <button
                type="button"
                className="settings-icon-btn"
                title={paused ? 'Resume' : 'Pause'}
                aria-label={paused ? 'Resume' : 'Pause'}
                // Pausing is on the computer that runs it alone, so here it works offline, and stops a change on its way too.
                disabled={!!responders.busy || !!mine.computer?.offline || (paused && locked)}
                onClick={() => {
                  setPicked(undefined)
                  void (paused ? responders.resume(settings.latest ?? mine) : responders.pause(mine))
                }}
              >
                {paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
              </button>
            )}
            {canRemove && (
              <button
                type="button"
                className="settings-icon-btn danger"
                title="Remove from Group"
                aria-label="Remove from Group"
                disabled={state.busy || !state.online}
                onClick={() => {
                  useGroupsStore.setState({ error: null })
                  setRemoving(true)
                }}
              >
                <Trash2 size={15} aria-hidden />
              </button>
            )}
          </div>
        </header>
        {unconfirmed}
        {(refused || responders.alert) && <p className="group-agent-note" role="alert">{refused ?? responders.alert}</p>}
        {responders.failed === 'failed' && own && (
          <div className="group-agent-notice" role="alert">
            <p>Couldn’t check this bot.</p>
            <button type="button" className="settings-btn" onClick={() => void responders.reload()}>
              Try again
            </button>
          </div>
        )}
        {shown && listed && (
          <section className="bot-about-group" aria-labelledby="group-agent-model">
            <h3 id="group-agent-model">Model</h3>
            <div className="bot-about-models">
              <BotModelRows
                quiet
                {...(shown.computer ? { offeredBy: shown.computer.id } : {})}
                name={bot.name}
                rows={TALK_ROW}
                providers={providersOf(listed)}
                slots={{ talk, work: null }}
                disabled={locked}
                onPick={(_row, pick) => {
                  if (!pick) return
                  const model = { instanceId: pick.instanceId, model: pick.model }
                  setRefused(undefined)
                  if (paused) setPicked(model)
                  else void setModel(model)
                }}
              />
            </div>
            {(shown.computer || others) && (
              <div className="bot-about-line">
                <span>Computer</span>
                <span className="group-agent-value">{shown.computer?.name ?? 'This computer'}{shown.computer?.offline ? ' · offline' : ''}</span>
              </div>
            )}
            {!listed.models.length && <p className="group-agent-note">None of the models on {shown.computer?.name ?? 'this computer'} can answer in a Group.</p>}
            {draft && (
              <div className="group-agent-notice">
                <p>Saving turns {bot.name} on again.</p>
                <button type="button" className="settings-btn" onClick={() => setPicked(undefined)}>
                  Cancel
                </button>
                <button type="button" className="settings-btn" disabled={locked} onClick={() => void setModel(draft)}>
                  Save and resume
                </button>
              </div>
            )}
          </section>
        )}
        {listed && own && !mine && !itself && <SetElsewhere groupId={groupId} botId={bot.botId} offered={access} elsewhere={elsewhere} />}
        <nav className="bot-about-group bot-about-nav" aria-label={`${bot.name}'s settings`}>
          {shown && <NavRow icon={BookOpen} hue={5} title="Instructions" page="prompt" summary={shown.instructions ? undefined : 'None'} onOpen={() => go('prompt')} />}
          {itself && <NavRow icon={Settings} hue={4} title="Open its settings" leaves summary="Model, instructions, memory" onOpen={() => void openBotSettings(itself)} />}
          {access && <AccessRow groupId={groupId} botId={bot.botId} onOpen={() => go('use')} />}
          {access && tools && <ToolsRow groupId={groupId} botId={bot.botId} onOpen={() => go('tools')} />}
          {shown?.model && <NavRow icon={Palette} hue={1} title="Appearance" onOpen={() => setLooking(true)} />}
        </nav>
      </div>
    )

  return (
    <>
      <DetailsPanel label={`${bot.name}’s Agent settings`} tab="Agent settings" icon={Settings} panel={panel} {...(page ? { onBack: () => go() } : {})}>
        {body}
      </DetailsPanel>
      {looking && shown && (
        <LookDialog look={look} saveLabel={saveLabel} locked={locked} onSave={(next) => save({ look: next })} onClose={() => setLooking(false)} />
      )}
      {removing && (
        <RemoveFromGroup view={view} removal={{ kind: 'bot.remove', botId: bot.botId }} called={mark ? `${bot.name}, ID ${mark}` : bot.name} onClose={() => setRemoving(false)} />
      )}
    </>
  )
}

/** Whose bot it is. A press goes on to that person. */
function OwnerLine({ view: { group }, bot }: { view: GroupView; bot: GroupBot }) {
  const owner = group.members.find((m) => m.memberId === bot.ownerMemberId)
  if (!owner) return 'Group bot'
  return <Who id={owner.memberId} group={group}>{owner.memberId === group.myMemberId ? 'Your bot' : `${owner.name}’s bot`}</Who>
}

/** One that is in the Group no more, and is still named in its messages. */
function InactiveBot({ view, bot }: { view: GroupView; bot: GroupBot }) {
  return (
    <DetailsPanel label={`${bot.name}’s profile`} tab="Profile" icon={Bot}>
      <div className="bot-about-scroll">
        <header className="bot-about-head">
          <BotFace look={groupBotLook(bot)} state="idle" size={52} view="full" still />
          <div className="bot-about-id">
            <h2 title={bot.name}>{bot.name}</h2>
            <p className="bot-about-doing"><OwnerLine view={view} bot={bot} /></p>
            <p className="bot-about-doing">Inactive</p>
          </div>
        </header>
      </div>
    </DetailsPanel>
  )
}

/** The details of a bot: its Agent settings while it is active. They close when it is taken out of the Group meanwhile. */
function BotDetails({ view, bot, page }: { view: GroupView; bot: GroupBot; page?: BotPage }) {
  const [active] = useState(!bot.inactive)
  const gone = active && !!bot.inactive
  useEffect(() => {
    if (gone) openBotSheet(undefined)
  }, [gone])
  if (gone) return null
  return bot.inactive ? <InactiveBot view={view} bot={bot} /> : <AgentSettings view={view} bot={bot} page={page} />
}

export function GroupBotSettings({ view }: { view: GroupView }) {
  const at = useDetails(view)
  const here = at && 'botId' in at ? at : undefined
  const bot = here && view.group.bots.find((one) => one.botId === here.botId)
  const gone = !!here && !bot
  useEffect(() => {
    if (gone) openBotSheet(undefined)
  }, [gone])
  return here && bot ? <BotDetails key={bot.botId} view={view} bot={bot} page={here.page} /> : null
}
