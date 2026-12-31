import { useCallback, useMemo } from 'react'
import type { DictationSelection } from '../../shared/dictation'
import { localModelBytes, type LocalModelManifest, type LocalModelState } from '../../shared/localModels'
import { findLocalTtsModel } from '../../shared/readAloud'
import type { PhoneSpeechChoice, PhoneSpeechKind, PhoneSpeechOptions, PhoneSpeechProviderModel } from '../../shared/speechRelay'
import type { SpeechConnection } from '../../shared/speechProviders'
import { listsItsVoiceModels, speaks, type Voice, type VoiceModel } from '../../shared/voiceModels'
import { useDictationStore } from '../dictation/dictationStore'
import { THIS_COMPUTER_NAME, useComputers } from '../lib/computers'
import { isComputer, type Device } from '../lib/netDevices'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { currentSpeechPreferences, useSpeechPreferences, voiceFor, type PickedOnlineModel, type RemoteSpeechModel, type SpeechPreferences } from '../speech/speechPreferences'
import { goneText, speechNode, speechRoute } from '../speech/speechRoute'
import { askedKey, deleteModel, downloadModel, modelKey, placeKey, useComputerModels, useLocalModels, useModelStates, type ComputerAnswer } from './modelStates'
import { SPEECH_KINDS, type SpeechSelection } from './speechKinds'
import { modelsForVoiceAbility } from './onlineVoiceModels'
import { voiceAbility } from './voiceAbility'

/**
 * Every listening or speaking model a person can pick, by where it runs, and the one they picked. Picking a model picks
 * where it runs too; the saved choice stays the one older versions and phones know: a computer (`readAloudNode`,
 * `dictationNode`) with the model asked for there (`remoteModels`), or else this computer's own `selection`.
 */

/** One language of a model that comes as a download per language. */
export interface LanguagePack {
  id: string
  label: string
  language: string
  state: LocalModelState
}

export interface ModelRow {
  /** Unique over all places. */
  key: string
  node: string | null
  /** The computer or provider it runs on, as shown. */
  placeName: string
  model: PhoneSpeechChoice
  name: string
  /** The name saved with the choice. */
  label: string
  title?: string
  recommended?: true
  /** A click uses it now. */
  ready: boolean
  /** Its files: absent for an online model. */
  state?: LocalModelState
  bytes?: number
  languages?: { count: number; name?: string }
  /** Percent, English. */
  wrongWords?: number
  voices?: number
  maker?: string
  price?: number | 'varies'
  packs?: LanguagePack[]
  /** The provider's label, for an online model another computer is signed in to. */
  through?: string
  /** The server does not say what it does. */
  unsaid?: true
  /** The computer chose it itself, and takes no other model from here: choosing it asks for that choice. */
  own?: true
  /** The computer reads or listens with it itself, so it is not deleted from here. */
  theirs?: true
  /** Nothing can be done with it from here now. */
  blocked?: true
}

export interface ModelPlace {
  id: string
  name: string
  kind: 'here' | 'computer' | 'online'
  rows: ModelRow[]
  /** Why nothing here can be used now, or what is odd about it. */
  note?: string
  offline?: true
  /** Its models are still being read. */
  loading?: true
  /** How the last read of an online provider's own list went (`VoiceModel.list`). */
  list?: VoiceModel['list']
}

/** The choice in use, whether or not it can run now. */
export interface CurrentModel {
  key: string
  name: string
  placeName: string
  /** The id of its place, which may not be listed (any more). */
  place: string
  node: string | null
  /** The provider's label, for an online model another computer is signed in to. */
  through?: string
  /** Why it cannot be used now. */
  reason?: string
  row?: ModelRow
}

export interface SpeechComputer {
  node: string
  name: string
  online: boolean
}

/** The person's other computers, which can run speech for this one: also one that may do nothing here (`policy.blocked`), as that says nothing about what this one may do there. */
export function speechComputers(devices: readonly Device[]): SpeechComputer[] {
  return devices
    .filter((device) => !device.self && !device.revoked && isComputer(device))
    .map((device) => ({ node: device.node, name: device.name, online: device.state === 'open' }))
}

/** A model's name, and its maker where OpenRouter writes "Maker: Name (free)"; the price column says what is free. */
function splitMaker(providerId: string, label: string): { name: string; maker?: string } {
  const at = ['openrouter', 'speech-openrouter', 'speech-vercel'].includes(providerId) ? label.indexOf(': ') : -1
  return at > 0 ? { name: label.slice(at + 2).replace(/ \(free\)$/, ''), maker: label.slice(0, at) } : { name: label }
}

/** A saved choice's label, "Provider · Model", as the two names it was made of. */
export function namesOfSaved(selection: { providerId: string; label: string }): { name: string; placeName: string } {
  const at = selection.label.indexOf(' · ')
  const [placeName, label] = at > 0 ? [selection.label.slice(0, at), selection.label.slice(at + 3)] : [selection.providerId, selection.label]
  return { name: splitMaker(selection.providerId, label).name, placeName }
}

interface ComputerModel {
  id: string
  label: string
  bytes: number
  state: LocalModelState
}

const MISSING: LocalModelState = { status: 'not-downloaded' }

/** Of a model that comes per language, the one a click is about: in use, else there, else on its way, else the system's language. */
function packFor(packs: readonly ComputerModel[], used: string | undefined, system: string): ComputerModel {
  const wanted = (state: LocalModelState['status']) => packs.find((pack) => pack.state.status === state)
  return packs.find((pack) => pack.id === used) ?? wanted('downloaded') ?? wanted('downloading') ?? packs.find((pack) => pack.id.endsWith(`-${system}`)) ?? packs[0]!
}

/** The downloadable models of one computer. A model that comes per language is one row. `recommends`: it says which one to start with. */
export function computerRows(kind: PhoneSpeechKind, place: { node: string | null; name: string; recommends?: boolean }, models: readonly ComputerModel[], used: string | undefined, system = 'en'): ModelRow[] {
  const { manifests, recommended } = SPEECH_KINDS[kind]
  const manifestOf = (id: string): (LocalModelManifest & { voices?: readonly unknown[] }) | undefined => manifests.find((manifest) => manifest.id === id)
  const perLanguage = models.filter(({ id }) => findLocalTtsModel(id)?.runtime === 'pocket')
  const rows: ModelRow[] = []
  for (const model of models) {
    const packs = perLanguage.includes(model) ? perLanguage : []
    if (packs.length > 0 && packs[0] !== model) continue
    const shown = packs.length > 0 ? packFor(packs, used, system) : model
    const manifest = manifestOf(shown.id)
    rows.push({
      key: `${place.node ?? ''}|local:${packs.length > 0 ? 'pocket-tts' : model.id}`,
      node: place.node,
      placeName: place.name,
      model: { source: 'local', modelId: shown.id },
      name: packs.length > 0 ? 'Pocket TTS' : model.label,
      label: shown.label,
      ...(manifest ? { title: `${manifest.description}. ${manifest.license}` } : {}),
      ...((place.recommends ?? !place.node) && model.id === recommended ? { recommended: true as const } : {}),
      ready: shown.state.status === 'downloaded',
      state: shown.state,
      bytes: shown.bytes,
      languages: packs.length > 0 ? { count: packs.length } : manifest?.compare?.languages,
      wrongWords: manifest?.compare?.englishWer,
      voices: manifest?.voices?.length,
      ...(packs.length > 0 ? { packs: packs.map(({ id, label, state }) => ({ id, label, state, language: manifestOf(id)?.compare?.languages?.name ?? id })) } : {})
    })
  }
  return rows
}

/** The online models of the providers set up here. */
export function onlineRows(kind: PhoneSpeechKind, models: readonly VoiceModel[]): ModelRow[] {
  const { what } = SPEECH_KINDS[kind]
  return models.map((model) => ({
    key: `|${modelKey({ source: 'provider', providerId: model.providerId, modelId: model.modelId })}`,
    node: null,
    placeName: model.providerLabel,
    model: { source: 'provider', providerId: model.providerId, modelId: model.modelId },
    ...splitMaker(model.providerId, model.label),
    label: `${model.providerLabel} · ${model.label}`,
    ready: true,
    ...(what === 'speak' && model.can.speak?.voices.length ? { voices: model.can.speak.voices.length } : {}),
    ...(model.price?.[what] === undefined ? {} : { price: model.price[what] }),
    ...(model.unsaid ? { unsaid: true as const } : {})
  }))
}

/**
 * The online models another computer is signed in to. Those of a provider this computer has too are left out, but for one
 * that is `kept`; a server a person added is another one on every computer, though its id may be the same.
 */
function throughRows(computer: SpeechComputer, offer: PhoneSpeechOptions, here: ReadonlySet<string>, kept: (model: { providerId: string; modelId: string }) => boolean): ModelRow[] {
  const listed = [...offer.providers, ...(offer.onlyWhenPicked ?? [])]
  return listed
    .filter((model) => model.providerId.startsWith('local-') || !here.has(model.providerId) || kept(model))
    .map((model) => ({ ...offeredRow(computer.node, model), placeName: computer.name, through: model.providerLabel }))
}

/** An online model `node` offers, under its provider. */
const offeredRow = (node: string, { providerId, providerLabel, modelId, label }: PhoneSpeechProviderModel): ModelRow => ({
  key: `${node}|${modelKey({ source: 'provider', providerId, modelId })}`,
  node,
  placeName: providerLabel,
  model: { source: 'provider', providerId, modelId },
  ...splitMaker(providerId, label),
  label: `${providerLabel} · ${label}`,
  ready: true
})

/** Adds each online model to the place of its provider. */
function addOnlinePlaces(places: ModelPlace[], rows: readonly ModelRow[], listOf: (providerId: string) => VoiceModel['list']): void {
  for (const row of rows) {
    const { providerId } = row.model as { providerId: string }
    const id = `online:${providerId}`
    const place = places.find((entry) => entry.id === id)
    if (place) {
      place.rows.push(row)
      continue
    }
    const list = listOf(providerId)
    const note = listNote(row.placeName, list)
    places.push({ id, name: row.placeName, kind: 'online', rows: [row], ...(list ? { list } : {}), ...(note ? { note } : {}) })
  }
}

/** Why new models of a provider may be missing. */
function listNote(name: string, list: VoiceModel['list']): string | undefined {
  if (list === 'denied') return `${name} does not let this key list its models, so new ones do not show here.`
  if (list === 'failed') return `Could not read the models of ${name}. These are the ones known before.`
  return undefined
}

/** Why another computer's models cannot be used, or not all; undefined while it has yet to answer. */
export function computerNote(computer: SpeechComputer, answer: ComputerAnswer | undefined): string | undefined {
  const { name } = computer
  if (!computer.online) return `${name} is offline.`
  if (answer?.failed === 'closed') return `Mousse is not open on ${name}. Open it there to use its models.`
  if (answer?.failed) return `Could not read the models on ${name}. Trying again.`
  if (answer?.offer?.serveRemoteSpeech === false) return `${name} does not share its models. Turn it on there in Settings, Speech.`
  if (answer?.offer && !answer.offer.takesModel) return `${name} uses the model chosen there. Update Mousse there to pick another one here.`
  return undefined
}

export interface CatalogueInput {
  kind: PhoneSpeechKind
  computers: readonly SpeechComputer[]
  /** null until read. */
  online: readonly VoiceModel[] | null
  here: Record<string, LocalModelState> | undefined
  answers: Record<string, ComputerAnswer>
  asked: Record<string, LocalModelState>
  preferences: Pick<SpeechPreferences, 'readAloudNode' | 'dictationNode' | 'remoteModels' | 'pickedOnline' | 'gone' | 'names'>
  selection: SpeechSelection | null
  /** The system's language, for a model that comes per language. */
  system?: string
}

export interface Catalogue {
  places: ModelPlace[]
  current: CurrentModel | null
  /** What the menu offers: models that can be used now. */
  menu: ModelRow[]
}

const isUsed = (row: ModelRow, node: string | null, model: PhoneSpeechChoice): boolean =>
  row.node === node && (modelKey(row.model) === modelKey(model) || (model.source === 'local' && row.packs?.some((pack) => pack.id === model.modelId) === true))

export function buildCatalogue({ kind, computers, online, here, answers, asked, preferences, selection, system }: CatalogueInput): Catalogue {
  const { manifests } = SPEECH_KINDS[kind]
  const node = speechNode(kind, preferences, selection)
  const named = node ? preferences.remoteModels[node]?.[kind] : undefined
  const usedHere = !node && selection?.source === 'local' ? selection.modelId : undefined
  const places: ModelPlace[] = [
    {
      id: 'here',
      name: THIS_COMPUTER_NAME,
      kind: 'here',
      rows: computerRows(kind, { node: null, name: THIS_COMPUTER_NAME }, manifests.map((manifest) => ({ id: manifest.id, label: manifest.label, bytes: localModelBytes(manifest), state: here?.[manifest.id] ?? MISSING })), usedHere, system),
      ...(here ? {} : { loading: true as const })
    }
  ]
  const wasPicked = (at: string | null, model: { providerId: string; modelId: string }): boolean =>
    (preferences.pickedOnline[kind] ?? []).some((entry) => (entry.node ?? null) === at && entry.providerId === model.providerId && entry.modelId === model.modelId)
  const providersHere = new Set((online ?? []).map((model) => model.providerId))
  for (const computer of computers) {
    const answer = answers[placeKey(kind, computer.node)]
    const offer = computer.online ? answer?.offer : undefined
    const used = computer.node !== node ? undefined : named?.model ?? offer?.selection
    const rows = offer
      ? [
          ...computerRows(kind, computer, offer.local.map((model) => ({ ...model, state: asked[askedKey(kind, computer.node, model.id)] ?? model.state })), used?.source === 'local' ? used.modelId : undefined, system),
          ...throughRows(computer, offer, providersHere, (model) =>
            (used?.source === 'provider' && used.providerId === model.providerId && used.modelId === model.modelId) || wasPicked(computer.node, model)
          )
        ]
      : []
    const note = computerNote(computer, answer)
    const theirs = offer?.selection as PhoneSpeechChoice | null | undefined
    const listed = rows.map((row): ModelRow => ({
      ...row,
      ...(theirs && isUsed(row, computer.node, theirs) ? { theirs: true } : {}),
      // A computer that shares nothing, or takes no named model, still shows what it has.
      ...(note ? { ready: false, blocked: true } : {})
    }))
    // An older computer runs only its own choice, which is then the one model to pick.
    if (offer && !offer.takesModel && offer.serveRemoteSpeech !== false && offer.selection && theirs) {
      const at = listed.findIndex((row) => row.theirs)
      const own = at < 0 ? { key: `${computer.node}|${modelKey(theirs)}`, node: computer.node, placeName: computer.name, model: theirs, name: offer.selection.label, label: offer.selection.label } : listed[at]!
      listed.splice(Math.max(at, 0), at < 0 ? 0 : 1, { ...own, ready: true, own: true, theirs: true, blocked: undefined })
    }
    places.push({ id: computer.node, name: computer.name, kind: 'computer', rows: listed, ...(note ? { note } : {}), ...(computer.online ? {} : { offline: true }), ...(computer.online && !answer ? { loading: true } : {}) })
  }
  addOnlinePlaces(places, onlineRows(kind, online ?? []), (providerId) => online?.find((model) => model.providerId === providerId)?.list)

  const all = places.flatMap((place) => place.rows)
  const current = currentModel()
  const picked = (row: ModelRow): boolean => row.model.source === 'provider' && wasPicked(row.node, row.model)
  // A model of this computer kept while another one runs speech stays one click away, also when it is online.
  const kept = (row: ModelRow): boolean => selection !== null && isUsed(row, null, choiceOf(selection))
  return { places, current, menu: all.filter((row) => row.ready && (row.model.source === 'local' || row.own || row === current?.row || kept(row) || picked(row))) }

  function currentModel(): CurrentModel | null {
    if (node) {
      const computer = computers.find((entry) => entry.node === node)
      const answer = answers[placeKey(kind, node)]
      const offer = computer?.online ? answer?.offer : undefined
      const model = named?.model ?? offer?.selection
      const row = model ? all.find((entry) => isUsed(entry, node, model as PhoneSpeechChoice)) : undefined
      const placeName = computer?.name ?? preferences.names[node] ?? 'Unavailable computer'
      const saved = named?.model.source === 'provider' ? namesOfSaved({ providerId: named.model.providerId, label: named.label }) : undefined
      // A choice saved before its provider was kept with it has only the model's own name.
      const through = row ? row.through : named?.label.includes(' · ') ? saved?.placeName : undefined
      const name = named ? (row?.name ?? saved?.name ?? named.label) : (row?.name ?? offer?.selection?.label ?? 'Its own choice')
      const reason = !computer
        ? goneText(preferences.names[node])
        : named || answer?.failed || !computer.online || offer?.serveRemoteSpeech === false
          ? (computerNote(computer, answer) ?? (offer && named && !(row?.ready && row.model.source === 'provider') && !row?.packs?.some((pack) => pack.id === named.model.modelId && pack.state.status === 'downloaded') && row?.state?.status !== 'downloaded' ? `${name} is not ready on ${placeName}.` : undefined))
          : offer && !offer.selection
            ? `No model is chosen on ${placeName}.`
            : undefined
      return { key: row?.key ?? `${node}|${model ? modelKey(model as PhoneSpeechChoice) : 'own'}`, name, placeName, place: node, node, ...(through ? { through } : {}), ...(reason ? { reason } : {}), ...(row ? { row } : {}) }
    }
    if (!selection) return null
    const row = all.find((entry) => isUsed(entry, null, choiceOf(selection)))
    if (selection.source === 'local') {
      const state = here?.[selection.modelId]
      const reason = here && state?.status !== 'downloaded' ? (state?.status === 'downloading' ? 'Downloading.' : 'Not on this computer any more. Download it again or choose another model.') : undefined
      return { key: row?.key ?? `|${modelKey(choiceOf(selection))}`, name: row?.name ?? selection.label, placeName: THIS_COMPUTER_NAME, place: 'here', node: null, ...(reason ? { reason } : {}), ...(row ? { row } : {}) }
    }
    const saved = namesOfSaved(selection)
    const provider = places.find((place) => place.id === `online:${selection.providerId}`)
    const reason = row || !online ? undefined : provider ? notListedText(provider.name) : notConnectedText(saved.placeName)
    return { key: row?.key ?? `|${modelKey(choiceOf(selection))}`, name: row?.name ?? saved.name, placeName: row?.placeName ?? saved.placeName, place: `online:${selection.providerId}`, node: null, ...(reason ? { reason } : {}), ...(row ? { row } : {}) }
  }
}

const notConnectedText = (provider: string): string => `${provider} is not connected. Choose another model.`
const notListedText = (provider: string): string => `${provider} no longer lists this model. Choose another model.`

export interface TheirCatalogueInput {
  kind: PhoneSpeechKind
  computer: { node: string; name: string }
  offer: PhoneSpeechOptions | undefined
  asked: Record<string, LocalModelState>
  /** Its speech providers; undefined while they are not known, also when it is too old to say. */
  connections?: readonly SpeechConnection[]
  system?: string
}

/** The models another computer can use itself: its own and those of its providers, and the one it chose. */
export function buildTheirCatalogue({ kind, computer: { node, name }, offer, asked, connections, system }: TheirCatalogueInput): Catalogue {
  if (!offer) return { places: [{ id: node, name, kind: 'computer', rows: [], loading: true }], current: null, menu: [] }
  // Its own model is idle while another computer runs speech for it: choosing one makes it run its own again.
  const selection = offer.runsElsewhere ? null : (offer.selection as SpeechSelection | null)
  const chosen = selection && choiceOf(selection)
  const local = offer.local.map((model) => ({ ...model, state: asked[askedKey(kind, node, model.id)] ?? model.state }))
  const places: ModelPlace[] = [
    { id: node, name, kind: 'computer', rows: computerRows(kind, { node, name, recommends: true }, local, chosen?.source === 'local' ? chosen.modelId : undefined, system) }
  ]
  addOnlinePlaces(places, [...offer.providers, ...(offer.onlyWhenPicked ?? [])].map((model) => offeredRow(node, model)), (providerId) => connections?.find(({ id }) => id === providerId)?.list)
  const all = places.flatMap((place) => place.rows)
  const row = chosen ? all.find((entry) => isUsed(entry, node, chosen)) : undefined
  const picked = ({ model }: ModelRow): boolean => model.source === 'provider' && offer.picked?.some((entry) => entry.providerId === model.providerId && entry.modelId === model.modelId) === true
  return { places, current: currentModel(), menu: all.filter((entry) => entry.ready && (entry.model.source === 'local' || entry === row || picked(entry))) }

  function currentModel(): CurrentModel | null {
    if (!selection || !chosen) return null
    const key = row?.key ?? `${node}|${modelKey(chosen)}`
    if (selection.source === 'local') {
      const { status } = local.find(({ id }) => id === selection.modelId)?.state ?? MISSING
      const reason = status === 'downloaded' ? undefined : status === 'downloading' ? 'Downloading.' : `Not on ${name} any more. Download it again or choose another model.`
      return { key, name: row?.name ?? selection.label, placeName: name, place: node, node, ...(reason ? { reason } : {}), ...(row ? { row } : {}) }
    }
    const { providerId } = selection
    const saved = namesOfSaved(selection)
    // A person's own server is only listed there with the models it says can listen or speak.
    const gone = connections && !providerId.startsWith('local-') && !connections.some(({ id }) => id === providerId)
    const reason = row ? undefined : gone ? notConnectedText(saved.placeName) : `This model is not ready on ${name}. Choose another model.`
    return { key, name: row?.name ?? saved.name, placeName: row?.placeName ?? saved.placeName, place: `online:${providerId}`, node, ...(reason ? { reason } : {}), ...(row ? { row } : {}) }
  }
}

export const choiceOf = (selection: SpeechSelection): PhoneSpeechChoice =>
  selection.source === 'local' ? { source: 'local', modelId: selection.modelId } : { source: 'provider', providerId: selection.providerId, modelId: selection.modelId }

/** The catalogue of `kind`, read from this computer, its providers and the person's other computers while shown. */
export function useSpeechCatalogue(kind: PhoneSpeechKind, models: VoiceModel[] | null, browsing: boolean): Catalogue {
  const { devices } = useComputers()
  const computers = useMemo(() => speechComputers(devices), [devices])
  const online = useMemo(() => models && modelsForVoiceAbility(models, SPEECH_KINDS[kind].what), [kind, models])
  const preferences = useSpeechPreferences((state) => state.preferences)
  const dictation = useDictationStore((state) => state.selection)
  const readAloud = useReadAloudStore((state) => state.selection)
  const { here, computers: answers, asked } = useModelStates()
  useLocalModels(kind)
  // Keep the chosen computer's voice and availability current without contacting every peer.
  const selected = kind === 'dictation' ? preferences.dictationNode : preferences.readAloudNode
  useComputerModels(kind, computers.filter(({ node }) => browsing || node === selected)
    .map(({ node, online }) => ({ node, online, model: preferences.remoteModels[node]?.[kind]?.model })))
  return useMemo(
    () => buildCatalogue({ kind, computers, online, here: here[kind], answers, asked, preferences, selection: kind === 'dictation' ? dictation : readAloud, system: navigator.language.slice(0, 2) }),
    [kind, computers, online, here, answers, asked, preferences, dictation, readAloud]
  )
}

/** Saves `row` as the choice, with where it runs. */
function saveChoice(kind: PhoneSpeechKind, row: Pick<ModelRow, 'node' | 'model' | 'label' | 'own'>): void {
  const parts = SPEECH_KINDS[kind]
  const { remoteModels, dictationNode, readAloudNode } = currentSpeechPreferences()
  const store = useSpeechPreferences.getState()
  // The one in use until now stays in the menu too, also when it was picked before the menu kept them.
  const nodeBefore = kind === 'dictation' ? dictationNode : readAloudNode
  const before = nodeBefore ? remoteModels[nodeBefore]?.[kind]?.model : parts.selection()
  for (const [node, model] of [[nodeBefore, before], [row.node, row.model]] as const) {
    if (model?.source === 'provider') store.rememberOnline(kind, { providerId: model.providerId, modelId: model.modelId, ...(node ? { node } : {}) } satisfies PickedOnlineModel)
  }
  if (row.node) {
    const asked = remoteModels[row.node]?.[kind]
    if (row.own) store.setRemoteModel(row.node, kind, null)
    else if (!asked || modelKey(asked.model) !== modelKey(row.model)) store.setRemoteModel(row.node, kind, { model: row.model, label: row.label })
  } else {
    parts.select({ ...row.model, label: row.label } as DictationSelection)
  }
  parts.setNode(row.node)
}

/** Uses a model, closes the model window and goes on with what waited for one. */
export function chooseModel(kind: PhoneSpeechKind, row: Pick<ModelRow, 'node' | 'model' | 'label' | 'own'>): void {
  saveChoice(kind, row)
  SPEECH_KINDS[kind].chosen()
}

const nothingChosen = (kind: PhoneSpeechKind): boolean => {
  return speechRoute(kind, currentSpeechPreferences(), SPEECH_KINDS[kind].selection()) === null
}

/** What one click does: uses a model that is ready, and downloads one that is not; the first model ever is then used. */
export function pickRow(kind: PhoneSpeechKind, row: ModelRow): void {
  if (row.ready) return chooseModel(kind, row)
  if (row.blocked || row.model.source !== 'local' || !row.state || row.state.status === 'downloading' || row.state.status === 'downloaded') return
  void downloadModel(kind, row.node, row.model.modelId, row.bytes ?? 0).then((state) => {
    if (state.status !== 'downloaded' || !nothingChosen(kind)) return
    // The window stays open for someone who only looks around; it closes for a recording or a message that waits.
    saveChoice(kind, row)
    if (SPEECH_KINDS[kind].waiting()) SPEECH_KINDS[kind].chosen()
  })
}

/** Uses another language of a model that comes per language, downloaded first when it is not there. */
export async function switchLanguage(kind: PhoneSpeechKind, row: ModelRow, pack: LanguagePack): Promise<void> {
  if (await packReady(kind, row, pack, () => choiceNow(kind))) saveChoice(kind, { node: row.node, model: { source: 'local', modelId: pack.id }, label: pack.label })
}

/** Downloads a language when it is not there; whether it can be used now. Another model chosen meanwhile (`chosen`; undefined when that is not known) stays chosen. */
export async function packReady(kind: PhoneSpeechKind, row: ModelRow, pack: LanguagePack, chosen: () => string | Promise<string | undefined>): Promise<boolean> {
  if (pack.state.status === 'downloaded') return true
  const before = chosen()
  const state = await downloadModel(kind, row.node, pack.id, row.bytes ?? 0)
  if (state.status !== 'downloaded') return false
  const now = await chosen()
  return now !== undefined && now === (await before)
}

function choiceNow(kind: PhoneSpeechKind): string {
  const { dictationNode, readAloudNode, remoteModels } = currentSpeechPreferences()
  const node = kind === 'dictation' ? dictationNode : readAloudNode
  const model = node ? remoteModels[node]?.[kind]?.model : SPEECH_KINDS[kind].selection()
  return `${node ?? ''}|${model ? modelKey(choiceOf(model as SpeechSelection)) : ''}`
}

/** Whether `row` can be deleted: its files are there, and no other computer uses it itself. */
export const canDelete = (row: ModelRow): boolean =>
  row.model.source === 'local' && !row.blocked && !row.theirs && (row.packs ? row.packs.some((pack) => pack.state.status === 'downloaded') : row.state?.status === 'downloaded')

/** Deletes a model's files: of one that comes per language, every language that is there. */
export async function deleteRow(kind: PhoneSpeechKind, row: ModelRow): Promise<void> {
  const ids = row.packs ? row.packs.filter((pack) => pack.state.status === 'downloaded').map((pack) => pack.id) : [row.model.modelId]
  for (const id of ids) await deleteModel(kind, row.node, id)
}

/** The voices of a model of another computer: as that computer names them (`modelVoices`), else as they are known here. */
export function voicesThere(model: PhoneSpeechChoice, named: readonly string[] | undefined, labels?: readonly string[], saved?: string): readonly Voice[] {
  if (model.source === 'provider' && model.providerId === 'speech-elevenlabs') {
    const voices = (named ?? []).map((id, index) => ({ id, label: labels?.[index] || id }))
    return withSavedVoice(voices, saved)
  }
  // OpenRouter's list and a server's own are read by the computer that uses them, so only it can say.
  if (!named && model.source === 'provider' && listsItsVoiceModels(model.providerId)) return []
  const known = voiceAbility({ ...model, label: '' } as DictationSelection).speak?.voices ?? []
  if (!named) return known
  return speaks(named).speak!.voices.map((voice) => known.find((entry) => entry.id === voice.id) ?? voice)
}

function withSavedVoice(voices: readonly Voice[], saved?: string): readonly Voice[] {
  return saved && !voices.some(({ id }) => id === saved) ? [{ id: saved, label: saved }, ...voices] : voices
}

export interface VoiceChoice {
  voices: readonly Voice[]
  voice: string | undefined
  setVoice(voice: string): void
}

/** The voices of the speaking model in use, and the one it reads with; none for another computer's own choice. */
export function useVoiceChoice(): VoiceChoice {
  const preferences = useSpeechPreferences((state) => state.preferences)
  const selection = useReadAloudStore((state) => state.selection)
  const node = speechNode('readAloud', preferences, selection)
  const asked: RemoteSpeechModel | undefined = node ? preferences.remoteModels[node]?.readAloud : undefined
  const answer = useModelStates((state) => (node ? state.computers[placeKey('readAloud', node)] : undefined))
  const setVoice = useCallback((voice: string) => {
    const store = useSpeechPreferences.getState()
    if (node && asked) store.setRemoteModel(node, 'readAloud', { ...asked, voice })
    else if (!node && selection) store.setVoice(selection, voice)
  }, [node, asked, selection])
  if (!node) {
    const voices = selection ? voiceAbility(selection).speak?.voices ?? [] : []
    const voice = selection ? voiceFor(preferences, selection) : undefined
    const account = selection?.source === 'provider' && selection.providerId === 'speech-elevenlabs'
    return { voices: account ? withSavedVoice(voices, voice) : voices, voice, setVoice }
  }
  if (!asked) return { voices: [], voice: undefined, setVoice }
  const offer = answer?.offer?.takesModel && answer.model === modelKey(asked.model) ? answer.offer : undefined
  // Until that computer has said, the voice picked before is the only one to name.
  const voices = offer ? voicesThere(asked.model, offer.modelVoices, offer.modelVoiceLabels, asked.voice ?? offer.voice) : asked.voice ? [{ id: asked.voice, label: asked.voice }] : []
  return { voices, voice: voices.some((voice) => voice.id === asked.voice) ? asked.voice : offer?.voice, setVoice }
}
