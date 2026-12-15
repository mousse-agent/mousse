import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { create } from 'zustand'
import { accountEmail, describeStatus, type InstanceSnapshot } from '../../../shared/harness/status'
import type { ProviderAddOption } from '../../../shared/harness/types'
import type { Project } from '../../../shared/types'
import connectArt from '../../assets/onboarding/connect.webp'
import phoneArt from '../../assets/onboarding/phone.webp'
import projectArt from '../../assets/onboarding/project.webp'
import welcomeArt from '../../assets/onboarding/welcome.webp'
import { isThreadStarted } from '../../../shared/threadTitle'
import { runWithToast } from '../../lib/actionToast'
import { Check, ChevronLeft, ExternalLink, FolderOpen, GitFork, KeyRound, Laptop, Smartphone, X } from '../../lib/icons'
import { formatCountdown, secondsLeft } from '../../lib/plusSignIn'
import { profilePreferenceKey } from '../../lib/profilePreferences'
import { DEVICE_SCOPE, sortInstances, useProviderSnapshots, watchPendingSignIn, type ProviderSnapshotsView } from '../../lib/providerSnapshots'
import { ProviderIcon } from '../../lib/providerIcons'
import { openAddProvider, openSettingsSection } from '../../lib/settingsNavigation'
import { createAndSelectNoProjectThread, listProjectAndStartThread } from '../../lib/threadActions'
import { useAppStore } from '../../stores/appStore'
import { OWNER_NAME_MAX, ownerNameFieldDue } from '../../../shared/ownerAddress'
import { claimOwnerNameField, saveSetupOwnerName, useOwnerAddress } from '../../lib/ownerAddress'
import { mousseIdSignedIn, useMousseId, useMousseIdAvailable } from '../../stores/mousseIdStore'
import type { NetEngineStatus } from '../../../shared/netEngine/local'
import { EnginePlusGroup } from '../netEngine/EnginePlusGroup'
import { useEngineStatus } from '../netEngine/useEngineStatus'
import { MousseLogoOutline } from '../MousseLogoOutline'
import { SignInDialog } from '../providers/SignInDialog'
import { CommandBox } from '../providers/parts'
import { DRIVER_INFO, formatVersion, iconIdOf, isApiInstance } from '../providers/providerView'
import { shortPath } from '../newThreadPickerLogic'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { HiddenEmail } from '../ui/HiddenEmail'
import { Spinner } from '../ui/Spinner'
import { showToast } from '../ui/Toast'
import { WindowCaptionButtons } from '../WindowCaptionButtons'
import { BotWalkthrough } from './BotWalkthrough'
import '../../styles/settings.css'
import '../../styles/providers.css'
import './onboarding.css'

/** Finished or skipped, per profile, on this computer. */
const DONE_PREFERENCE = 'setup.done'

function setupDone(profileId: string): boolean {
  try {
    return localStorage.getItem(profilePreferenceKey(profileId, DONE_PREFERENCE)) === 'done'
  } catch {
    return false
  }
}

/** First-run setup: open, and the project picked in Pick a project. */
export const useOnboarding = create<{ open: boolean; projectId: string | null }>(() => ({
  open: false,
  projectId: null
}))

/**
 * First-run setup, over the whole window. It opens once per profile, on a fresh one: no projects, no
 * started threads, never finished or skipped.
 */
export function OnboardingHost() {
  const workspaceReady = useAppStore((state) => state.workspaceReady)
  const profileId = useAppStore((state) => state.profileId)
  const open = useOnboarding((state) => state.open)
  const decided = useRef<string | null>(null)
  useEffect(() => {
    if (!workspaceReady || !profileId || decided.current === profileId) return
    decided.current = profileId
    const { projects, threads } = useAppStore.getState()
    const fresh = !setupDone(profileId) && projects.length === 0 && !threads.some(isThreadStarted)
    useOnboarding.setState(fresh ? { open: true, projectId: null } : { open: false })
  }, [workspaceReady, profileId])
  return open ? <Onboarding key={profileId} /> : null
}

/** Skip leaves an untouched workspace alone. Start chatting can also open a No project thread. */
function finish(project: Project | undefined, startChat: boolean): void {
  const profileId = useAppStore.getState().profileId
  try {
    if (profileId) localStorage.setItem(profilePreferenceKey(profileId, DONE_PREFERENCE), 'done')
  } catch {
    // No storage: setup closes now and may show again on the next start.
  }
  useOnboarding.setState({ open: false })
  if (project) void runWithToast('start a thread', () => listProjectAndStartThread(project), { retry: true })
  else if (startChat) void runWithToast('start a thread', createAndSelectNoProjectThread, { retry: true })
}

const experiences = [
  { id: 'guided', label: 'I’m new to this', detail: 'Show me an example and help me get started.' },
  { id: 'intermediate', label: 'I use AI for questions and drafts', detail: 'Show me how to connect an account and work with files.' },
  { id: 'expert', label: 'I already use AI to work with files', detail: 'Show me the setup options on one page.' }
] as const
type Experience = typeof experiences[number]['id']
type Step = 'welcome' | 'example' | 'connect' | 'project' | 'phone' | 'quick'

function setupSteps(experience: Experience | undefined, phone: boolean): Step[] {
  switch (experience) {
    case 'guided': return ['welcome', 'example', 'connect', 'project']
    case 'intermediate': return phone ? ['welcome', 'connect', 'project', 'phone'] : ['welcome', 'connect', 'project']
    case 'expert': return ['welcome', 'quick']
    default: return ['welcome']
  }
}

/** The picture at the top of a page, in the README hero's clay style. */
const ART: Partial<Record<Step, string>> = {
  welcome: welcomeArt,
  connect: connectArt,
  project: projectArt,
  phone: phoneArt
}

function Onboarding() {
  const projectId = useOnboarding((state) => state.projectId)
  const project = useAppStore((state) => state.projects.find((entry) => entry.id === projectId))
  // The phone page needs Mousse Plus, or in a build without it the legacy Mousse ID (not off in Labs).
  const engine = useEngineStatus()
  const plusAvailable = !!(engine.status?.on && engine.status.plus?.configured)
  const legacyPhone = useMousseIdAvailable()
  const phone = plusAvailable || legacyPhone
  const providers = useProviderSnapshots(DEVICE_SCOPE)
  const anyReady = providers.snapshots?.some(ready)
  const [signIn, setSignIn] = useState<{ operationId: string; name: string; retry: () => Promise<void> }>()
  const startSignIn = async (instance: InstanceSnapshot): Promise<void> => {
    const { operationId } = await window.mousse.providers.instances.signIn(instance.instanceId)
    watchPendingSignIn(instance.instanceId)
    setSignIn({ operationId, name: instance.displayName, retry: () => startSignIn(instance) })
  }
  const [experience, setExperience] = useState<Experience>()
  const steps = setupSteps(experience, phone)
  const [index, setIndex] = useState(0)
  // Plus or Mousse ID can turn off while setup is open: stay on the last page that is left.
  const at = Math.min(index, steps.length - 1)
  const step = steps[at]
  const last = step !== 'welcome' && at === steps.length - 1
  const art = ART[step]
  // What should bots call you? (docs/plans/what-bots-call-you.md): on Welcome, in the one window that claims it, while no
  // name is set and no bot asked yet, once per profile. Once shown it stays for this setup, its words kept across Back.
  // Leaving Welcome saves a name typed there, without waiting, while no name is set or it is still the one this field
  // saved (a correction after Back); one saved elsewhere since stays, and the page says it wasn't saved. A save that
  // fails says so and offers Retry, and setup goes on either way.
  const profileId = useAppStore((state) => state.profileId)
  const owner = useOwnerAddress()
  const [askName, setAskName] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  // The name last sent, and the one this field last saved.
  const sentName = useRef('')
  const savedName = useRef('')
  useEffect(() => {
    if (askName || step !== 'welcome' || owner === undefined) return
    void claimOwnerNameField(profileId, 'setup', ownerNameFieldDue(owner ?? undefined, 'setup')).then((claimed) => { if (claimed) setAskName(true) })
  }, [askName, step, owner, profileId])
  const keepName = () => {
    const name = nameDraft.trim()
    if (!askName || !name || name === sentName.current) return
    sentName.current = name
    // What it replaces is read now: a Retry of this save never replaces a name this field saved after it.
    const replaces = savedName.current || undefined
    void runWithToast('save what bots call you', async () => {
      if (await saveSetupOwnerName(name, replaces)) savedName.current = name
      else showToast({ message: 'Not saved: bots already use another name. Change it in Settings.', tone: 'error' })
    }, { retry: true })
  }
  const skip = () => { if (step === 'welcome') keepName(); finish(project, false) }
  const body = useRef<HTMLDivElement>(null)
  const shown = useRef(step)
  useEffect(() => {
    if (shown.current === step) return
    shown.current = step
    // A new page starts at its top, with focus on its title: a screen reader reads it, and Tab goes on
    // to its controls.
    if (body.current) body.current.scrollTop = 0
    body.current?.querySelector<HTMLElement>('.onb-title')?.focus({ preventScroll: true })
  }, [step])
  return (
    <section className="onb-page settings-scope overlay-page" aria-label="Set up Mousse">
      <header className="overlay-titlebar overlay-page-drag-header onb-titlebar">
        <MousseLogoOutline className="onb-titlebar-logo" />
        <h1>Set up Mousse</h1>
        <div className="titlebar-controls overlay-titlebar-controls">
          <WindowCaptionButtons />
        </div>
      </header>
      <div className="onb-body" ref={body}>
        <div className={`onb-column onb-${step}`}>
          {/* Keyed by page so each new page plays its short fade-in. */}
          {art && (
            <div className="onb-art" key={`art-${step}`}>
              <img src={art} alt="" draggable={false} />
            </div>
          )}
          <div className="onb-content" key={`content-${step}`}>
            {step === 'welcome' && <WelcomeSection experience={experience} onChoose={setExperience} {...(askName ? { name: { value: nameDraft, onChange: setNameDraft } } : {})} />}
            {step === 'example' && <BotWalkthrough />}
            {(step === 'connect' || step === 'quick') && (
              <ConnectSection providers={providers} guided={experience === 'guided'} onSignIn={startSignIn} />
            )}
            {(step === 'project' || step === 'quick') && <ProjectSection project={project} experience={experience} />}
            {step === 'phone' && <PhoneSection status={engine.status} read={engine.read} legacy={legacyPhone} />}
            {last && !anyReady && (
              <p className="onb-needs">
                To start chatting,{' '}
                {step === 'quick' ? 'connect an AI' : (
                  <button type="button" className="onb-link" onClick={() => setIndex(steps.indexOf('connect'))}>
                    connect an AI
                  </button>
                )} first.
              </p>
            )}
          </div>
          <footer className="onb-footer">
            <div className="onb-footer-start">
              {at > 0 && (
                <button type="button" className="settings-btn onb-btn onb-btn-quiet" onClick={() => setIndex(at - 1)}>
                  <ChevronLeft size={14} />
                  Back
                </button>
              )}
            </div>
            {step !== 'welcome' && <StepDots count={steps.length} at={at} />}
            <div className="onb-footer-end">
              {!(last && anyReady && project) && (
                <button type="button" className="settings-btn onb-btn onb-btn-quiet" onClick={skip}>{step === 'welcome' ? 'Skip setup' : 'Finish later'}</button>
              )}
              {last ? (
                <button
                  type="button"
                  className="btn btn-primary onb-btn onb-btn-primary"
                  disabled={!anyReady}
                  onClick={() => finish(project, true)}
                >
                  Start chatting
                </button>
              ) : (
                <button type="button" className="btn btn-primary onb-btn onb-btn-primary" disabled={!experience} onClick={() => { if (step === 'welcome') keepName(); setIndex(at + 1) }}>
                  {step === 'welcome' ? 'Get started' : 'Next'}
                </button>
              )}
            </div>
          </footer>
        </div>
      </div>
      {signIn && (
        <SignInDialog operationId={signIn.operationId} name={signIn.name} onClose={() => setSignIn(undefined)} onRetry={signIn.retry} />
      )}
    </section>
  )
}

/** Where the person is: one dot per page, read out as "Step 2 of 4". */
function StepDots({ count, at }: { count: number; at: number }) {
  return (
    <p className="onb-steps">
      <span className="sr-only">Step {at + 1} of {count}</span>
      {Array.from({ length: count }, (_, dot) => (
        <span key={dot} aria-hidden="true" className={dot === at ? 'onb-dot onb-dot-current' : 'onb-dot'} />
      ))}
    </p>
  )
}

function SectionHead({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="onb-head">
      <h2 className="onb-title" tabIndex={-1}>{title}</h2>
      <p className="onb-lead">{children}</p>
    </div>
  )
}

/** `name`: the optional field for what bots call you, while it is asked. */
function WelcomeSection({ experience, onChoose, name }: {
  experience: Experience | undefined
  onChoose: (value: Experience) => void
  name?: { value: string; onChange: (value: string) => void }
}) {
  return (
    <section className="onb-section" aria-label="Welcome">
      <SectionHead title="Welcome to Mousse">
        In Mousse, you can ask AI to turn meeting notes into a task list, compare quotes or draft a reply. Each task has its own chat.
      </SectionHead>
      <fieldset className="onb-levels">
        <legend>How have you used AI so far?</legend>
        <div className="settings-group-rows">
          {experiences.map(({ id, label, detail }) => (
            <label className="settings-item" key={id}>
              <span className="settings-item-text">
                <span className="settings-item-title">{label}</span>
                <span className="settings-item-desc">{detail}</span>
              </span>
              <input type="radio" name="experience" value={id} checked={experience === id} onChange={() => onChoose(id)} />
            </label>
          ))}
        </div>
      </fieldset>
      {name && (
        <SettingsGroup className="onb-group">
          <SettingsRow
            title="What should Mousse call you?"
            description="Optional. Change it later in Settings."
            control={
              <input
                className="settings-input"
                aria-label="What should Mousse call you?"
                placeholder="Your name"
                maxLength={OWNER_NAME_MAX}
                spellCheck={false}
                value={name.value}
                onChange={(event) => name.onChange(event.target.value)}
              />
            }
          />
        </SettingsGroup>
      )}
    </section>
  )
}

const ready = (snapshot: InstanceSnapshot) => describeStatus(snapshot).tone === 'ready'

/** Each coding agent found on this computer, with the one thing it needs. */
type StartSignIn = (instance: InstanceSnapshot) => Promise<void>

function ConnectSection({ providers, guided, onSignIn }: { providers: ProviderSnapshotsView; guided: boolean; onSignIn: StartSignIn }) {
  const { snapshots, error, reload, loading } = providers
  const [showMore, setShowMore] = useState(false)
  const [apiOptions, setApiOptions] = useState<ProviderAddOption[]>([])
  useEffect(() => {
    void window.mousse.providers.catalog.addOptions().then(setApiOptions).catch(() => {})
  }, [])
  const agents = useMemo(() => sortInstances((snapshots ?? []).filter((entry) => !isApiInstance(entry))), [snapshots])
  // Model APIs show once one is connected (Add key below); the catalog's are not listed one by one.
  const apis = useMemo(() => (snapshots ?? []).filter((entry) => isApiInstance(entry) && ready(entry)), [snapshots])
  const named = ['OpenAI', 'Anthropic', 'Google', 'OpenRouter']
  const more = Math.max(apiOptions.length - named.length, 0)
  const simple = guided && !showMore
  const visible = simple ? agents.filter((entry) => {
    const step = describeStatus(entry).nextStep
    return ready(entry) || !step || step.action === 'install' || step.action === 'cancel_install' ||
      (step.action === 'sign_in' && (!step.command || entry.auth.canSignIn))
  }) : agents

  return (
    <section className="onb-section" aria-label="Connect an AI">
      <SectionHead title="Connect an AI">
        {snapshots?.some(ready)
          ? 'You’re connected. One account is enough.'
          : guided
            ? 'Sign in with an account you already use. Install adds the app Mousse needs to connect to that service.'
            : 'Sign in with one of your accounts or add an API key.'}
      </SectionHead>
      <SettingsGroup className="onb-group">
        {!snapshots && loading && <SettingsRow title="Looking for AI apps on this computer…" control={<Spinner size={14} />} />}
        {error && !loading && <SettingsRow title="Couldn’t check your AI accounts" control={<button type="button" className="settings-btn onb-btn" onClick={() => void reload()}>Try again</button>} />}
        {[...visible, ...apis].map((snapshot) => (
          <AgentRow key={snapshot.instanceId} snapshot={snapshot} guided={guided} onSignIn={onSignIn} />
        ))}
        {simple ? (
          <SettingsRow
            title={snapshots && !visible.length && !apis.length ? 'No AI apps found for quick sign-in' : 'Other ways to connect'}
            control={<button type="button" className="settings-btn onb-btn" onClick={() => setShowMore(true)}>More options</button>}
          />
        ) : (
          <SettingsRow
            leading={<span className="onb-lead-icon"><KeyRound size={16} /></span>}
            title="Use an API key"
            description={`From ${more > 0 ? `${named.join(', ')} and ${more} more` : named.join(', ')}`}
            control={<button type="button" className="settings-btn onb-btn" onClick={openAddProvider}>Add key</button>}
          />
        )}
      </SettingsGroup>
      {guided && !snapshots?.some(ready) && (
        <p className="onb-needs">No account yet? Sign up on the service’s website, then connect it here or later in Settings → Providers.</p>
      )}
    </section>
  )
}

function AgentRow({ snapshot, guided, onSignIn }: { snapshot: InstanceSnapshot; guided: boolean; onSignIn: StartSignIn }) {
  const status = describeStatus(snapshot)
  const [busy, setBusy] = useState(false)
  const version = formatVersion(snapshot.binary?.version)
  const step = status.nextStep
  const signInLabel = guided ? DRIVER_INFO[snapshot.driver].signInLabel : undefined
  const title = (
    <span className="onb-agent-name">
      {snapshot.displayName}
      {!guided && version && <span className="onb-agent-version">{version}</span>}
    </span>
  )
  const run = (work: () => Promise<unknown>) => {
    setBusy(true)
    void runWithToast(`connect ${snapshot.displayName}`, work).finally(() => setBusy(false))
  }
  let description: ReactNode = status.headline
  let control: ReactNode = null
  if (status.tone === 'ready') {
    const account = snapshot.auth.account?.label
    // An email shows hidden until clicked, as on the provider's Status row.
    const email = accountEmail(account)
    description = <span className="onb-ok"><Check size={13} strokeWidth={2.4} />{email ? <>Signed in · <HiddenEmail key={email} email={email} /></> : account ? `Signed in · ${account}` : 'Ready'}</span>
  } else if (step?.action === 'sign_in' && step.command && snapshot.auth.canSignIn !== true) {
    description = 'To sign in, paste this command into a terminal'
    control = <CommandBox command={step.command} label="Copy sign-in command" onCopy={() => watchPendingSignIn(snapshot.instanceId)} />
  } else if (step?.action === 'sign_in') {
    description = signInLabel ?? 'Not signed in'
    control = <button type="button" className="settings-btn onb-btn" disabled={busy} onClick={() => run(() => onSignIn(snapshot))}>{step.label}</button>
  } else if (step?.action === 'install') {
    description = signInLabel ?? 'Not installed'
    control = <button type="button" className="settings-btn onb-btn" disabled={busy} onClick={() => run(() => window.mousse.providers.instances.install(snapshot.instanceId))}>Install</button>
  } else if (status.headline === 'Installing' || status.headline === 'Checking status') {
    control = <Spinner size={14} />
  }
  return (
    <SettingsRow
      leading={<ProviderIcon providerId={iconIdOf(snapshot)} size={20} />}
      title={title}
      description={description}
      control={control}
    />
  )
}

/** The folder agents work in. A project New project adds (Clone) is picked here too. */
function ProjectSection({ project, experience }: { project: Project | undefined; experience: Experience | undefined }) {
  const [busy, setBusy] = useState(false)
  const projects = useAppStore((state) => state.projects)
  const previous = useRef(projects)
  useEffect(() => {
    const known = previous.current
    previous.current = projects
    if (project) return
    const added = projects.find((entry) => !known.some((old) => old.id === entry.id))
    if (added) useOnboarding.setState({ projectId: added.id })
  }, [projects, project])
  const pick = async () => {
    setBusy(true)
    try {
      const opened = await window.mousse.projects.open()
      if (opened) {
        const store = useAppStore.getState()
        if (!store.projects.some((entry) => entry.id === opened.id)) store.setProjects([...store.projects, opened])
        useOnboarding.setState({ projectId: opened.id })
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="onb-section" aria-label={experience === 'guided' ? 'Folder' : 'Project'}>
      <SectionHead title={experience === 'guided' ? 'Work with a folder (optional)' : 'Pick a project (optional)'}>
        {experience === 'guided'
          ? 'You can chat without a folder. To let AI read or edit files, choose a folder with only the documents for this task.'
          : 'A project is a folder your AI can work in. You can also chat without one.'}
      </SectionHead>
      <SettingsGroup className="onb-group">
        {project ? (
          <SettingsRow
            leading={<span className="onb-lead-icon"><FolderOpen size={16} /></span>}
            title={project.name}
            description={<span className="onb-ok"><Check size={13} strokeWidth={2.4} />{shortPath(project.path)}</span>}
            control={<>
              <button type="button" className="settings-btn onb-btn" disabled={busy} onClick={() => useOnboarding.setState({ projectId: null })}>{experience === 'guided' ? 'Chat without folder' : 'Clear'}</button>
              <button type="button" className="settings-btn onb-btn" disabled={busy} onClick={() => void runWithToast('open a folder', pick)}>Change</button>
            </>}
          />
        ) : (
          <>
            <SettingsRow
              leading={<span className="onb-lead-icon"><FolderOpen size={16} /></span>}
              title="Open a folder"
              description="You can add more folders later"
              control={<button type="button" className="settings-btn onb-btn" disabled={busy} onClick={() => void runWithToast('open a folder', pick)}>Choose folder</button>}
            />
            {experience !== 'guided' && (
              <SettingsRow
                leading={<span className="onb-lead-icon"><GitFork size={16} /></span>}
                title="Clone from GitHub"
                description="Download a project from its link"
                control={<button type="button" className="settings-btn onb-btn" onClick={() => useAppStore.getState().setNewProjectOpen(true)}>Clone</button>}
              />
            )}
          </>
        )}
      </SettingsGroup>
    </section>
  )
}

/**
 * The phone page: Mousse Plus when this build has it, else the legacy Mousse ID. `status` is the setup's own read of
 * the helper: Mousse ID shows only once that read says there is no Plus, never while it is pending or after it failed.
 */
function PhoneSection({ status, read, legacy }: { status?: NetEngineStatus; read: () => void; legacy: boolean }) {
  if (status?.on && status.plus?.configured) return <PlusPhoneSection status={status} read={read} />
  if (status && legacy) return <MousseIdPhoneSection />
  return <PlusPhoneSection read={read} />
}

/** The Pair phone row: the shortcut to device pairing in Settings. */
function PairPhoneRow() {
  return (
    <SettingsRow
      leading={<span className="onb-lead-icon"><Smartphone size={16} /></span>}
      title="Phone"
      description="Scan the pairing code in the Mousse app on your phone."
      control={
        <button
          type="button"
          className="settings-btn onb-btn"
          onClick={() => openSettingsSection('connections', 'let-device-in')}
        >
          Pair phone
        </button>
      }
    />
  )
}

/**
 * The optional Mousse Plus sign-in, the same card as at the top of Settings → Devices, and the shortcut to device
 * pairing. Start chatting does not wait for it; a sign-in in progress finishes on its own.
 */
function PlusPhoneSection({ status, read }: { status?: NetEngineStatus; read: () => void }) {
  return (
    <section className="onb-section" aria-label="Use Mousse on your phone">
      <SectionHead title="Use Mousse on your phone">
        Sign in to Mousse Plus to reach this computer from your phone, or pair it directly. You can also do this later in
        Settings → Devices.
      </SectionHead>
      {status && <EnginePlusGroup status={status} read={read} />}
      <SettingsGroup className="onb-group">
        <PairPhoneRow />
      </SettingsGroup>
    </section>
  )
}

/**
 * The optional Mousse ID sign-in and the shortcut to device pairing in Settings.
 */
function MousseIdPhoneSection() {
  const state = useMousseId()
  const { plus, pending, busy, error } = state
  const signedIn = mousseIdSignedIn(plus)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pending])
  const who = plus?.email ?? (plus?.accountId ? `Account ${plus.accountId}` : undefined)
  const signIn = async () => {
    // A profile waiting to join another device's network finishes that under Settings → Devices.
    if (await state.signIn() === 'needs-setup') openSettingsSection('connections')
  }

  return (
    <section className="onb-section" aria-label="Use Mousse on your phone">
      <SectionHead title="Use Mousse on your phone">
        Check chats and reply from your phone while Mousse runs on this computer. You can also pair it later in Settings → Devices.
      </SectionHead>
      <SettingsGroup className="onb-group">
        <SettingsRow
          leading={<span className="onb-lead-icon"><Laptop size={16} /></span>}
          title="This computer"
          description={signedIn
            ? <span className="onb-ok"><Check size={13} strokeWidth={2.4} />{who ? `Signed in · ${who}` : 'Signed in'}</span>
            : pending ? 'Signing in to Mousse ID…' : 'Not signed in to Mousse ID'}
          control={!signedIn && !pending && (
            <button type="button" className="settings-btn onb-btn" disabled={busy} onClick={() => void signIn()}>Sign in</button>
          )}
        />
        {pending && (
          <SettingsRow
            indent
            title="Finish in your browser"
            description={<>Check that it shows <strong className="onb-code">{pending.userCode}</strong> · {formatCountdown(secondsLeft(pending.expiresAt, now))} left</>}
            control={
              <span className="settings-icon-actions">
                <a className="settings-icon-btn primary account-link-btn" href={pending.verificationUri} target="_blank" rel="noreferrer" title="Open page" aria-label="Open page">
                  <ExternalLink size={14} />
                </a>
                <button type="button" className="settings-icon-btn" title="Cancel sign-in" aria-label="Cancel sign-in" onClick={state.cancelSignIn}>
                  <X size={14} />
                </button>
              </span>
            }
          />
        )}
        <PairPhoneRow />
      </SettingsGroup>
      {error && <p className="onb-error" role="alert">{error}</p>}
      {/* Optional: Start chatting does not wait for it; a sign-in still in progress completes on its own. */}
    </section>
  )
}
