import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { InstanceSnapshot, StatusDescription } from '../../../shared/harness/status'
import type { ModelPrefsPatch, ProviderOperationEvent, TelemetrySetting } from '../../../shared/harness/types'
import { ChevronRight } from '../../lib/icons'
import { COLLAPSE_DETAILS_CLASS } from '../ui/Collapse'
import { ProviderIcon } from '../../lib/providerIcons'
import { ProvidersComputerContext } from '../../lib/providersComputer'
import { confirmNavigation } from '../../services/navigationGuards'
import { useAppStore } from '../../stores/appStore'
import { Segmented, SettingsAdvanced, SettingsRow } from '../settings/SettingsRow'
import { ArgsRow, EnvRow, ExecutableRow, PromptCacheHourRow, RollbackChip, SetupRow, TelemetryRow, UpdateChip, type InstanceActions } from './CliSections'
import { ProviderInfoSection, agentInfoRows, apiInfoRows } from './ProviderInfo'
import { VendorSettingsSection } from './VendorSettings'
import { ModelRouteRows } from './ModelRoute'
import { ProviderModelsSection, modelsSummary } from './ProviderModelsSection'
import { EditorSection, RemoveButton, useAsyncAction, useRelativeTime } from './parts'
import { DownloadedFilesRow, RegistrySourceRow, RemoveWithFilesButton, type RemoveOptions } from './RegistryAgents'
import { DRIVER_INFO, formatVersion, iconIdOf, isManagedSetup, modelsFreshness } from './providerView'

/** Agents whose subscription usage the Subscription usage page shows. */
const USAGE_DRIVERS: ReadonlySet<InstanceSnapshot['driver']> = new Set(['claude', 'codex', 'antigravity'])

/** Leaves Settings for the Usage page; an integrations draft is asked about first, as on any navigation. */
function openUsagePage() {
  void confirmNavigation().then((allowed) => { if (allowed) useAppStore.getState().setUsageOpen(true) })
}

/**
 * The editor's heading: the provider's logo and name, an available update, its version and delete
 * on the right. The status and the name live in Setup.
 */
export function EditorHeader({
  snapshot,
  removeLabel,
  removeHint,
  onRemove,
  update
}: {
  snapshot: InstanceSnapshot
  /** An available update's chip, beside the version. */
  update?: ReactNode
  removeLabel?: string
  removeHint?: string
  onRemove?: (options: RemoveOptions) => Promise<void>
}) {
  const removal = useAsyncAction()
  const version = formatVersion(snapshot.binary?.version)
  // An entry with downloaded files asks whether to delete them too; others confirm in place.
  const downloaded = snapshot.install.downloaded
  return (
    <section className="settings-group prov-editor-section">
      <div className="settings-group-head">
        <div className="settings-group-head-text">
          <h3 className="settings-group-title">
            <ProviderIcon providerId={iconIdOf(snapshot)} size={18} />
            {snapshot.displayName}
          </h3>
          {removal.error && <p className="settings-group-desc prov-error">{removal.error}</p>}
        </div>
        <div className="settings-group-action">
          {update}
          {version && <code className="prov-version">{version}</code>}
          {onRemove && removeLabel && (
            <span title={removeHint}>
              {downloaded ? (
                <RemoveWithFilesButton snapshot={snapshot} bytes={downloaded.bytes} label={removeLabel} onRemove={onRemove} />
              ) : (
                <RemoveButton label={removeLabel} disabled={removal.busy !== null} onRemove={() => void removal.run('remove', () => onRemove({ deleteFiles: false }))} />
              )}
            </span>
          )}
        </div>
      </div>
    </section>
  )
}

/** Whether the Behavior group under Advanced has a row to show (Telemetry, or the prompt cache switch). */
function hasBehaviorRows(snapshot: InstanceSnapshot): boolean {
  return Boolean(snapshot.telemetry || (snapshot.promptCacheHour && snapshot.promptCacheHour.basis !== 'subscription'))
}

/** Renames the instance; empty clears it back to the default. */
function DisplayNameRow({ snapshot, onRename }: { snapshot: InstanceSnapshot; onRename: (displayName: string | null) => Promise<void> }) {
  const rename = useAsyncAction()
  const [draft, setDraft] = useState(snapshot.displayName)
  useEffect(() => setDraft(snapshot.displayName), [snapshot.displayName])
  const commit = () => {
    const next = draft.trim()
    if (next === snapshot.displayName) return
    void rename.run('rename', () => onRename(next || null))
  }
  return (
    <SettingsRow
      title="Display name"
      anchor="providers-display-name"
      description={rename.error ? <span className="prov-error">{rename.error}</span> : undefined}
      control={
        <input
          className="settings-input"
          value={draft}
          disabled={rename.busy !== null}
          placeholder={DRIVER_INFO[snapshot.driver].label}
          aria-label="Display name"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
          }}
        />
      }
    />
  )
}

/**
 * The editor of one agent instance: an available update beside the version in the heading; Setup
 * (status with the account's Usage and Sign out, next step, its name), then Models; the rest (telemetry, the executable Mousse resolved, path and arguments,
 * environment) under a collapsed Advanced in titled groups, so most people never meet it.
 */
export function AgentEditor({
  snapshot,
  status,
  operation,
  actions,
  onRemove,
  onSaveModelPrefs,
  onRefreshModels,
  revealModels
}: {
  snapshot: InstanceSnapshot
  status: StatusDescription
  operation?: ProviderOperationEvent
  actions: InstanceActions
  onRemove?: (options: RemoveOptions) => Promise<void>
  onSaveModelPrefs: (patch: ModelPrefsPatch) => Promise<void>
  onRefreshModels: () => Promise<void>
  /** Opens Models each time it changes (after a sign-in, to show what is now connected). */
  revealModels?: number
}) {
  const info = DRIVER_INFO[snapshot.driver]
  const source = snapshot.config?.source?.kind === 'registry' ? snapshot.config.source : undefined
  const downloaded = snapshot.install.downloaded
  const managed = isManagedSetup(snapshot)
  // Another computer's entry: its own settings file and this computer's Usage page stay with that computer.
  const remote = Boolean(useContext(ProvidersComputerContext).node)
  return (
    <>
      <EditorHeader
        snapshot={snapshot}
        removeLabel={onRemove ? 'Remove provider' : undefined}
        removeHint={
          !onRemove
            ? undefined
            : managed
              ? 'Deletes this provider and its ChatGPT sign-in. The downloaded Codex stays unless you delete it too.'
              : snapshot.config?.home === 'private'
              ? `Deletes this provider from Mousse. The sign-in Mousse kept for it stays${snapshot.config.homePath ? ` at ${snapshot.config.homePath}` : ''}; sign out first if you want it removed.`
              : info.bundled
                ? 'Deletes this provider and the sign-in Mousse kept for it. Add it again any time.'
                : source
                  ? 'Deletes this provider from Mousse. Add it again any time.'
                : 'Deletes this provider from Mousse. Your CLI and its sign-in stay; add it again any time.'
        }
        onRemove={onRemove}
        update={info.bundled ? undefined : (
          <>
            <RollbackChip snapshot={snapshot} operation={operation} actions={actions} />
            <UpdateChip snapshot={snapshot} operation={operation} actions={actions} />
          </>
        )}
      />
      <EditorSection title="Setup">
        <SetupRow snapshot={snapshot} status={status} operation={operation?.kind === 'update' || operation?.kind === 'rollback' ? undefined : operation} actions={actions} updateRow={!info.bundled} onOpenUsage={!remote && USAGE_DRIVERS.has(snapshot.driver) ? openUsagePage : undefined} />
        {/* Codex's model provider comes from the config.toml on this computer, a managed entry's own included. */}
        {!remote && <ModelRouteRows snapshot={snapshot} />}
        {source && <RegistrySourceRow snapshot={snapshot} source={source} actions={actions} />}
        <DisplayNameRow snapshot={snapshot} onRename={(displayName) => actions.configure({ displayName })} />
      </EditorSection>
      <ModelsEditorSection snapshot={snapshot} onSave={onSaveModelPrefs} onRefresh={onRefreshModels} reveal={revealModels} />
      {/* Advanced: what the user can change, in titled groups; the read-only facts last, in Info. */}
      <SettingsAdvanced>
        {hasBehaviorRows(snapshot) && (
          <EditorSection title="Behavior">
            <TelemetryRow snapshot={snapshot} onSave={(telemetry) => actions.configure({ telemetry })} />
            <PromptCacheHourRow snapshot={snapshot} onSave={(promptCacheHour) => actions.configure({ promptCacheHour })} />
          </EditorSection>
        )}
        {/* A runtime that ships with Mousse has no executable, arguments, home or variables to set;
            a managed entry runs only the Codex Mousse downloaded, with Mousse's own settings. */}
        {!info.bundled && (downloaded || !managed) && (
          <EditorSection title="Runtime">
            {downloaded && <DownloadedFilesRow snapshot={snapshot} bytes={downloaded.bytes} onRemoveInstall={actions.removeInstall} />}
            {!managed && <ExecutableRow snapshot={snapshot} label={info.label} onSave={(binaryPath) => actions.configure({ binaryPath })} />}
            {!managed && <ArgsRow snapshot={snapshot} onSave={(args) => actions.configure({ args })} />}
          </EditorSection>
        )}
        {/* A managed Codex takes the entry's variables too (not its arguments, which could undo Mousse's own settings). */}
        {!info.bundled && (!managed || info.managedTakesEnv) && (
          <EditorSection title="Environment">
            <EnvRow snapshot={snapshot} onSave={(env) => actions.configure({ env })} />
          </EditorSection>
        )}
        {!remote && <VendorSettingsSection snapshot={snapshot} />}
        <ProviderInfoSection rows={agentInfoRows(snapshot)} />
      </SettingsAdvanced>
    </>
  )
}

/** Custom models only where the runtime can run one by id: the daemon says so; older daemons by driver. */
export function allowsCustomModels(snapshot: InstanceSnapshot): boolean {
  return snapshot.models.canAddCustom ?? DRIVER_INFO[snapshot.driver].customModels
}

export function ModelsEditorSection({
  snapshot,
  onSave,
  onRefresh,
  reveal
}: {
  snapshot: InstanceSnapshot
  onSave: (patch: ModelPrefsPatch) => Promise<void>
  onRefresh: () => Promise<void>
  /** Opens the section each time it changes; the user can close it again. */
  reveal?: number
}) {
  const ref = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (reveal && ref.current) ref.current.open = true
  }, [reveal])
  // How fresh the list is, in the summary's tooltip rather than on the page.
  const freshness = modelsFreshness(snapshot)
  const ago = useRelativeTime(freshness?.kind === 'updated' ? freshness.at : null)
  const freshnessTitle = !freshness ? undefined : freshness.kind === 'updated' ? `Updated ${ago}` : 'Cached list'

  // Collapsed by default, like Advanced; the summary keeps the counts in view while it is closed.
  return (
    <details ref={ref} className={`settings-advanced prov-models-section ${COLLAPSE_DETAILS_CLASS}`}>
      <summary>
        <ChevronRight size={14} aria-hidden="true" className="settings-advanced-chevron" />
        Models
        <span className="prov-models-summary" title={freshnessTitle}>{modelsSummary(snapshot.models.entries)}</span>
      </summary>
      <div className="settings-advanced-body">
        <section className="settings-group prov-editor-section" data-settings-anchor="providers-models">
          <p className="settings-group-desc">
            Favorites show first in the model picker. Hidden models are not offered anywhere in Mousse.
          </p>
          <div className="settings-group-rows">
            <div className="prov-models-wrap">
              <ProviderModelsSection
                snapshot={snapshot}
                allowCustom={allowsCustomModels(snapshot)}
                onSave={onSave}
                onRefresh={onRefresh}
              />
            </div>
          </div>
        </section>
      </div>
    </details>
  )
}

/**
 * The editor of a model API: header, its Setup row (and Move, where it now runs as an agent), then
 * Models, and its telemetry under Advanced.
 */
export function ApiEditor({
  snapshot,
  setup,
  banner,
  move,
  removeHint,
  onRemove,
  onSaveModelPrefs,
  onRefreshModels,
  onSaveTelemetry,
  revealModels
}: {
  snapshot: InstanceSnapshot
  setup: ReactNode
  /** The persistent Move banner of an entry whose old route is going away, above its Setup. */
  banner?: ReactNode
  move?: ReactNode
  removeHint?: string
  onRemove: () => Promise<void>
  onSaveModelPrefs: (patch: ModelPrefsPatch) => Promise<void>
  onRefreshModels: () => Promise<void>
  /** Saves the entry's telemetry setting; without it the row is not shown. */
  onSaveTelemetry?: (telemetry: TelemetrySetting) => Promise<void>
  /** Opens Models each time it changes (after a sign-in). */
  revealModels?: number
}) {
  return (
    <>
      <EditorHeader snapshot={snapshot} removeLabel="Remove provider" removeHint={removeHint} onRemove={onRemove} />
      {banner}
      <EditorSection title="Setup">
        {setup}
        {move}
      </EditorSection>
      <ModelsEditorSection snapshot={snapshot} onSave={onSaveModelPrefs} onRefresh={onRefreshModels} reveal={revealModels} />
      <SettingsAdvanced>
        {onSaveTelemetry && snapshot.telemetry && (
          <EditorSection title="Behavior">
            <TelemetryRow snapshot={snapshot} onSave={onSaveTelemetry} />
          </EditorSection>
        )}
        <ProviderInfoSection rows={apiInfoRows(snapshot)} />
      </SettingsAdvanced>
    </>
  )
}
