import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { outdatedComputerName } from '../../../shared/bridge/computerErrors'
import { FOLDED_TARGETS, foldedInto, type FoldedTarget } from '../../../shared/harness/move'
import type { InstanceSnapshot } from '../../../shared/harness/status'
import type { AddOptionMethod, AddPreview, ComputerSignInState, HarnessDriverKind, InstanceConfigPatch, ProviderAddOption, ProviderOperationStarted, RegistryAgentView } from '../../../shared/harness/types'
import { Check } from '../../lib/icons'
import { ProviderIcon } from '../../lib/providerIcons'
import { llmProviderOf } from '../../lib/providerSnapshots'
import { providersApi, useProvidersComputer } from '../../lib/providersComputer'
import { Modal } from '../ui/Modal'
import { WizardSteps } from '../ui/WizardSteps'
import { Segmented, SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { BrowseButton, useAsyncAction } from './parts'
import { awaitsSignIn, commandLabel, DRIVER_INFO, isApiInstance, isMissing, nextInstanceLabel, parseArgs, parseEnvLines, registrySourceOf } from './providerView'
import { EndpointStep, LocalModelsStep } from './LocalModelsStep'
import { RegistryAgentList, RegistryConfirmStep } from './RegistryAgents'

type ConnectKind = 'subscription' | 'api_key' | 'cloud'
export type CodexSetup = 'managed' | 'existing'

/** The Codex setup's two choices, in the order shown; `description` is their tooltip. */
export const SETUP_INFO: Record<CodexSetup, { label: string; description: string }> = {
  existing: {
    label: 'Use my existing Codex setup',
    description: 'Your installed Codex, with your config.toml and terminal sign-in.'
  },
  managed: {
    label: 'Set up a separate Codex in Mousse',
    description: "Mousse downloads OpenAI's Codex (about 160 MB) and keeps its settings and ChatGPT sign-in apart from yours."
  }
}
const SETUP_ORDER: readonly CodexSetup[] = ['existing', 'managed']

/**
 * What an entry of `setup` is added with, but its executable: Add stores it, and the setup choice asks the computer
 * which settings file an entry with it reads (`providers.instances.addPreview`), so the file it names is the one used.
 */
export function setupConfig(choice: Extract<AddChoice, { kind: 'new' }>, setup: CodexSetup, label: string): InstanceConfigPatch {
  const own = DRIVER_INFO[choice.driver].label
  if (setup === 'managed') return { displayName: choice.another ? choice.label : own, setup: 'managed' }
  // Always the user's own home: an entry of this choice reads their config.toml, never a folder of its own. Once
  // their setup is added, the computer says so (`AddPreview.addedAs`) and the choice is offered as added.
  return { displayName: choice.another ? label : own, setup: 'existing', home: 'default' }
}

/**
 * Which settings file each setup would read on the computer the page shows, as that computer answered:
 * - `asking`: no answer yet; the row names nothing.
 * - `named`: the file of each setup the computer named, and the entry that already reads it (`addedAs`).
 * - `outdated`: that computer is too old to say; the row says to update Mousse there.
 * - `unknown`: the ask failed otherwise; the row names nothing.
 * Add works the same in every state.
 */
export type SetupFiles =
  | { kind: 'asking' }
  | { kind: 'named'; files: Partial<Record<CodexSetup, SetupFile>> }
  | { kind: 'outdated'; computer: string }
  | { kind: 'unknown' }

/** The state the computer's answers to the ask of each setup lead to. */
export function setupFilesFrom(results: readonly PromiseSettledResult<readonly [CodexSetup, AddPreview]>[]): SetupFiles {
  const files: Partial<Record<CodexSetup, SetupFile>> = {}
  let computer: string | undefined
  for (const result of results) {
    if (result.status === 'rejected') computer ??= outdatedComputerName(result.reason)
    else {
      const [setup, { settingsFile, addedAs }] = result.value
      if (settingsFile) files[setup] = { ...settingsFile, ...(addedAs ? { addedAs: addedAs.displayName } : {}) }
    }
  }
  if (computer) return { kind: 'outdated', computer }
  return Object.keys(files).length > 0 ? { kind: 'named', files } : { kind: 'unknown' }
}

function useSetupFiles(choice: Extract<AddChoice, { kind: 'new' }> | undefined, label: string): SetupFiles {
  const { node } = useProvidersComputer()
  // Everything the asks depend on: a new key is a new ask, and the answer to an old one is never shown.
  const key = choice?.setups ? `${node ?? ''}|${choice.key}|${choice.another ? 1 : 0}|${label}` : undefined
  const [answered, setAnswered] = useState<{ key: string; files: SetupFiles } | null>(null)
  useEffect(() => {
    if (!choice?.setups || !key) return
    let cancelled = false
    const api = providersApi(node)
    void Promise.allSettled(
      choice.setups.map(async (setup) => [setup, await api.instances.addPreview({ driver: choice.driver, config: setupConfig(choice, setup, label) })] as const)
    ).then((results) => { if (!cancelled) setAnswered({ key, files: setupFilesFrom(results) }) })
    return () => { cancelled = true }
    // The key names everything the asks depend on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return answered && answered.key === key ? answered.files : { kind: 'asking' }
}

/**
 * What the computer the page shows says of its own sign-in to each of `agents`, asked once while the dialog is open
 * (`agents` is empty while it is closed). The computer decides which agents have one: any other reads `unknown`.
 */
function useComputerSignIns(agents: readonly HarnessDriverKind[]) {
  const { api } = useProvidersComputer()
  const asked = useRef(new Map<HarnessDriverKind, Promise<ComputerSignInState>>())
  const [signedIn, setSignedIn] = useState<readonly HarnessDriverKind[]>([])
  const key = [...new Set(agents)].join(' ')
  useEffect(() => {
    if (!key) {
      asked.current = new Map()
      setSignedIn([])
      return
    }
    const answers = asked.current
    for (const driver of key.split(' ') as HarnessDriverKind[]) {
      if (answers.has(driver)) continue
      const answer = (async () => api.instances.computerSignIns({ driver }))().catch((): ComputerSignInState => 'unknown')
      answers.set(driver, answer)
      void answer.then((state) => { if (state === 'signed_in' && asked.current === answers) setSignedIn((known) => [...known, driver]) })
    }
    // The page is mounted again for another computer: `api` is the one it was mounted for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return { signedIn, answer: (driver: HarnessDriverKind) => asked.current.get(driver) ?? Promise.resolve<ComputerSignInState>('unknown') }
}

/**
 * The settings file a setup reads: `shared` when the user's terminal Codex reads it too, `addedAs` the name of the
 * entry that already reads it (that setup is added, so the choice is too).
 */
export type SetupFile = NonNullable<AddPreview['settingsFile']> & { addedAs?: string }

/** "Reads your config.toml", "Reads its own config.toml", and on another computer "… on Laptop"; the path is its tooltip. */
function readsLine(file: SetupFile, computer?: string): ReactNode {
  return <span title={file.path}>{`Reads ${file.shared ? 'your' : 'its own'} config.toml${computer ? ` on ${computer}` : ''}`}</span>
}

/** "Your Codex setup is added as Codex", the file it reads in the tooltip. */
function addedLine(file: SetupFile & { addedAs: string }): ReactNode {
  return <span title={file.path}>{`Your Codex setup is added as ${file.addedAs}`}</span>
}

/** How a model API connects with one of its Add option's methods. */
const CONNECT_KIND: Record<AddOptionMethod, ConnectKind> = { oauth: 'subscription', api_key: 'api_key', ambient: 'cloud' }

/**
 * A choice in the Provider step. An agent is added as a new instance: the first on the user's own
 * setup, a further one (where the agent allows it) as another account. A model API is one choice
 * from `providers.catalog.addOptions`, with its sign-in methods picked in the Sign-in method step.
 */
export type AddChoice =
  | {
      kind: 'new'
      key: string
      label: string
      iconId: string
      group: string
      driver: HarnessDriverKind
      existing?: InstanceSnapshot
      /** The setups it can be added with (`DriverInfo.setups`); the first is picked when the choice is. */
      setups?: CodexSetup[]
      /**
       * A further entry of an agent already added: another account, named `label` ("Antigravity 2"). Adding it starts
       * its sign-in at once; an agent with setups adds it as managed.
       */
      another?: boolean
      /**
       * `existing` was looked for and is not on this computer, so nothing is set up yet: this choice sets that entry up
       * (`setUp`), or, for an agent with setups, puts the one Mousse manages in its place (`replace`).
       */
      missing?: 'setUp' | 'replace'
      /**
       * `existing` is the agent's only entry and nobody signed in to it yet: the choice carries the agent's plain name
       * and its sign-in path signs in to that entry. Configure manually still adds another account (`label`).
       */
      signInFirst?: boolean
      /** The agent on a model API's key (`FOLDED_TARGETS`): Claude Code with an Anthropic API key. */
      target?: FoldedTarget
    }
  | { kind: 'api'; key: string; label: string; iconId: string; group: string; option: ProviderAddOption; methods: AddOptionMethod[] }
  /** An agent picked from the ACP registry, installed by Mousse as an entry of `driver`. */
  | { kind: 'registry'; key: string; label: string; iconId: string; group: string; driver: HarnessDriverKind }
  /** Model servers running on the computer (Ollama, LM Studio, ...), or one at an address: found when its step opens. */
  | { kind: 'local'; key: string; label: string; iconId: string; group: string }
  /** Any other hosted API that speaks OpenAI chat completions, at its base URL with its key. */
  | { kind: 'endpoint'; key: string; label: string; iconId: string; group: string }

/** The one Local models choice: always offered, since each server it connects is an entry of its own. */
const LOCAL_CHOICE: AddChoice = { kind: 'local', key: 'local', label: 'Local models', iconId: 'local', group: 'Local' }

const GROUP_ORDER = ['Agents', 'Subscriptions', 'API keys', 'Cloud credentials', 'Local']
const API_GROUP: Record<ConnectKind, string> = { subscription: 'Subscriptions', api_key: 'API keys', cloud: 'Cloud credentials' }

/** The OpenAI-compatible API choice: always offered, since each API it connects is an entry of its own. */
const ENDPOINT_CHOICE: AddChoice = { kind: 'endpoint', key: 'openai-compatible', label: 'OpenAI-compatible API', iconId: 'local', group: API_GROUP.api_key }
/** Methods in the order they are offered; the first decides the provider's group. */
const KIND_ORDER: ConnectKind[] = ['subscription', 'api_key', 'cloud']
const METHOD_LABEL: Record<ConnectKind, string> = { subscription: 'Sign in', api_key: 'API key', cloud: 'Cloud credentials' }


/** An agent entry that runs on a model API's key (`FOLDED_TARGETS`), not on the agent's own sign-in. */
export function onFoldedKey(snapshot: Pick<InstanceSnapshot, 'driver' | 'config'>): boolean {
  return Object.entries(FOLDED_TARGETS).some(([providerId, target]) => foldedInto(providerId) === snapshot.driver && snapshot.config?.loginMethod === target.loginMethod)
}

/**
 * What the dialog offers, from the device snapshots and the model APIs not added yet. `replaceable`: whether an entry
 * whose agent is missing can go when the one Mousse manages is added (nothing uses it).
 */
export function addChoices(snapshots: readonly InstanceSnapshot[], addOptions: readonly ProviderAddOption[], replaceable: (entry: InstanceSnapshot) => boolean = () => false): AddChoice[] {
  const choices: AddChoice[] = []
  for (const [driver, info] of Object.entries(DRIVER_INFO) as Array<[HarnessDriverKind, (typeof DRIVER_INFO)[HarnessDriverKind]]>) {
    if (info.family !== 'agent') continue
    // Every agent is an entry like any other: offered when there is none yet, or as another account.
    // An entry on a model API's key (`claude:api`) is not the agent's own setup.
    const existing = snapshots.find((snapshot) => snapshot.driver === driver && !onFoldedKey(snapshot))
    // A further entry is named "<Label> 2", "<Label> 3", ... (the first free number), and is another account.
    // One that is not on this computer is no account yet: it is set up itself, not joined by a second.
    const missing = !existing || info.customCommand || !isMissing(existing) ? undefined
      : !info.setups ? 'setUp' as const : !existing.install.canInstall && replaceable(existing) ? 'replace' as const : undefined
    const another = Boolean(existing && !info.customCommand && !missing)
    const signInFirst = another && Boolean(info.signInLabel) && awaitsSignIn(existing!) &&
      !snapshots.some((snapshot) => snapshot.driver === driver && snapshot !== existing && !onFoldedKey(snapshot))
    const label = info.addLabel ?? (another ? nextInstanceLabel(info.label, snapshots) : info.label)
    if (info.setups) {
      // The user's own Codex is added once, on their home: the computer says when it is (`AddPreview.addedAs`).
      choices.push({
        kind: 'new',
        key: `new:${driver}`,
        label,
        iconId: info.iconId,
        group: 'Agents',
        driver,
        existing,
        setups: ['managed', 'existing'],
        ...(another ? { another } : {}),
        ...(missing ? { missing } : {}),
        ...(signInFirst ? { signInFirst } : {})
      })
    } else if (!existing || info.multiInstance) {
      choices.push({
        kind: 'new',
        key: `new:${driver}`,
        label,
        iconId: info.iconId,
        group: 'Agents',
        driver,
        existing,
        ...(another ? { another } : {}),
        ...(missing ? { missing } : {}),
        ...(signInFirst ? { signInFirst } : {})
      })
    }
    // A registry agent is always a new entry, so this choice stays whatever is already added.
    if (info.registry) {
      choices.push({ kind: 'registry', key: `registry:${driver}`, label: info.registry.addLabel, iconId: info.iconId, group: 'Agents', driver })
    }
  }
  // A model API that runs as an agent on its key (Anthropic → Claude Code) is added as that entry,
  // with the key, under API keys; always a new entry with a home of its own.
  for (const [providerId, target] of Object.entries(FOLDED_TARGETS)) {
    const driver = foldedInto(providerId)
    if (!driver) continue
    choices.push({
      kind: 'new',
      key: `new:${driver}:${target.slug}`,
      label: target.displayName,
      iconId: providerId,
      group: API_GROUP.api_key,
      driver,
      // Its binary is the agent's: the user's own entry tells where it was found.
      existing: snapshots.find((snapshot) => snapshot.driver === driver && !onFoldedKey(snapshot)),
      target
    })
  }
  // Agents sign in through their own instance, so a provider one of them serves is not a model API
  // here. A model API that now runs as an agent (`FOLDED_INTO_AGENT`) is added as that agent only.
  const agentProviders = new Set(snapshots.filter((snapshot) => !isApiInstance(snapshot)).map(llmProviderOf))
  for (const option of addOptions) {
    if (option.added || !option.methods.length || agentProviders.has(option.id) || foldedInto(option.id)) continue
    // One entry per provider, under the group of its first method.
    const methods = [...option.methods].sort((a, b) => KIND_ORDER.indexOf(CONNECT_KIND[a]) - KIND_ORDER.indexOf(CONNECT_KIND[b]))
    choices.push({ kind: 'api', key: `api:${option.id}`, label: option.label, iconId: option.id, group: API_GROUP[CONNECT_KIND[methods[0]!]], option, methods })
  }
  choices.push(ENDPOINT_CHOICE, LOCAL_CHOICE)
  return choices
}

/** The name a choice is offered under. */
export function choiceName(choice: AddChoice): string {
  return choice.kind === 'new' && choice.signInFirst ? DRIVER_INFO[choice.driver].label : choice.label
}

/** The choice's tooltip: a model API's sign-in methods, an agent's one-line description. */
function choiceHint(choice: AddChoice): string | undefined {
  if (choice.kind === 'api') return choice.option.description
  if (choice.kind === 'registry') return DRIVER_INFO[choice.driver].registry?.description
  if (choice.kind === 'local') return 'Ollama, LM Studio and other model servers on this computer or your network'
  if (choice.kind === 'endpoint') return 'Any other API that speaks OpenAI chat completions, at its base URL with its key'
  return DRIVER_INFO[choice.driver].description
}

/**
 * The label of a choice's sign-in path, when it has one: an agent that signs in from Mousse (`signInLabel`), not one
 * on an API key or a command, and not one Mousse found missing with nothing to install; a model API with a browser
 * sign-in and no credential saved yet. Undefined: Configure manually is the only path.
 */
export function signInPathOf(choice: AddChoice): string | undefined {
  if (choice.kind === 'api') return choice.methods.includes('oauth') && !choice.option.hasSavedKey ? `Continue with ${choice.option.label}` : undefined
  if (choice.kind !== 'new' || choice.target) return undefined
  const info = DRIVER_INFO[choice.driver]
  if (!info.signInLabel || info.customCommand) return undefined
  const known = choice.existing
  const unrunnable = Boolean(known && (known.checkedAt || known.stale) && known.install.state === 'not_installed' && !known.install.canInstall)
  // A managed Codex is Mousse's own download: it never depends on the person's executable.
  return unrunnable && !choice.setups ? undefined : info.signInLabel
}

/** Names people know a model API by that its label does not say. */
const API_KNOWN_AS: Record<string, string> = { openai: 'ChatGPT', google: 'Gemini', 'google-vertex': 'Gemini' }

/** What finds a choice in the search: its name, what it says about itself, and the names people know it by. */
function searchText(choice: AddChoice): Array<string | undefined> {
  const info = choice.kind === 'new' ? DRIVER_INFO[choice.driver] : undefined
  return [choice.label, choice.key, choiceHint(choice), signInPathOf(choice), info?.knownAs, choice.kind === 'api' ? API_KNOWN_AS[choice.option.id] : undefined]
}

function matches(query: string, ...fields: Array<string | undefined>): boolean {
  const q = query.trim().toLowerCase()
  return !q || fields.some((field) => field?.toLowerCase().includes(q))
}

export interface AddProviderHandlers {
  /** Adds a new instance (its id from `slug` when given); resolves with its id. */
  add: (driver: HarnessDriverKind, config: InstanceConfigPatch, slug?: string) => Promise<string>
  /** Removes an entry the one just added took the place of. */
  remove: (instanceId: string) => Promise<void>
  /**
   * Adds a model API (`option.add`), then saves `apiKey` or runs its sign-in with `method`
   * (nothing when a credential is saved on this device already); resolves with the entry's id.
   */
  connectApi: (option: ProviderAddOption, method: AddOptionMethod, apiKey: string) => Promise<string>
  /**
   * Starts the sign-in of an entry just added, in the sign-in dialog. `unlessSignedIn`: checks the entry first and
   * starts nothing when it is signed in already (the person's own setup, signed in from their terminal). `after`: waits
   * for that install, and starts nothing when it fails, is cancelled, or the page was left meanwhile.
   */
  signIn: (instanceId: string, name: string, options?: { unlessSignedIn?: boolean; after?: ProviderOperationStarted }) => void
  /** Adds the entry of a local server already connected (`pi:<providerId>`) and turns it on; resolves with its id. */
  connectLocal: (providerId: string) => Promise<string>
}

/**
 * The Add provider dialog: Provider → Identity → Config (or Sign in). Identity names a new
 * instance; a second Claude Code instance is always another account, with a private home it
 * signs in to apart from the user's terminal.
 */
export function AddProviderDialog({
  open,
  snapshots,
  addOptions,
  replaceable,
  handlers,
  onClose,
  onFinished
}: {
  open: boolean
  snapshots: readonly InstanceSnapshot[]
  addOptions: readonly ProviderAddOption[]
  replaceable: (entry: InstanceSnapshot) => boolean
  handlers: AddProviderHandlers
  onClose: () => void
  /** The instance that was added or turned on; select it in the list. */
  onFinished: (instanceId: string) => void
}) {
  const { api, name: computerName } = useProvidersComputer()
  const [query, setQuery] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  /**
   * The choice as it was picked. Adding a model API makes it an entry, so the reloaded options no
   * longer offer it; the steps after the first keep showing it (a failed sign-in, a retry).
   */
  const [picked, setPicked] = useState<AddChoice | null>(null)
  const [step, setStep] = useState(0)
  const [label, setLabel] = useState('')
  const [method, setMethod] = useState('')
  const [setup, setSetup] = useState<CodexSetup>('managed')
  /** The registry step: its search, the agent picked for the confirm panel, and an entry already added. */
  const [registryQuery, setRegistryQuery] = useState('')
  const [registryAgent, setRegistryAgent] = useState<RegistryAgentView | null>(null)
  const registryAdded = useRef<{ agentId: string; version: string; instanceId: string } | null>(null)
  const { busy, error, setError, run } = useAsyncAction()
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (open && step === 0) searchRef.current?.focus()
  }, [open, step])
  useEffect(() => {
    if (open) return
    setQuery('')
    setSelectedKey(null)
    setPicked(null)
    setStep(0)
    setError(null)
    setRegistryQuery('')
    setRegistryAgent(null)
    registryAdded.current = null
  }, [open, setError])

  const choices = useMemo(() => addChoices(snapshots, addOptions, replaceable), [snapshots, addOptions, replaceable])
  const shown = choices.filter((choice) => matches(query, ...searchText(choice)))
  const groups = GROUP_ORDER.map((group) => ({
    group,
    items: shown.filter((choice) => choice.group === group).sort((a, b) => choiceName(a).localeCompare(choiceName(b), undefined, { sensitivity: 'base' }))
  })).filter((group) => group.items.length > 0)
  const selected = choices.find((choice) => choice.key === selectedKey) ?? (step > 0 && picked?.key === selectedKey ? picked : null)
  /** The sign-in method of a model API: the one chosen in its step, else its first. */
  const apiMethod = selected?.kind === 'api' ? (selected.methods.find((entry) => entry === method) ?? selected.methods[0]!) : undefined
  // Asked when the setup step opens: the computer says which config.toml each setup would read.
  const computer = useComputerSignIns(open ? choices.flatMap((choice) => (choice.kind === 'new' && !choice.target ? [choice.driver] : [])) : [])
  const setupFiles = useSetupFiles(open && step > 0 && selected?.kind === 'new' && selected.setups ? selected : undefined, label)

  const choose = (choice: AddChoice) => {
    setSelectedKey(choice.key)
    setPicked(choice)
    setError(null)
    setRegistryAgent(null)
    setMethod(choice.kind === 'api' ? choice.methods[0]! : '')
    if (choice.kind === 'new' && choice.setups) setSetup(choice.setups[0]!)
    if (choice.kind === 'new' && choice.target) {
      const base = choice.target.displayName
      setLabel(snapshots.some((snapshot) => snapshot.displayName.trim().toLowerCase() === base.toLowerCase()) ? nextInstanceLabel(base, snapshots) : base)
    } else if (choice.kind === 'new') {
      setLabel(choice.another ? choice.label : DRIVER_INFO[choice.driver].label)
    }
  }

  /**
   * The sign-in path: adds the agent with its defaults under its name and starts its sign-in, with no step in between.
   * The entry is always an account of its own, never this computer's sign-in (`addOnComputer`): an agent with setups is
   * added as managed (its own download, started now), any other with a home of its own, on the executable the first
   * entry was set to. An agent that is not on this computer is installed first, in its entry when it has one
   * (`setUpMissing`).
   */
  const addAndSignIn = async (choice: Extract<AddChoice, { kind: 'new' }>) => {
    const { instances } = api
    const name = choice.another ? choice.label : DRIVER_INFO[choice.driver].label
    const known = choice.existing
    if (choice.setups) {
      const instanceId = await handlers.add(choice.driver, setupConfig(choice, 'managed', name))
      // Mousse signs a managed entry in itself: the sign-in does not wait for the download.
      await instances.install(instanceId)
      if (choice.missing && known) await handlers.remove(known.instanceId)
      finish(instanceId)
      handlers.signIn(instanceId, name)
      return
    }
    if (choice.missing && known) return setUpMissing(known, name)
    const binaryPath = choice.another && known?.binary?.source === 'override' ? known.config?.binaryPath : undefined
    const instanceId = await handlers.add(choice.driver, { displayName: name, home: 'private', ...(binaryPath ? { binaryPath } : {}) })
    const install = binaryPath ? undefined : await installIfMissing(choice, instanceId)
    finish(instanceId)
    handlers.signIn(instanceId, name, install ? { after: install } : undefined)
  }

  /** The entry that runs on this computer's own sign-in to the agent, when there is one. */
  const onComputer = (choice: Extract<AddChoice, { kind: 'new' }>) =>
    snapshots.find((snapshot) => snapshot.driver === choice.driver && !onFoldedKey(snapshot) && snapshot.config?.home !== 'private')

  /** "Use this computer's sign-in": the agent on the person's own setup, in the entry that has it when it is signed out in Mousse. */
  const addOnComputer = (choice: Extract<AddChoice, { kind: 'new' }>) =>
    void run(`${choice.key}:computer`, async () => {
      const entry = onComputer(choice)
      if (entry) {
        if (!entry.enabled.device) await api.instances.setEnabled(entry.instanceId, true)
        finish(entry.instanceId)
        handlers.signIn(entry.instanceId, entry.displayName, { unlessSignedIn: true })
        return
      }
      finish(await handlers.add(choice.driver, choice.setups ? setupConfig(choice, 'existing', choice.label)
        : { displayName: choice.label, ...(DRIVER_INFO[choice.driver].multiInstance ? { home: 'default' as const } : {}) }))
    })

  /**
   * Sets up the entry of an agent that is not on this computer: installs it, or takes the executable chosen for it.
   * Its sign-in opens once that is done, never after a failed or cancelled install.
   */
  const setUpMissing = async (entry: InstanceSnapshot, name: string, binaryPath?: string) => {
    const { instances } = api
    const { instanceId } = entry
    if (!entry.enabled.device) await instances.setEnabled(instanceId, true)
    if (binaryPath) await instances.configure(instanceId, { binaryPath })
    const install = binaryPath ? undefined : await instances.install(instanceId)
    finish(instanceId)
    handlers.signIn(instanceId, name, { unlessSignedIn: true, ...(install ? { after: install } : {}) })
  }

  /**
   * Starts the install of an entry just added when its CLI is missing and Mousse can install it. An agent not added
   * before has not been looked for yet: the new entry is checked first. A failed check installs nothing; the
   * entry's editor still offers Install.
   */
  const installIfMissing = async (choice: Extract<AddChoice, { kind: 'new' }>, instanceId: string) => {
    const { instances } = api
    const known = choice.existing
    if (known && (known.checkedAt || known.stale)) {
      return known.install.state === 'not_installed' && known.install.canInstall ? instances.install(instanceId) : undefined
    }
    const checked = await instances.recheck(instanceId).catch(() => undefined)
    return checked?.install.state === 'not_installed' && checked.install.canInstall ? instances.install(instanceId) : undefined
  }

  /** A model API's sign-in path: its browser sign-in at once. When it fails, the Connect step shows why and retries. */
  const connectAndSignIn = (choice: Extract<AddChoice, { kind: 'api' }>) =>
    void run(choice.key, async () => {
      setMethod('oauth')
      try {
        finish(await handlers.connectApi(choice.option, 'oauth', ''))
      } catch (failure) {
        setStep(last)
        throw failure
      }
    })

  const signInStep = apiMethod !== undefined && CONNECT_KIND[apiMethod] === 'subscription'
  /** A middle step only when there is a real choice to make: the sign-in method of a model API. */
  const methodStep = selected?.kind === 'api' && selected.methods.length > 1
  const connects = selected?.kind === 'api' || selected?.kind === 'local' || selected?.kind === 'endpoint'
  const lastStep = signInStep ? 'Sign in' : connects ? 'Connect' : selected?.kind === 'registry' ? 'Agent' : 'Add'
  const steps = methodStep ? ['Provider', 'Sign-in method', lastStep] : ['Provider', lastStep]
  const last = steps.length - 1
  const summaries = [selected?.label ?? null, ...(methodStep && apiMethod ? [METHOD_LABEL[CONNECT_KIND[apiMethod]]] : []), null]

  const goTo = (next: number) => {
    setError(null)
    if (next > 0 && !selected) {
      setError('Choose a provider.')
      return
    }
    setStep(Math.max(0, Math.min(last, next)))
  }

  const finish = (instanceId: string) => {
    onFinished(instanceId)
    onClose()
  }

  /** Back from the registry's confirm panel returns to its list, not to the Provider step. */
  const inRegistryConfirm = step === last && selected?.kind === 'registry' && registryAgent !== null
  const back = () => {
    if (step === 0) return onClose()
    if (inRegistryConfirm) {
      setError(null)
      setRegistryAgent(null)
      return
    }
    goTo(step - 1)
  }

  /** Adds the registry agent (once, even when the install is retried), then starts its install. */
  const addRegistryAgent = (choice: Extract<AddChoice, { kind: 'registry' }>, agent: RegistryAgentView) =>
    void run(choice.key, async () => {
      const source = registrySourceOf(agent)
      if (!source) throw new Error(agent.unsupported ?? `Mousse cannot install ${agent.name} on this computer.`)
      const added = registryAdded.current
      const instanceId =
        added && added.agentId === agent.id && added.version === agent.version
          ? added.instanceId
          : await handlers.add(choice.driver, { displayName: agent.name, source })
      registryAdded.current = { agentId: agent.id, version: agent.version, instanceId }
      await api.instances.install(instanceId)
      finish(instanceId)
    })

  if (!open) return null

  /** On the first step, a provider that signs in from Mousse offers that as its primary path, beside Configure manually. */
  const signInPath = step === 0 && selected ? signInPathOf(selected) : null
  const startSignIn = (choice: AddChoice) => {
    if (choice.kind === 'api') return connectAndSignIn(choice)
    if (choice.kind !== 'new') return
    void run(choice.key, async () => {
      const entry = choice.signInFirst ? choice.existing : undefined
      // Signing in to an entry on this computer's setup would take the computer's sign-in when it has one.
      if (!entry || (entry.config?.home !== 'private' && (await computer.answer(choice.driver)) === 'signed_in')) return addAndSignIn(choice)
      finish(entry.instanceId)
      handlers.signIn(entry.instanceId, entry.displayName, { unlessSignedIn: true })
    })
  }
  /** This computer is signed in to the agent, and no entry uses that already. */
  const offersComputer = step === 0 && selected?.kind === 'new' && !selected.target && computer.signedIn.includes(selected.driver) &&
    (onComputer(selected)?.auth.state ?? 'signed_out') === 'signed_out'

  const footer = (
    <>
      <button type="button" className="btn" disabled={busy !== null} onClick={back}>
        {step === 0 ? 'Cancel' : 'Back'}
      </button>
      {signInPath && (
        <button type="button" className="btn" disabled={busy !== null} onClick={() => goTo(1)}>
          Configure manually
        </button>
      )}
      {/* Left of the main button, which so stays where it is when the computer's answer comes late. */}
      {offersComputer && (
        <button type="button" className="btn" disabled={busy !== null} onClick={() => addOnComputer(selected)}>
          Use this computer’s sign-in
        </button>
      )}
      {step < last && (
        <button type="button" className="btn btn-primary" disabled={!selected || busy !== null} onClick={() => (signInPath && selected ? startSignIn(selected) : goTo(step + 1))}>
          {!signInPath ? 'Next' : busy === selected?.key ? 'Signing in…' : signInPath}
        </button>
      )}
    </>
  )

  return (
    <Modal open title="Add provider" onClose={onClose} className="prov-wizard-overlay" footer={footer}>
      <div className="prov-wizard">
        <p className="prov-wizard-desc">Add an account or configure a provider on this device.</p>
        <WizardSteps steps={steps} current={step} summaries={summaries} disabled={busy !== null} onStep={goTo} />
        {error && step < last && <p className="prov-error">{error}</p>}

        {step === 0 && (
          <div className="prov-wizard-panel">
            <input
              ref={searchRef}
              className="settings-input prov-wizard-search"
              value={query}
              placeholder="Search providers"
              aria-label="Search providers"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
            />
            {groups.length === 0 && (
              <p className="settings-muted prov-empty">{query.trim() ? 'No matches' : 'Every provider is already added'}</p>
            )}
            {groups.map(({ group, items }) => (
              <div key={group} className="prov-choice-group">
                <div className="prov-choice-heading">{group}</div>
                <div className="prov-choice-grid" role="radiogroup" aria-label={group}>
                  {items.map((choice) => {
                    const checked = choice.key === selectedKey
                    return (
                      <button
                        key={choice.key}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        className={`prov-choice${checked ? ' is-checked' : ''}`}
                        title={choiceHint(choice)}
                        onClick={() => choose(choice)}
                        onDoubleClick={() => {
                          choose(choice)
                          if (signInPathOf(choice)) startSignIn(choice)
                          else setStep(1)
                        }}
                      >
                        <ProviderIcon providerId={choice.iconId} size={16} />
                        <span className="prov-choice-label">{choiceName(choice)}</span>
                        {checked && (
                          <span className="prov-choice-check" aria-hidden="true">
                            <Check size={12} />
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        {step === 1 && methodStep && selected?.kind === 'api' && apiMethod && (
          <div className="prov-wizard-panel">
            <SettingsGroup>
              <SettingsRow
                title="Sign-in method"
                description={selected.option.description && selected.option.description !== selected.option.label ? selected.option.description : undefined}
                control={
                  <Segmented
                    ariaLabel="Sign-in method"
                    value={apiMethod}
                    onChange={setMethod}
                    options={selected.methods.map((entry) => ({ value: entry, label: METHOD_LABEL[CONNECT_KIND[entry]] }))}
                  />
                }
              />
            </SettingsGroup>
          </div>
        )}

        {step === last && selected?.kind === 'new' && DRIVER_INFO[selected.driver].customCommand && (
          <div className="prov-wizard-panel">
            <SettingsGroup>
              <CustomCommandStep
                busy={busy === selected.key}
                disabled={busy !== null}
                error={error}
                onAdd={({ name, command, args, env }) =>
                  void run(selected.key, async () => {
                    finish(await handlers.add(selected.driver, { displayName: name, binaryPath: command, args, env }))
                  })
                }
              />
            </SettingsGroup>
          </div>
        )}

        {step === last && selected?.kind === 'registry' && (
          <div className="prov-wizard-panel">
            {registryAgent ? (
              <SettingsGroup>
                <RegistryConfirmStep
                  key={`${registryAgent.id}@${registryAgent.version}`}
                  agent={registryAgent}
                  busy={busy === selected.key}
                  disabled={busy !== null}
                  error={error}
                  onConfirm={() => addRegistryAgent(selected, registryAgent)}
                />
              </SettingsGroup>
            ) : (
              <RegistryAgentList
                query={registryQuery}
                onQuery={setRegistryQuery}
                selectedId={null}
                disabled={busy !== null}
                onSelect={(agent) => {
                  setError(null)
                  setRegistryAgent(agent)
                }}
              />
            )}
          </div>
        )}

        {step === last && selected?.kind === 'new' && selected.setups && (() => {
          // The user's own Codex setup, when the computer says an entry already reads it: offered as added, never again.
          const named = setupFiles.kind === 'named' ? setupFiles.files : undefined
          const existingAdded = named?.existing?.addedAs ? (named.existing as SetupFile & { addedAs: string }) : undefined
          const shown: CodexSetup = existingAdded && setup === 'existing' ? 'managed' : setup
          return (
          <div className="prov-wizard-panel">
            <SettingsGroup>
              {selected.setups.length > 1 && (
                <SettingsRow
                  title="Codex setup"
                  description={
                    setupFiles.kind === 'outdated' ? (
                      `Update Mousse on ${setupFiles.computer} to see which config.toml each reads.`
                    ) : named ? (
                      <>
                        {existingAdded && addedLine(existingAdded)}
                        {existingAdded && named[shown] && ' · '}
                        {named[shown] && readsLine(named[shown]!, computerName)}
                      </>
                    ) : undefined
                  }
                  control={
                    <Segmented
                      ariaLabel="Codex setup"
                      value={shown}
                      onChange={(value) => setSetup(value as CodexSetup)}
                      options={SETUP_ORDER.filter((value) => selected.setups!.includes(value)).map((value) => {
                        const added = value === 'existing' ? existingAdded : undefined
                        return {
                          value,
                          label: SETUP_INFO[value].label,
                          ...(added ? { disabled: true } : {}),
                          title: [added ? `Added as ${added.addedAs}` : SETUP_INFO[value].description, named?.[value] ? `Reads ${named[value]!.path}` : undefined].filter(Boolean).join('\n')
                        }
                      })}
                    />
                  }
                />
              )}
              {shown === 'managed' ? (
                <ManagedSetupStep
                  busy={busy === selected.key}
                  disabled={busy !== null}
                  error={error}
                  description={selected.setups.length > 1 ? undefined : SETUP_INFO.managed.description}
                  onAdd={() =>
                    selected.another || selected.missing ? void run(selected.key, () => addAndSignIn(selected)) : void run(selected.key, async () => {
                      const instanceId = await handlers.add(selected.driver, setupConfig(selected, 'managed', label))
                      // The download starts at once; it shows in the downloads indicator and the editor.
                      await api.instances.install(instanceId)
                      finish(instanceId)
                    })
                  }
                />
              ) : (
                <AgentConnectStep
                  choice={{ ...selected, existing: undefined }}
                  cliLabel="Codex"
                  busy={busy === selected.key}
                  disabled={busy !== null}
                  error={error}
                  onAdd={(binaryPath) =>
                    void run(selected.key, async () => {
                      const instanceId = await handlers.add(selected.driver, { ...setupConfig(selected, 'existing', label), ...(binaryPath ? { binaryPath } : {}) })
                      finish(instanceId)
                    })
                  }
                />
              )}
            </SettingsGroup>
          </div>
          )
        })()}

        {step === last && selected?.kind === 'new' && !selected.setups && !DRIVER_INFO[selected.driver].customCommand && (
          <div className="prov-wizard-panel">
            <SettingsGroup>
              {selected.kind === 'new' && selected.target && (
                <SettingsRow
                  title="API key"
                  description={`${DRIVER_INFO[selected.driver].label} runs on your API key, in a home of its own. Your own ${DRIVER_INFO[selected.driver].label} setup stays as it is. Paste the key after adding.`}
                />
              )}
              <AgentConnectStep
                choice={selected}
                cliLabel={selected.target ? DRIVER_INFO[selected.driver].label : undefined}
                busy={busy === selected.key}
                disabled={busy !== null}
                error={error}
                onAdd={(binaryPath) =>
                  void run(selected.key, async () => {
                    const target = selected.target
                    if (selected.missing && selected.existing) return setUpMissing(selected.existing, selected.label, binaryPath)
                    const config: InstanceConfigPatch = {
                      displayName: label.trim() || target?.displayName || DRIVER_INFO[selected.driver].label,
                      ...(binaryPath ? { binaryPath } : {})
                    }
                    if (target) {
                      // On the key, always in a home of its own (the gateway holds it to that too).
                      config.home = 'private'
                      config.loginMethod = target.loginMethod
                    } else if (DRIVER_INFO[selected.driver].multiInstance) {
                      // An account of its own: only "Use this computer's sign-in" adds one on the computer's.
                      config.home = 'private'
                    }
                    const instanceId = target ? await handlers.add(selected.driver, config, target.slug) : await handlers.add(selected.driver, config)
                    // A missing CLI Mousse can install starts installing at once; a chosen executable is used as is.
                    const install = binaryPath ? undefined : await installIfMissing(selected, instanceId)
                    finish(instanceId)
                    if (!DRIVER_INFO[selected.driver].multiInstance || target) return
                    const displayName = config.displayName ?? selected.label
                    // It signs in once its install completes, never after a failed or cancelled one.
                    handlers.signIn(instanceId, displayName, install ? { after: install } : undefined)
                  })
                }
              />
            </SettingsGroup>
          </div>
        )}

        {step === last && selected?.kind === 'local' && (
          <div className="prov-wizard-panel">
            <LocalModelsStep
              snapshots={snapshots}
              disabled={busy !== null}
              onConnected={async (providerId) => finish(await handlers.connectLocal(providerId))}
            />
          </div>
        )}

        {step === last && selected?.kind === 'endpoint' && (
          <div className="prov-wizard-panel">
            <EndpointStep disabled={busy !== null} onConnected={async (providerId) => finish(await handlers.connectLocal(providerId))} />
          </div>
        )}

        {step === last && selected?.kind === 'api' && apiMethod && (
          <div className="prov-wizard-panel">
            <SettingsGroup>
              <ConnectStep
                key={apiMethod}
                option={selected.option}
                method={apiMethod}
                busy={busy === selected.key}
                disabled={busy !== null}
                error={error}
                onConnect={(apiKey) =>
                  void run(selected.key, async () => {
                    finish(await handlers.connectApi(selected.option, apiMethod, apiKey))
                  })
                }
              />
            </SettingsGroup>
          </div>
        )}
      </div>
    </Modal>
  )
}

/**
 * The Add step of an agent: "Ready to add" when Mousse found the CLI, with a different executable
 * on request. When it was not found, the executable is required, unless Mousse can install the
 * agent: it then installs it right after adding.
 */
export function AgentConnectStep({
  choice,
  busy,
  disabled,
  error,
  cliLabel,
  onAdd
}: {
  choice: Extract<AddChoice, { kind: 'new' }>
  /** The CLI's name when the entry's label names something else ("Claude Code (API key)" runs Claude Code). */
  cliLabel?: string
  busy: boolean
  disabled: boolean
  error: string | null
  onAdd: (binaryPath?: string) => void
}) {
  const [path, setPath] = useState('')
  const [manual, setManual] = useState(false)
  const known = choice.existing
  const detected = known?.binary?.source === 'override' ? undefined : known?.binary?.path
  const checked = Boolean(known && (known.checkedAt || known.stale))
  const notFound = checked && known?.install.state === 'not_installed'
  // Mousse installs it after adding; otherwise nothing runs without an executable.
  const installsLater = notFound && known?.install.canInstall === true
  const missing = notFound && !installsLater
  // Most people never need the executable field: it shows only when nothing was found or on request.
  const showPath = missing || manual
  const version = known?.binary?.version
  const entered = path.trim()
  const canAdd = !disabled && (entered !== '' || !missing)
  const label = cliLabel ?? DRIVER_INFO[choice.driver].label
  const bundled = DRIVER_INFO[choice.driver].bundled === true
  const hint = DRIVER_INFO[choice.driver].executableHint
  const add = () => {
    if (canAdd) onAdd(entered || undefined)
  }
  const pathError = showPath ? error : null

  return (
    <>
      {!showPath && (
        <SettingsRow
          title="Ready to add"
          description={
            error ? (
              <span className="prov-error">{error}</span>
            ) : bundled ? (
              `${label} ships with Mousse. Sign in after adding.`
            ) : detected ? (
              `Mousse found ${label}${version ? ` ${version}` : ''} on this computer.`
            ) : installsLater ? (
              'Not on this computer yet. Mousse installs it after adding.'
            ) : (
              DRIVER_INFO[choice.driver].addHint ?? `Mousse uses the ${label} it finds on this computer.`
            )
          }
          control={
            <>
              {!bundled && (
                <button type="button" className="prov-link" disabled={disabled} title={hint} onClick={() => setManual(true)}>
                  {detected ? 'Use a different executable' : 'Choose an executable'}
                </button>
              )}
              <button type="button" className="settings-btn" autoFocus disabled={!canAdd} onClick={() => add()}>
                {busy ? 'Adding…' : 'Add'}
              </button>
            </>
          }
        />
      )}
      {showPath && (
        <SettingsRow
          title="Executable"
          description={
            pathError ? (
              <span className="prov-error">{pathError}</span>
            ) : busy && entered ? (
              'Checking the executable…'
            ) : missing ? (
              'Not found automatically. Choose the executable.'
            ) : installsLater ? (
              'Optional. Leave empty to install it after adding.'
            ) : (
              'Optional. Leave empty to use the one Mousse finds.'
            )
          }
          control={
            <>
              {!missing && (
                <button
                  type="button"
                  className="prov-link"
                  disabled={disabled}
                  onClick={() => {
                    setManual(false)
                    setPath('')
                  }}
                >
                  {detected ? 'Use the one Mousse found' : installsLater ? 'Install it instead' : 'Use the one Mousse finds'}
                </button>
              )}
              <input
                className="settings-input prov-mono prov-wide"
                value={path}
                autoFocus
                disabled={disabled}
                placeholder={detected ?? (hint ? `Path to ${hint}` : 'Path to the executable')}
                title={detected}
                aria-label={`${label} executable path`}
                aria-invalid={pathError ? true : undefined}
                aria-required={missing || undefined}
                spellCheck={false}
                onChange={(event) => setPath(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') add()
                }}
              />
              <BrowseButton title={`Choose the ${label} executable`} defaultPath={entered || detected} disabled={disabled} onPick={setPath} />
              <button type="button" className="settings-btn" disabled={!canAdd} onClick={() => add()}>
                {busy ? 'Adding…' : 'Add'}
              </button>
            </>
          }
        />
      )}
    </>
  )
}

/** The Add step of a Mousse-managed Codex: it is added, then its download starts. */
export function ManagedSetupStep({
  busy,
  disabled,
  error,
  description,
  onAdd
}: {
  busy: boolean
  disabled: boolean
  error: string | null
  description?: string
  onAdd: () => void
}) {
  return (
    <SettingsRow
      title="Ready to add"
      description={error ? <span className="prov-error">{error}</span> : (description ?? 'Mousse downloads Codex now. Continue with ChatGPT once it is installed.')}
      control={
        <button type="button" className="settings-btn" autoFocus disabled={disabled} onClick={onAdd}>
          {busy ? 'Adding…' : 'Add'}
        </button>
      }
    />
  )
}

/**
 * The Add step of an agent started from a command: the program (a path, or a name Mousse finds on
 * PATH; never run through a shell), its arguments and variables, and a name. Mousse checks that
 * the agent starts and answers ACP once it is added.
 */
export function CustomCommandStep({
  busy,
  disabled,
  error,
  onAdd
}: {
  busy: boolean
  disabled: boolean
  error: string | null
  onAdd: (input: { name: string; command: string; args: string[]; env: Record<string, string> }) => void
}) {
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [env, setEnv] = useState('')
  const [name, setName] = useState('')
  const entered = command.trim()
  const canAdd = !disabled && entered !== ''
  const add = () => {
    if (canAdd) onAdd({ name: name.trim() || commandLabel(entered) || 'ACP agent', command: entered, args: parseArgs(args), env: parseEnvLines(env) })
  }
  const submitOnEnter = (event: KeyboardEvent) => {
    if (event.key === 'Enter') add()
  }
  return (
    <>
      <SettingsRow
        title="Command"
        description={error ? <span className="prov-error">{error}</span> : 'The program that starts the agent in ACP mode: a full path, or a name on your PATH.'}
        control={
          <>
            <input
              className="settings-input prov-mono prov-wide"
              value={command}
              autoFocus
              disabled={disabled}
              placeholder="goose"
              aria-label="Command"
              aria-invalid={error ? true : undefined}
              aria-required
              spellCheck={false}
              onChange={(event) => setCommand(event.target.value)}
              onKeyDown={submitOnEnter}
            />
            <BrowseButton title="Choose the agent's program" defaultPath={entered || undefined} disabled={disabled} onPick={setCommand} />
          </>
        }
      />
      <SettingsRow
        title="Arguments"
        description="Passed as they are, without a shell. Quote an argument that contains spaces."
        control={
          <input
            className="settings-input prov-mono prov-wide"
            value={args}
            disabled={disabled}
            placeholder="agent stdio"
            aria-label="Arguments"
            spellCheck={false}
            onChange={(event) => setArgs(event.target.value)}
            onKeyDown={submitOnEnter}
          />
        }
      />
      <SettingsRow
        title="Variables"
        description="Optional. One NAME=value per line, set for this agent only."
        control={
          <textarea
            className="settings-input prov-mono prov-wide"
            value={env}
            rows={2}
            disabled={disabled}
            placeholder="NAME=value"
            aria-label="Variables"
            spellCheck={false}
            onChange={(event) => setEnv(event.target.value)}
          />
        }
      />
      <SettingsRow
        title="Name"
        description="Shown in the provider list and the model picker."
        control={
          <>
            <input
              className="settings-input"
              value={name}
              disabled={disabled}
              placeholder={commandLabel(entered) || 'ACP agent'}
              aria-label="Name"
              onChange={(event) => setName(event.target.value)}
              onKeyDown={submitOnEnter}
            />
            <button type="button" className="settings-btn" disabled={!canAdd} onClick={add}>
              {busy ? 'Adding…' : 'Add'}
            </button>
          </>
        }
      />
    </>
  )
}

/**
 * The one row under a chosen model API: what to enter or do, then the connect button. A credential
 * this profile saved already is used as it is; a pasted key replaces it.
 */
export function ConnectStep({
  option,
  method,
  busy,
  disabled,
  error,
  onConnect
}: {
  option: ProviderAddOption
  method: AddOptionMethod
  busy: boolean
  disabled: boolean
  error: string | null
  /** `apiKey` is the pasted key, or '' for a sign-in, a guided key or the saved credential. */
  onConnect: (apiKey: string) => void
}) {
  const [apiKey, setApiKey] = useState('')
  const kind = CONNECT_KIND[method]
  const keyField = kind === 'api_key' && !option.guidedKey
  const saved = option.hasSavedKey
  const connect = () => onConnect(keyField ? apiKey.trim() : '')

  const idle = saved && !(keyField && apiKey.trim()) ? 'Add' : kind === 'subscription' ? 'Sign in' : keyField || kind === 'cloud' ? 'Connect' : 'Set up'
  const action = (
    <button type="button" className="settings-btn" disabled={disabled} onClick={connect}>
      {busy ? 'Connecting…' : idle}
    </button>
  )
  const extra = option.description && option.description !== option.label ? option.description : undefined
  const savedNote = `${option.label} is already set up on this device. Add uses it.`
  const step: { title: string; description?: string } =
    kind === 'cloud'
      ? { title: 'Credentials', description: saved ? savedNote : option.ambientInfo?.instructions.join(' ') || undefined }
      : kind === 'subscription'
        ? { title: 'Sign-in', description: saved ? savedNote : extra }
        : keyField
          ? { title: 'API key', description: saved ? `A key for ${option.label} is saved on this device. Paste another to replace it.` : 'Leave blank for guided setup' }
          : { title: 'API key', description: saved ? savedNote : (extra ?? 'Guided setup') }

  return (
    <SettingsRow
      title={step.title}
      description={error ? <span className="prov-error">{error}</span> : step.description}
      control={
        keyField ? (
          <>
            <input
              className="settings-input"
              type="password"
              value={apiKey}
              autoFocus
              placeholder={saved ? 'Saved key' : `${option.label} key`}
              aria-label={`${option.label} API key`}
              onChange={(event) => setApiKey(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !disabled) connect()
              }}
            />
            {action}
          </>
        ) : (
          action
        )
      }
    />
  )
}
