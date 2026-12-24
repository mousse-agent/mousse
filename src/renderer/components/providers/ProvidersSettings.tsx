import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { LlmProviderOption, MousseSettings, MousseSettingsUpdate, SettingsOptions } from '../../../shared/settings'
import { describeStatus, type InstanceSnapshot } from '../../../shared/harness/status'
import type { AddOptionMethod, HarnessDriverKind, InstanceConfigPatch, ProviderAddOption } from '../../../shared/harness/types'
import { Plus, RefreshCw } from '../../lib/icons'
import { saveModelPrefs } from '../../lib/modelFavorites'
import {
  DEVICE_SCOPE,
  applySnapshot,
  computerKey,
  followRemoteProviders,
  loadProviderSnapshots,
  modelPrefsByInstance,
  onProviderListingsChanged,
  operationOutcome,
  removeSnapshot,
  runsOn,
  sortInstances,
  stopPendingSignIns,
  useProviderSnapshots,
  useProviderSnapshotsStore,
  useRunningOperation,
  watchPendingSignIn
} from '../../lib/providerSnapshots'
import { ProvidersComputerContext, providersApi, useProvidersComputer } from '../../lib/providersComputer'
import { UNKNOWN_COMPUTER_NAME, useComputers } from '../../lib/computers'
import { isThreadStarted } from '../../../shared/threadTitle'
import { useAppStore } from '../../stores/appStore'
import { useBotsStore } from '../../stores/botsStore'
import { showToast } from '../ui/Toast'
import { isLocalEntry, refreshLocalModels } from '../../lib/localModels'
import { providerComputers } from '../../lib/netDevices'
import { takePendingAddProvider, takePendingProvider, takePendingProvidersComputer } from '../../lib/settingsNavigation'
import { ComputerPicker } from '../settings/ComputerPicker'
import { AddProviderDialog, type AddProviderHandlers } from './AddProviderDialog'
import { ApiSetupRow } from './ApiSections'
import type { InstanceActions } from './CliSections'
import { MoveNotice } from './MoveProviderDialog'
import { AgentEditor, ApiEditor } from './ProviderEditor'
import { ProviderListRow, errorText, useAsyncAction, useRelativeTime } from './parts'
import { formatVersion, iconIdOf, isApiInstance, lastCheckedAt, usedByLabel } from './providerView'
import { SignInDialog } from './SignInDialog'
import '../../styles/providers.css'

export interface ProvidersSettingsProps {
  settings: MousseSettings
  refreshProviderData: () => Promise<{ opts: SettingsOptions }>
  updateSettings: (partial: MousseSettingsUpdate) => Promise<void>
  ensureValidProviderSelection: (next: MousseSettings, providers?: LlmProviderOption[]) => Promise<MousseSettings>
}

/** The sign-in dialog's sign-in, how to start it again, and what closing it ends. */
interface SignInSession {
  operationId: string
  name: string
  retry: () => Promise<void>
  /** Called when the dialog closes, finished or not. */
  onEnd?: () => void
  /** Another computer started it without saying `remoteSignIn`: it runs an older Mousse. */
  olderComputer?: boolean
}

/** The catalog less the models hidden in Settings, as the pickers offer it. */
function withoutHiddenModels(providers: LlmProviderOption[]): LlmProviderOption[] {
  const prefs = modelPrefsByInstance(useProviderSnapshotsStore.getState().scopes.device?.snapshots)
  return providers
    .map((provider) => {
      const hidden = provider.instanceId ? prefs.get(provider.instanceId)?.hidden : undefined
      return hidden?.size ? { ...provider, models: provider.models.filter((model) => !hidden.has(model.id)) } : provider
    })
    .filter((provider) => provider.models.length > 0)
}

/** How a model API entry signs in again: by its saved credential, else by its Add option's first method. */
function apiMethodOf(snapshot: InstanceSnapshot, option: ProviderAddOption | undefined): AddOptionMethod | undefined {
  const credential = snapshot.auth.credential
  if (credential === 'subscription') return 'oauth'
  if (credential === 'ambient') return 'ambient'
  if (credential === 'api_key') return 'api_key'
  return option?.methods[0]
}

/** What Remove does to the entry's credential, which pi-ai keeps for every profile on this device. */
function apiRemoveHint(name: string, method: AddOptionMethod | undefined): string {
  if (method === 'ambient') return `Removes ${name}. Your cloud credentials stay as they are.`
  if (method === 'oauth') return `Removes ${name} and signs it out. Other profiles on this device that use this sign-in lose it too.`
  return `Removes ${name} and deletes its saved key. Other profiles on this device that use the key lose it too.`
}

/**
 * Settings → Providers of this computer or, chosen in the toolbar, of another of the user's computers that works on
 * threads with this one. The page below acts on the chosen computer only.
 */
export function ProvidersSettings(props: ProvidersSettingsProps) {
  const { devices, byNode, loaded } = useComputers()
  const computers = providerComputers(devices)
  // The page opens on this computer each time, unless a chat that runs on another one asked for that one's; the choice
  // lasts while it is open.
  const [chosen, setChosen] = useState(() => takePendingProvidersComputer() ?? '')
  // Whether `chosen` was asked for from elsewhere (a chat or bot of that computer) and not shown yet: such a computer
  // missing from the list is never stood in for by this computer's page, which would change this computer instead.
  const [asked, setAsked] = useState(() => chosen !== '')
  // A computer picked here, or shown once, that left the list (removed, revoked, no longer working on threads) falls
  // back to this one.
  const computer = chosen ? computers.find((entry) => entry.node === chosen) : undefined
  const node = computer?.node
  const waiting = asked && !computer && !loaded
  const missing = asked && !computer && loaded
  const missingName = byNode[chosen]?.name ?? devices.find((device) => device.node === chosen)?.name ?? UNKNOWN_COMPUTER_NAME
  useEffect(() => { if (asked && computer) setAsked(false) }, [asked, computer])
  useEffect(() => {
    if (missing) showToast({ key: 'providers-computer-missing', message: `Sign in on ${missingName}, in Settings → Providers there` })
  }, [missing, missingName])
  const pick = (value: string) => { setChosen(value); setAsked(false) }
  // Every other link into this page is about this computer's providers (a bot's Sign in, Usage's Reconnect, first-run
  // setup's Add key, Agents' provider links): it shows this computer again, whose page then takes what was asked for.
  useEffect(() => {
    const toThisComputer = (event: Event) => {
      if (event.type !== 'mousse:settings-section' || (event as CustomEvent<unknown>).detail === 'providers') { setChosen(''); setAsked(false) }
    }
    const types = ['mousse:settings-provider', 'mousse:settings-add-provider', 'mousse:settings-section']
    for (const type of types) window.addEventListener(type, toThisComputer)
    // The model picker's Add provider in a chat that runs on another computer: that computer's page (it is sent after
    // the section, so it wins).
    const toComputer = (event: Event) => {
      takePendingProvidersComputer()
      const node = (event as CustomEvent<unknown>).detail
      if (typeof node === 'string' && node) { setChosen(node); setAsked(true) }
    }
    window.addEventListener('mousse:settings-providers-computer', toComputer)
    return () => {
      for (const type of types) window.removeEventListener(type, toThisComputer)
      window.removeEventListener('mousse:settings-providers-computer', toComputer)
    }
  }, [])
  const menu = (
    <ComputerPicker
      value={node ?? ''}
      onChange={pick}
      computers={computers.map((entry) => ({
        node: entry.node,
        name: entry.name,
        ...(entry.online ? {} : { note: 'offline', disabled: true })
      }))}
    />
  )
  // An asked-for computer this one doesn't list (yet): its name and the picker, never this computer's page.
  if (waiting || missing) return (
    <div className="prov-page">
      <div className="prov-toolbar">
        {missing && <button type="button" className="settings-btn" onClick={() => pick('')}>This device&apos;s providers</button>}
        <span className="prov-toolbar-actions">{menu}</span>
      </div>
      {missing && <p className="prov-notice" role="status">{missingName} isn&apos;t available from here.</p>}
    </div>
  )
  return (
    <ProvidersComputerContext.Provider value={node ? { node, name: computer!.name } : {}}>
      <ProvidersPage key={node ?? ''} {...props} computerMenu={menu} />
    </ProvidersComputerContext.Provider>
  )
}

/**
 * A provider list beside the selected instance's editor. Everything shown comes from the daemon's instance snapshots
 * of the chosen computer; every change goes through `providers.instances` there.
 */
function ProvidersPage({
  settings,
  refreshProviderData,
  updateSettings,
  ensureValidProviderSelection,
  computerMenu
}: ProvidersSettingsProps & { computerMenu: ReactNode }) {
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const { node, api } = useProvidersComputer()
  const remote = Boolean(node)
  const { snapshots, error: loadError, loading, reload } = useProviderSnapshots(DEVICE_SCOPE, node)
  // Another computer pushes no snapshots here: its list is read whenever its page opens, and what happens there is asked
  // for while it is on screen.
  useEffect(() => {
    if (!node) return
    void reload()
    return followRemoteProviders(node)
  }, [node, reload])
  // Local servers' lists are read again when the page opens (once its list is known), never on a timer.
  const localRefreshed = useRef(false)
  useEffect(() => {
    if (localRefreshed.current || !snapshots) return
    localRefreshed.current = true
    void refreshLocalModels(snapshots, node)
  }, [snapshots, node])
  /** A snapshot a call returned, into the chosen computer's list. */
  const apply = (snapshot: InstanceSnapshot) => applySnapshot(snapshot, undefined, node)

  // A bot's Sign in opens Providers on one entry's card, before or after the page mounted.
  const [selectedId, setSelectedId] = useState<string | null>(() => takePendingProvider() ?? null)
  useEffect(() => {
    // A link to an entry is about this computer: another computer's page leaves it to the page of this one.
    if (node) return
    const pick = () => { const instanceId = takePendingProvider(); if (instanceId) setSelectedId(instanceId) }
    window.addEventListener('mousse:settings-provider', pick)
    return () => window.removeEventListener('mousse:settings-provider', pick)
  }, [node])
  const [addOptions, setAddOptions] = useState<ProviderAddOption[]>([])
  // First-run setup's Add key opens Add provider here, before or after the page mounted.
  const [asked] = useState(() => (node ? undefined : takePendingAddProvider()))
  const [addOpen, setAddOpen] = useState(Boolean(asked))
  /** Settings was opened for this one provider: it closes once the dialog, and the sign-in that follows, are done. */
  const [andReturn, setAndReturn] = useState(asked?.andReturn === true)
  const [signInStarting, setSignInStarting] = useState(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (node) return
    const open = () => {
      const pending = takePendingAddProvider()
      if (!pending) return
      setAddOpen(true)
      setAndReturn(pending.andReturn)
      void providersApi(node).catalog.addOptions().then(setAddOptions).catch(() => {})
    }
    window.addEventListener('mousse:settings-add-provider', open)
    return () => window.removeEventListener('mousse:settings-add-provider', open)
  }, [node])
  const [signIn, setSignIn] = useState<SignInSession | null>(null)
  /** Opens Models in the editor of this entry: after it signs in, to show what is connected now. */
  const [revealModels, setRevealModels] = useState<{ instanceId: string; count: number } | null>(null)
  const showModels = useCallback(
    (instanceId: string) => setRevealModels((current) => ({ instanceId, count: (current?.count ?? 0) + 1 })),
    []
  )
  // A sign-in started here is checked again by itself until it reads signed in; leaving the page stops that.
  // Leaving the page (or choosing another computer) stops this computer's checks of it. A sign-in still running on
  // another computer is cancelled there, so a new one is not held up by it, and whoever waits on it stops.
  useEffect(
    () => () => {
      stopPendingSignIns(node)
      const session = signInRef.current
      if (!node || !session) return
      const phase = useProviderSnapshotsStore.getState().operations[session.operationId]?.phase
      if (phase !== 'completed' && phase !== 'failed' && phase !== 'cancelled')
        void providersApi(node).instances.respondSignIn(session.operationId, { kind: 'cancel' }).catch(() => undefined)
      session.onEnd?.()
    },
    // The page is mounted again for another computer: `node` is the one it was mounted for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )
  const [pageError, setPageError] = useState<string | null>(null)
  /** Something a finished action wants the user to know (files kept after a remove). */
  const [pageNotice, setPageNotice] = useState<string | null>(null)
  const refreshing = useAsyncAction()
  // An error stays on the page, to be read here.
  useEffect(() => {
    if (!andReturn || addOpen || signIn || signInStarting) return
    if (pageError) setAndReturn(false)
    else useAppStore.getState().setSettingsOpen(false)
  }, [andReturn, addOpen, signIn, signInStarting, pageError])

  // What Add provider offers for model APIs, and how each one signs in; a change to any entry may change `added`.
  const loadAddOptions = useCallback(async () => {
    setAddOptions(await providersApi(node).catalog.addOptions())
  }, [node])
  useEffect(() => {
    void loadAddOptions().catch(() => {})
    // Another computer's changes come as its notices, which read its list again.
    if (!node) return onProviderListingsChanged(() => void loadAddOptions().catch(() => {}))
  }, [loadAddOptions, node])
  useEffect(() => {
    if (node && snapshots) void loadAddOptions().catch(() => {})
  }, [node, snapshots, loadAddOptions])

  // A failed install or update reports here; a failed sign-in stays in its dialog, a failed roll back on its row. A sign-in that
  // finished with a warning (its old sign-in still waits to be revoked) says so here once its
  // dialog has closed.
  useEffect(
    () =>
      useProviderSnapshotsStore.subscribe((state, previous) => {
        for (const event of Object.values(state.operations)) {
          if (previous.operations[event.operationId] === event || !runsOn(state, event.operationId, node)) continue
          if (event.phase === 'completed' && event.kind === 'sign_in') {
            if (event.warning) setPageNotice(event.warning)
            showModels(event.instanceId)
          }
          if (event.phase !== 'failed' || event.kind === 'sign_in' || event.kind === 'rollback') continue
          setPageError(event.error.message)
        }
      }),
    [showModels, node]
  )

  const sorted = sortInstances(snapshots ?? [])
  const selected = sorted.find((snapshot) => snapshot.instanceId === selectedId) ?? sorted[0] ?? null
  const operation = useRunningOperation(selected?.instanceId ?? '', node)

  /**
   * Keep the default model on an instance that is still on, and on a model it still offers. The defaults are this
   * computer's: another computer's page leaves them alone.
   */
  const reconcileSelection = async () => {
    if (remote) return
    const { opts } = await refreshProviderData()
    const current = settingsRef.current
    const next = await ensureValidProviderSelection(current, withoutHiddenModels(opts.llmProviders))
    const { instanceId, llmProvider, model } = next.provider
    if (instanceId === current.provider.instanceId && llmProvider === current.provider.llmProvider && model === current.provider.model) return
    await updateSettings({ provider: { instanceId, llmProvider, model } })
  }

  const guard = async (action: () => Promise<void>) => {
    setPageError(null)
    setPageNotice(null)
    try {
      await action()
    } catch (error) {
      setPageError(errorText(error))
    }
  }

  /**
   * Starts the instance's sign-in and waits for its outcome. A browser sign-in or a guided key shows
   * its prompts in the sign-in dialog; the environment's credentials are only checked. A failed
   * sign-in waits in its dialog, where Try again starts a fresh one; closing the dialog ends the
   * wait with that failure.
   */
  const runSignIn = async (instanceId: string, name: string, method: AddOptionMethod) => {
    const { instances } = api
    if (method === 'ambient') {
      const outcome = await operationOutcome(await instances.signIn(instanceId, method))
      if (outcome.phase === 'failed') throw new Error(outcome.error.message || 'Could not verify the credentials.')
      if (outcome.phase === 'cancelled') throw new Error('Sign-in was cancelled.')
      return
    }
    await new Promise<void>((resolve, reject) => {
      let failure: Error | null = null
      const attempt = async () => {
        const started = await instances.signIn(instanceId, method)
        watchPendingSignIn(instanceId, node)
        failure = null
        // Closing ends the wait: a sign-in that completed resolves, any other rejects.
        const onEnd = () => {
          if (useProviderSnapshotsStore.getState().operations[started.operationId]?.phase === 'completed') resolve()
          else reject(failure ?? new Error('Sign-in was cancelled.'))
        }
        setSignIn({ operationId: started.operationId, name, retry: attempt, onEnd, olderComputer: Boolean(node) && !started.remoteSignIn })
        const outcome = await operationOutcome(started)
        if (outcome.phase === 'completed') resolve()
        else if (outcome.phase === 'cancelled') reject(new Error('Sign-in was cancelled.'))
        else failure = new Error(outcome.error.message || 'Sign-in failed.')
      }
      attempt().catch(reject)
    })
  }

  /** An agent's own sign-in: its prompts open the sign-in dialog, which can start it again. */
  const startAgentSignIn = async (instanceId: string, name: string) => {
    const started = await api.instances.signIn(instanceId)
    watchPendingSignIn(instanceId, node)
    setSignIn({ operationId: started.operationId, name, retry: () => startAgentSignIn(instanceId, name), olderComputer: Boolean(node) && !started.remoteSignIn })
  }

  const signInRef = useRef(signIn)
  signInRef.current = signIn
  const closeSignIn = useCallback(() => {
    signInRef.current?.onEnd?.()
    setSignIn(null)
  }, [])

  const setEnabled = async (snapshot: InstanceSnapshot, enabled: boolean) => {
    apply(await api.instances.setEnabled(snapshot.instanceId, enabled))
    await reconcileSelection()
  }

  const actionsFor = (snapshot: InstanceSnapshot): InstanceActions => {
    const { instances } = api
    const id = snapshot.instanceId
    return {
      enable: () => setEnabled(snapshot, true),
      install: async () => {
        await instances.install(id)
      },
      cancelInstall: async (operationId) => {
        await instances.cancelInstall(operationId)
      },
      update: async () => {
        await instances.update(id)
      },
      rollback: async (version) => {
        const end = await operationOutcome(await instances.update(id, version))
        if (end.phase === 'failed') throw new Error(end.error.message)
      },
      signIn: () => startAgentSignIn(id, snapshot.displayName),
      // The sign-in command was copied to run in a terminal: Mousse learns of it only by checking.
      signInElsewhere: () => void watchPendingSignIn(id, node),
      signOut: async () => apply(await instances.signOut(id)),
      recheck: async () => apply(await instances.recheck(id)),
      configure: async (patch) => apply(await instances.configure(id, patch)),
      removeInstall: (force) => instances.removeInstall(id, force)
    }
  }

  const refreshModels = (snapshot: InstanceSnapshot) => async () => apply(await api.instances.refreshModels(snapshot.instanceId))

  /**
   * The header's refresh, the page's only one: checks every provider again (its status and newest version), then
   * refreshes every enabled provider's models. A provider that is not signed in or has a chat running keeps its
   * models; one that fails is named with the reason.
   */
  const refreshAll = () =>
    void refreshing.run('refresh', async () => {
      if (!snapshots) return reload()
      const checks = await Promise.allSettled(sorted.map((snapshot) => api.instances.recheck(snapshot.instanceId)))
      for (const result of checks) if (result.status === 'fulfilled') apply(result.value)
      const models = await api.instances.refreshAllModels()
      for (const result of models) apply(result.snapshot)
      const unchecked = checks.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (unchecked) throw unchecked.reason
      const failed = models.filter((result) => result.outcome === 'failed')
      if (failed.length)
        throw new Error(`Could not refresh models: ${failed.map((result) => `${result.snapshot.displayName} (${result.message ?? 'failed'})`).join('; ')}`)
    })

  /** Nothing runs on the entry: no default, no started thread's own model, and no bot, whose models are not read here. */
  const replaceable = useCallback((entry: InstanceSnapshot) =>
    !remote && settings.provider.instanceId !== entry.instanceId && useBotsStore.getState().bots.length === 0 &&
    !useAppStore.getState().threads.some((thread) => isThreadStarted(thread) && thread.modelOverride?.instanceId === entry.instanceId),
  [remote, settings.provider.instanceId])

  const addHandlers: AddProviderHandlers = {
    add: async (driver: HarnessDriverKind, config: InstanceConfigPatch, slug?: string) => {
      const snapshot = await api.instances.add({ driver, config, ...(slug ? { slug } : {}) })
      apply(snapshot)
      void loadProviderSnapshots(DEVICE_SCOPE, node)
      return snapshot.instanceId
    },
    remove: async (instanceId) => {
      await api.instances.remove(instanceId)
      removeSnapshot(instanceId, node)
    },
    // A local server is connected already (its key, if any, is saved): its entry is added and turned on.
    connectLocal: async (providerId) => {
      const added = await api.instances.add({ driver: 'pi', config: { provider: providerId } })
      apply(added)
      await loadProviderSnapshots(DEVICE_SCOPE, node)
      const list = useProviderSnapshotsStore.getState().scopes[node ? computerKey(node) : 'device']?.snapshots
      const instance = list?.find((entry) => entry.instanceId === added.instanceId)
      if (instance && !instance.enabled.device) await setEnabled(instance, true)
      else await reconcileSelection()
      return added.instanceId
    },
    // A further entry of an agent signs in right after it is added, in the sign-in dialog.
    signIn: (instanceId, name, options) => {
      setSignInStarting(true)
      void guard(async () => {
        if (options?.after && (await operationOutcome(options.after)).phase !== 'completed') return
        if (!mounted.current) return
        if (options?.unlessSignedIn) {
          const checked = await api.instances.recheck(instanceId)
          apply(checked)
          if (checked.auth.state === 'signed_in' || checked.auth.state === 'not_required') return
        }
        await startAgentSignIn(instanceId, name)
      }).finally(() => setSignInStarting(false))
    },
    // Add (idempotent: a retry after a failed sign-in finds the entry), then the pasted key or the
    // sign-in. A credential saved on this device already (by another profile) needs neither. Cloud
    // credentials are checked before the entry is added, so a failed check adds nothing.
    connectApi: async (option, method, apiKey) => {
      const { instances } = api
      const ambient = method === 'ambient' && !option.hasSavedKey
      const added = await instances.add(ambient ? { ...option.add, signIn: 'ambient' } : option.add)
      apply(added)
      // The key goes to the chosen computer in this call; nothing here keeps it.
      if (method === 'api_key' && apiKey) apply(await instances.setSecret(added.instanceId, apiKey))
      else if (!ambient && !option.hasSavedKey) await runSignIn(added.instanceId, added.displayName, method)
      await loadAddOptions().catch(() => {})
      await loadProviderSnapshots(DEVICE_SCOPE, node)
      const list = useProviderSnapshotsStore.getState().scopes[node ? computerKey(node) : 'device']?.snapshots
      const instance = list?.find((entry) => entry.instanceId === added.instanceId)
      if (instance && !instance.enabled.device) await setEnabled(instance, true)
      else await reconcileSelection()
      return added.instanceId
    }
  }

  const revealFor = (snapshot: InstanceSnapshot) => (revealModels?.instanceId === snapshot.instanceId ? revealModels.count : undefined)

  const renderEditor = (snapshot: InstanceSnapshot) => {
    const status = describeStatus(snapshot)
    // Hiding a model may hide the default one; move the default to a model that is still offered.
    const onSaveModelPrefs = async (patch: Parameters<typeof saveModelPrefs>[1]) => {
      await saveModelPrefs(snapshot.instanceId, patch, undefined, node)
      if (patch.hidden || patch.hide?.length) await reconcileSelection()
    }
    if (isApiInstance(snapshot)) {
      const { instances } = api
      const option = addOptions.find((entry) => entry.instanceId === snapshot.instanceId)
      const method = apiMethodOf(snapshot, option)
      return (
        <ApiEditor
          snapshot={snapshot}
          removeHint={apiRemoveHint(snapshot.displayName, method)}
          onSaveTelemetry={async (telemetry) => apply(await instances.configure(snapshot.instanceId, { telemetry }))}
          onRemove={async () => {
            await instances.remove(snapshot.instanceId)
            removeSnapshot(snapshot.instanceId, node)
            setSelectedId(null)
            await reconcileSelection()
          }}
          setup={
            <ApiSetupRow
              label={snapshot.displayName}
              method={method}
              guidedKey={option?.guidedKey === true}
              ambientInstructions={option?.ambientInfo?.instructions}
              status={status}
              local={isLocalEntry(snapshot)}
              onReplaceKey={async (apiKey) => {
                if (apiKey) apply(await instances.setSecret(snapshot.instanceId, apiKey))
                else await runSignIn(snapshot.instanceId, snapshot.displayName, 'api_key')
                await reload()
              }}
              onSignIn={async () => {
                await runSignIn(snapshot.instanceId, snapshot.displayName, 'oauth')
                await reload()
              }}
            />
          }
          // Moving an entry can copy a saved key, so it is done from a window of its own computer.
          move={remote ? undefined : <MoveNotice snapshot={snapshot} snapshots={sorted} onMoved={reload} />}
          onSaveModelPrefs={onSaveModelPrefs}
          onRefreshModels={refreshModels(snapshot)}
          revealModels={revealFor(snapshot)}
        />
      )
    }
    return (
      <AgentEditor
        snapshot={snapshot}
        status={status}
        operation={operation}
        actions={actionsFor(snapshot)}
        onRemove={async ({ deleteFiles }) => {
          const { instances } = api
          setPageNotice(null)
          // Deleting the files comes first: if it fails, nothing is removed. Files other entries
          // use stay; the entry is removed anyway and the page says why the files are still there.
          const files = deleteFiles ? await instances.removeInstall(snapshot.instanceId) : undefined
          await instances.remove(snapshot.instanceId)
          removeSnapshot(snapshot.instanceId, node)
          setSelectedId(null)
          if (files && !files.removed) {
            setPageNotice(`The downloaded files of ${snapshot.displayName} stay because other entries use them: ${files.usedBy.map(usedByLabel).join(', ')}.`)
          }
          await reconcileSelection()
        }}
        onSaveModelPrefs={onSaveModelPrefs}
        onRefreshModels={refreshModels(snapshot)}
        revealModels={revealFor(snapshot)}
      />
    )
  }

  const checkedLabel = useRelativeTime(snapshots ? lastCheckedAt(snapshots) : null)

  const openAdd = () => {
    setPageError(null)
    setPageNotice(null)
    setAddOpen(true)
    void loadAddOptions().catch(() => {})
  }

  return (
    <div className="prov-page">
      <SignInDialog operationId={signIn?.operationId ?? null} name={signIn?.name ?? ''} onClose={closeSignIn} onRetry={signIn?.retry} olderComputer={signIn?.olderComputer} />

      <div className="prov-toolbar">
        <button type="button" className="settings-btn" onClick={openAdd}>
          <Plus size={14} />
          Add provider
        </button>
        <span className="prov-toolbar-actions">
          {computerMenu}
          <button
            type="button"
            className="settings-icon-btn"
            title={refreshing.busy ? 'Refreshing providers and models' : checkedLabel ? `Refresh providers and models (checked ${checkedLabel})` : 'Refresh providers and models'}
            aria-label="Refresh providers and models"
            aria-busy={refreshing.busy !== null}
            disabled={refreshing.busy !== null}
            onClick={refreshAll}
          >
            <RefreshCw size={14} className={refreshing.busy ? 'icon-spin' : undefined} />
          </button>
        </span>
      </div>
      {/* Another computer that refuses or does not answer a read says so above the list it showed last. */}
      {(pageError ?? refreshing.error ?? (remote && snapshots ? loadError : undefined)) && (
        <p className="prov-error">{pageError ?? refreshing.error ?? loadError}</p>
      )}
      {pageNotice && <p className="prov-notice">{pageNotice}</p>}

      {!snapshots ? (
        loadError && !loading ? (
          <div className="prov-load-error">
            <p className="prov-error">Provider status isn&apos;t available: {loadError}</p>
            <button type="button" className="settings-btn" onClick={() => void reload()}>
              Try again
            </button>
          </div>
        ) : (
          <p className="settings-muted prov-empty">Checking providers…</p>
        )
      ) : sorted.length === 0 ? (
        // Nothing to list: the empty editor alone, with the same Add provider as the heading.
        <div className="prov-pane is-empty">
          <div className="prov-pane-empty">
            <p>Add a provider to start threads with its models.</p>
            <button type="button" className="settings-btn" onClick={openAdd}>
              <Plus size={14} />
              Add provider
            </button>
          </div>
        </div>
      ) : (
        <div className="prov-pane">
          <div className="prov-pane-list">
            {sorted.map((snapshot) => (
              <ProviderListRow
                key={snapshot.instanceId}
                iconId={iconIdOf(snapshot)}
                name={snapshot.displayName}
                version={formatVersion(snapshot.binary?.version)}
                update={
                  snapshot.update && snapshot.update.kind !== 'notice' && !(snapshot.update.kind === 'advisory' && snapshot.update.manual)
                    ? {
                        label: `Update ${snapshot.displayName}${snapshot.update.latestVersion ? ` to ${formatVersion(snapshot.update.latestVersion)}` : ''}`,
                        busy: snapshot.install.state === 'installing',
                        // Mousse's own install or the owner's command; the editor shows the progress.
                        onClick: () => {
                          setSelectedId(snapshot.instanceId)
                          void guard(() => actionsFor(snapshot).update())
                        }
                      }
                    : undefined
                }
                status={describeStatus(snapshot)}
                enabled={snapshot.enabled.device}
                selected={selected?.instanceId === snapshot.instanceId}
                onSelect={() => {
                  if (revealModels?.instanceId !== snapshot.instanceId) setRevealModels(null)
                  setSelectedId(snapshot.instanceId)
                }}
                onToggle={(next) => guard(() => setEnabled(snapshot, next))}
              />
            ))}
          </div>
          <div className="prov-pane-editor">
            {selected && (
              <div key={selected.instanceId} className="prov-editor">
                {renderEditor(selected)}
              </div>
            )}
          </div>
        </div>
      )}

      <AddProviderDialog
        open={addOpen}
        snapshots={snapshots ?? []}
        addOptions={addOptions}
        replaceable={replaceable}
        handlers={addHandlers}
        onClose={() => setAddOpen(false)}
        onFinished={(instanceId) => {
          setSelectedId(instanceId)
          showModels(instanceId)
        }}
      />
    </div>
  )
}
