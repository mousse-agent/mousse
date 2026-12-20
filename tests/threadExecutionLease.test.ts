import {
  mkdtempSync,
  openSync,
  closeSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  utimesSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isOwnerLive,
  isProcessAlive,
  PROCESS_INSTANCE_ID
} from '../src/mms/queue/processLiveness'
import { getExecutionLeasePath, getThreadDataMutationLockPath, heartbeatExecutionLease, isLeaseHeldByLivePeer, LOCK_CORRUPT_STALE_MS, LOCK_PUBLICATION_GRACE_MS, mayReclaimUnreadableLock, onExecutionLeaseReleased, releaseExecutionLease, releaseExecutionLeaseHandle, tryAcquireExecutionLease, tryReclaimStaleLease, withThreadDataMutationLock, type ThreadLeaseOwner } from '../src/mms/queue/ThreadExecutionLease'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'

describe('process liveness', () => {
  it('reports an unused high pid as dead', () => {
    // Extremely unlikely to be a live process.
    expect(isProcessAlive(2_147_000_000)).toBe(false)
    expect(isOwnerLive({ pid: 2_147_000_000, processInstanceId: 'x' })).toBe(false)
  })

  it('treats same pid with a different process instance id as not live', () => {
    expect(
      isOwnerLive({ pid: process.pid, processInstanceId: 'not-this-process-instance' })
    ).toBe(false)
  })
})

describe('ThreadExecutionLease', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mousse-lease-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('acquires atomically and refuses a second live owner', () => {
    const a = tryAcquireExecutionLease(dir, { source: 'owner-a', token: 'tok-a' })
    expect(a).not.toBeNull()
    expect(a!.owner.pid).toBe(process.pid)
    expect(a!.owner.token).toBe('tok-a')

    const b = tryAcquireExecutionLease(dir, { source: 'owner-b', token: 'tok-b' })
    expect(b).toBeNull()

    // Same-process held lease is not an *external* peer (orchestrator uses in-memory turn too).
    expect(isLeaseHeldByLivePeer(dir, 'other-token').held).toBe(false)
    expect(isLeaseHeldByLivePeer(dir, 'tok-a').held).toBe(false)

    // Simulate a live foreign owner via a short-lived child process pid.
    const { spawn } = require('child_process') as typeof import('child_process')
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true
    })
    try {
      const foreign: ThreadLeaseOwner = {
        pid: child.pid!,
        token: 'foreign-live',
        processInstanceId: 'foreign-instance',
        acquiredAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        source: 'peer'
      }
      // Release local first so file can be replaced for the peer simulation.
      releaseExecutionLeaseHandle(a!)
      writeFileSync(getExecutionLeasePath(dir), JSON.stringify(foreign, null, 2), 'utf-8')
      expect(isLeaseHeldByLivePeer(dir).held).toBe(true)
      expect(tryAcquireExecutionLease(dir, { token: 'us' })).toBeNull()
      // Must not delete a live foreign owner.
      expect(tryReclaimStaleLease(dir)).toBe(false)
    } finally {
      child.kill()
    }
  })

  it('ownership-checked release never deletes another owner lock', () => {
    const a = tryAcquireExecutionLease(dir, { token: 'mine' })!
    expect(releaseExecutionLease(dir, 'foreign-token')).toBe(false)
    expect(existsSync(getExecutionLeasePath(dir))).toBe(true)
    expect(releaseExecutionLease(dir, 'mine')).toBe(true)
    expect(existsSync(getExecutionLeasePath(dir))).toBe(false)
  })

  it('reclaims stale lease from a dead owner without touching live owners', () => {
    const lockPath = getExecutionLeasePath(dir)
    const stale: ThreadLeaseOwner = {
      pid: 2_147_000_001,
      token: 'dead-owner',
      processInstanceId: 'dead-instance',
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      source: 'stale'
    }
    writeFileSync(lockPath, JSON.stringify(stale, null, 2), 'utf-8')
    expect(tryReclaimStaleLease(dir)).toBe(true)
    expect(existsSync(lockPath)).toBe(false)

    const live = tryAcquireExecutionLease(dir, { token: 'live' })!
    // Simulate "reclaim" attempt against live owner — must fail.
    expect(tryReclaimStaleLease(dir)).toBe(false)
    expect(existsSync(lockPath)).toBe(true)
    // Second acquire while held must fail (same process, tracked token).
    expect(tryAcquireExecutionLease(dir, { token: 'other' })).toBeNull()
    releaseExecutionLeaseHandle(live)
  })

  it('heartbeats only when still the owner', () => {
    const handle = tryAcquireExecutionLease(dir, { token: 'hb' })!
    const before = handle.owner.heartbeatAt
    expect(heartbeatExecutionLease(handle)).toBe(true)
    expect(handle.owner.heartbeatAt >= before).toBe(true)

    // Forge a different owner file; heartbeat must refuse.
    const forged: ThreadLeaseOwner = {
      pid: process.pid,
      token: 'other',
      processInstanceId: PROCESS_INSTANCE_ID,
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString()
    }
    writeFileSync(getExecutionLeasePath(dir), JSON.stringify(forged, null, 2), 'utf-8')
    expect(heartbeatExecutionLease(handle)).toBe(false)
    expect((JSON.parse(readFileSync(getExecutionLeasePath(dir), 'utf-8')) as ThreadLeaseOwner).token).toBe('other')
    releaseExecutionLease(dir, 'other')
  })

  it('empty lock publication cannot be stolen during grace', () => {
    const lockPath = getExecutionLeasePath(dir)
    const fd = openSync(lockPath, 'wx')
    closeSync(fd) // empty file = mid-publication
    expect(mayReclaimUnreadableLock(lockPath)).toBe(false)
    expect(tryReclaimStaleLease(dir)).toBe(false)
    expect(tryAcquireExecutionLease(dir, { token: 'thief' })).toBeNull()
    expect(existsSync(lockPath)).toBe(true)
  })

  it('recent corrupt lock is held; old corrupt lock is reclaimed', () => {
    const lockPath = getExecutionLeasePath(dir)
    writeFileSync(lockPath, '{not-json', 'utf-8')
    const now = Date.now()
    // Recent corrupt: within stale threshold
    utimesSync(lockPath, new Date(now - LOCK_PUBLICATION_GRACE_MS - 100), new Date(now - LOCK_PUBLICATION_GRACE_MS - 100))
    expect(mayReclaimUnreadableLock(lockPath, now)).toBe(false)
    expect(tryReclaimStaleLease(dir)).toBe(false)

    // Old corrupt: past stale threshold
    const old = now - LOCK_CORRUPT_STALE_MS - 1_000
    utimesSync(lockPath, new Date(old), new Date(old))
    expect(mayReclaimUnreadableLock(lockPath, now)).toBe(true)
    expect(tryReclaimStaleLease(dir)).toBe(true)
    expect(existsSync(lockPath)).toBe(false)
    expect(tryAcquireExecutionLease(dir, { token: 'after-corrupt' })).not.toBeNull()
  })

  it('release does not unlink unreadable/new partial publication', () => {
    const lockPath = getExecutionLeasePath(dir)
    const held = tryAcquireExecutionLease(dir, { token: 'mine' })!
    releaseExecutionLeaseHandle(held)
    // New empty publication appears (another owner's wx race).
    const fd = openSync(lockPath, 'wx')
    closeSync(fd)
    // Caller still has the old token; must not delete the new empty file.
    expect(releaseExecutionLease(dir, 'mine')).toBe(false)
    expect(existsSync(lockPath)).toBe(true)
    expect(readFileSync(lockPath, 'utf-8').trim()).toBe('')
  })

  it('tells release listeners about a release, a stale reclaim, and a release that finds the lease gone', () => {
    const heard: string[] = []
    const stop = onExecutionLeaseReleased((threadDir) => heard.push(threadDir))
    try {
      const lockPath = getExecutionLeasePath(dir)
      releaseExecutionLeaseHandle(tryAcquireExecutionLease(dir, { token: 'plain' })!)
      expect(heard).toEqual([dir])

      const dead: ThreadLeaseOwner = { pid: 2_147_000_002, token: 'dead', processInstanceId: 'dead-instance', acquiredAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }
      writeFileSync(lockPath, JSON.stringify(dead), 'utf-8')
      expect(tryReclaimStaleLease(dir)).toBe(true)
      expect(heard).toHaveLength(2)

      writeFileSync(lockPath, '{not-json', 'utf-8')
      const old = Date.now() - LOCK_CORRUPT_STALE_MS - 1_000
      utimesSync(lockPath, new Date(old), new Date(old))
      expect(tryReclaimStaleLease(dir)).toBe(true)
      expect(heard).toHaveLength(3)

      // The holder's lease file was removed under it: its release still lets a waiter look again.
      tryAcquireExecutionLease(dir, { token: 'gone' })
      rmSync(lockPath)
      expect(releaseExecutionLease(dir, 'gone')).toBe(false)
      expect(heard).toHaveLength(4)

      // Another owner took the lease from this holder: its release leaves that owner's lease and still lets a waiter look.
      tryAcquireExecutionLease(dir, { token: 'taken' })
      const other: ThreadLeaseOwner = { pid: process.pid, token: 'other-owner', processInstanceId: 'other-instance', acquiredAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }
      writeFileSync(lockPath, JSON.stringify(other), 'utf-8')
      expect(releaseExecutionLease(dir, 'taken')).toBe(false)
      expect(heard).toHaveLength(5)
      expect(JSON.parse(readFileSync(lockPath, 'utf-8')).token).toBe('other-owner')
      rmSync(lockPath)
    } finally {
      stop()
    }
    releaseExecutionLeaseHandle(tryAcquireExecutionLease(dir, { token: 'after-stop' })!)
    expect(heard).toHaveLength(5)
  })
})

describe('thread-data mutation lock', () => {
  let home: string
  let store: ThreadDataStore

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-qmut-'))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it('is re-entrant for the same path', () => {
    const threadDir = store.getThreadDir(store.createThread('Reenter').id)
    const value = withThreadDataMutationLock(threadDir, () =>
      withThreadDataMutationLock(threadDir, () => 42)
    )
    expect(value).toBe(42)
  })

  it('never mutates without the lock when a live peer owns it', () => {
    const threadDir = store.getThreadDir(store.createThread('Busy lock').id)
    const { spawn } = require('child_process') as typeof import('child_process')
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true
    })
    try {
      writeFileSync(
        getThreadDataMutationLockPath(threadDir),
        JSON.stringify({
          pid: child.pid,
          processInstanceId: 'foreign',
          token: 'foreign-owner',
          acquiredAt: new Date().toISOString()
        })
      )
      let mutated = false
      expect(() =>
        withThreadDataMutationLock(threadDir, () => {
          mutated = true
        })
      ).toThrow(/mutation lock is busy/i)
      expect(mutated).toBe(false)
    } finally {
      child.kill()
    }
  })
})
