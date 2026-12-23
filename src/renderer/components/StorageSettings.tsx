import { useCallback, useEffect, useRef, useState } from 'react'
import { errorDiagnostic, knownAppError, normalizeAppError, parseErrorInfo, type AppErrorShape } from '../../shared/errors'
import { storagePolicyHasRule, type StoragePolicy, type WorktreeFolderStatus } from '../../shared/storage'
import { parseStoragePolicy, parseStoragePolicyReply } from '../../shared/storageReply'
import { StorageCleanupSection } from './storage/StorageCleanupSection'
import { StoragePolicyRows } from './storage/StoragePolicyRows'
import { StorageUsageSection } from './storage/StorageUsageSection'
import { WorktreeFolderRow } from './storage/WorktreeFolderRow'
import { BranchNamingGroup } from './storage/BranchNamingGroup'
import type { BranchNamingSettings } from '../../shared/settings'
import '../styles/storage.css'

/** `branches` and `onBranches`: Settings → Storage → Branches, saved with the rest of the settings. */
export function StorageSettings({ branches, onBranches }: { branches?: BranchNamingSettings; onBranches?: (next: BranchNamingSettings) => void | Promise<void> } = {}) {
  const [policy, setPolicy] = useState<StoragePolicy>()
  const [worktreeFolder, setWorktreeFolder] = useState<WorktreeFolderStatus>()
  const [folderRefusal, setFolderRefusal] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [usageKey, setUsageKey] = useState(0)
  const mounted = useRef(true)
  const busyRef = useRef(false)
  const inFlight = useRef<Promise<void> | null>(null)
  const reload = useCallback((): Promise<void> => {
    if (inFlight.current) return inFlight.current
    // An older service without the worktree folder: the row stays as it is.
    const folder = Promise.resolve().then(() => window.mousse.storage.worktreeFolder()).then(({ status }) => { if (mounted.current) setWorktreeFolder(status) }, () => undefined)
    const request = Promise.all([window.mousse.storage.policy(), folder]).then(([stored]) => {
      // A reply that does not look like a policy is refused before it reaches a control.
      const reply = parseStoragePolicyReply(stored)
      if (!mounted.current) return
      setPolicy(reply.policy)
    }).finally(() => { if (inFlight.current === request) inFlight.current = null })
    inFlight.current = request
    return request
  }, [])
  const showError = useCallback((cause: unknown) => {
    const shape = cause as Partial<AppErrorShape> | null
    const descriptor = shape && typeof shape.code === 'string' && typeof shape.message === 'string' && parseErrorInfo(shape.errorInfo)
      ? knownAppError(shape as AppErrorShape)
      : normalizeAppError(cause, 'storage_request_failed')
    console.error('Storage request failed', errorDiagnostic(descriptor, 'storage.request'))
    if (mounted.current) setError(descriptor.message)
  }, [])
  const showRefreshError = useCallback((cause: unknown) => {
    console.error('Storage refresh failed', errorDiagnostic(normalizeAppError(cause, 'storage_refresh_failed'), 'storage.inventory'))
    if (mounted.current) setError('Unable to refresh storage. Please try again.')
  }, [])
  useEffect(() => {
    mounted.current = true
    const refresh = () => {
      if (!document.hidden && !busyRef.current) void reload().catch(showRefreshError)
    }
    refresh()
    const timer = window.setInterval(refresh, 5000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      mounted.current = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [reload, showRefreshError])
  const run = async (work: () => Promise<unknown>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true); setError('')
    try {
      // Finish any older snapshot before the mutation; refresh afterwards.
      await inFlight.current?.catch(() => {})
      await work()
      await reload()
    } catch (cause) {
      showError(cause)
      await reload().catch(() => {})
    } finally {
      busyRef.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const savePolicy = (next: StoragePolicy) => void run(async () => {
    setPolicy(next)
    const saved = await window.mousse.storage.configure(next)
    if (mounted.current) setPolicy(parseStoragePolicy(saved.policy))
  })

  // The folder picker opens in the app; the daemon checks the folder and says why when it refuses one.
  // A folder the daemon refuses is named in the row, with why (a drive that can't store file permissions, say).
  const chooseWorktreeFolder = () => void run(async () => {
    setFolderRefusal('')
    try {
      const chosen = await window.mousse.storage.chooseWorktreeFolder()
      if (chosen && mounted.current) setWorktreeFolder(chosen.status)
    } catch (cause) {
      const shape = cause as Partial<AppErrorShape> | null
      if (shape?.code !== 'invalid_worktree_folder' || typeof shape.message !== 'string') throw cause
      if (mounted.current) setFolderRefusal(shape.message)
    }
  })
  const resetWorktreeFolder = () => void run(async () => {
    setFolderRefusal('')
    const { status } = await window.mousse.storage.resetWorktreeFolder()
    if (mounted.current) setWorktreeFolder(status)
  })

  const hasRule = Boolean(policy && storagePolicyHasRule(policy))

  // Space first, then the cleanup that frees it; the rules that clean up on their own follow.
  return <section className="settings-section storage-settings">
    <StorageUsageSection refreshKey={usageKey} />
    <StorageCleanupSection hasRule={hasRule} onDone={() => { setUsageKey((key) => key + 1); void reload().catch(showRefreshError) }} />

    <StoragePolicyRows
      policy={policy}
      busy={busy}
      onPolicy={savePolicy}
      worktreeFolder={<WorktreeFolderRow status={worktreeFolder} busy={busy} refusal={folderRefusal} onChoose={chooseWorktreeFolder} onReset={resetWorktreeFolder} />}
      branches={onBranches && <BranchNamingGroup value={branches} onChange={onBranches} />}
    />
    {error && <p className="storage-error" role="alert">{error}</p>}
  </section>
}
