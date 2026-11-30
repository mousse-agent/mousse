/**
 * Why a call to another computer failed is read from its code, in one fixed set of kinds (connecting, offline, busy,
 * didn't answer, access denied, update needed, may have happened), never from its words: the window gets the code and
 * details (`shared/ipcFailure.ts`). A thread that cannot be opened says its kind in a few fixed words, and only an
 * unreachable computer says it could not be reached.
 */
import { describe, expect, it } from 'vitest'
import {
  computerConnecting,
  computerForbidden,
  computerNeedsUpdate,
  computerOffline,
  computerOutdated,
  mayHaveHappened,
  translateNetError,
  type ComputerForbiddenReason
} from '../src/mms/bridge/routed/computerErrors'
import { computerFailureKind, computerFailureKindOfCode, isComputerUnreached } from '../src/shared/bridge/computerErrors'
import { serializeAppError } from '../src/shared/errors'
import { NetError, type NodeId } from '../src/shared/net'
import { openFailedLine } from '../src/renderer/components/ThreadOpening'
import { remoteReachRefusal } from '../src/mms/orchestrator/RemoteLaunchedThreads'

const computer = { node: 'nod_a' as NodeId, name: 'ANIMATRIX' }
const net = (code: string) => translateNetError(new NetError(code as never), computer, 'thread.snapshot')!
// As the window receives it: code, message and the allowed details, never the class.
const crossed = (error: { code: string; message: string; details?: unknown }) => ({ name: 'AppError', ...serializeAppError(error) })

describe('the kind a failed call to another computer names', () => {
  it('reads each of the router\'s errors by its code, as they arrive in a window', () => {
    const kinds: Array<[unknown, string]> = [
      [computerConnecting(computer), 'connecting'],
      [computerOffline(computer), 'offline'],
      [net('peer_offline'), 'offline'],
      [net('disabled'), 'offline'],
      [net('rate_limited'), 'busy'],
      [net('deadline_exceeded'), 'no_answer'],
      [computerNeedsUpdate(computer, 'there'), 'update'],
      [computerNeedsUpdate(computer, 'here'), 'update'],
      [computerOutdated(computer, 'thread.snapshot'), 'update'],
      [mayHaveHappened(computer, 'threads.rename'), 'uncertain']
    ]
    for (const [error, kind] of kinds) expect(computerFailureKind(crossed(error as never)), String((error as Error).message)).toBe(kind)
    const denied: ComputerForbiddenReason[] = ['blocked', 'setting_off', 'capability', 'not_connected', 'work_off', 'unknown']
    for (const reason of denied) expect(computerFailureKind(crossed(computerForbidden(computer, reason))), reason).toBe('denied')
  })

  it('gives "needs update" a code of its own, so it is not read as offline', () => {
    const cutOff = computerNeedsUpdate(computer, 'there')
    expect(cutOff.code).toBe('computer_needs_update')
    expect(crossed(cutOff).details).toEqual({ node: 'nod_a', name: 'ANIMATRIX', needsUpdate: 'there' })
    // It still cannot be reached now, like an offline computer or one still connecting.
    expect(isComputerUnreached(cutOff)).toBe(true)
    expect(isComputerUnreached(computerConnecting(computer))).toBe(true)
    expect(isComputerUnreached(net('rate_limited'))).toBe(false)
  })

  it('tells an agent the same: a computer cut off for its version is not called offline', () => {
    const refusal = remoteReachRefusal(computerNeedsUpdate(computer, 'there'), 'ANIMATRIX', 'the steer')
    expect(refusal.code).toBe('computer_needs_update')
    expect(refusal.message).toBe('ANIMATRIX needs a Mousse update. The steer did not reach it.')
    expect(remoteReachRefusal(computerConnecting(computer), 'ANIMATRIX', 'the steer').code).toBe('computer_offline')
  })

  it('names nothing from words alone, nor for a code other parts of the app share when no computer is named', () => {
    expect(computerFailureKind(undefined)).toBeUndefined()
    expect(computerFailureKind(new Error('ANIMATRIX is offline.'))).toBeUndefined()
    expect(computerFailureKind({ code: 'thread_not_found', message: 'Thread not found' })).toBeUndefined()
    // A provider's limit is not a busy computer.
    expect(computerFailureKind({ code: 'rate_limited', message: 'Usage limit reached.' })).toBeUndefined()
    // A code known to come from a call to another computer (a read of a bot's level there) is read alone.
    expect(computerFailureKindOfCode('rate_limited')).toBe('busy')
    expect(computerFailureKindOfCode('upgrade_required')).toBe('update')
  })

  it('gives the failure view a few fixed words, and "Couldn\'t reach" only when the computer was not reached', () => {
    expect(openFailedLine('ANIMATRIX', 'connecting')).toBe('ANIMATRIX is connecting')
    expect(openFailedLine('ANIMATRIX', 'busy')).toBe('ANIMATRIX is busy')
    expect(openFailedLine('ANIMATRIX', 'no_answer')).toBe("ANIMATRIX didn't answer")
    expect(openFailedLine('ANIMATRIX', 'denied')).toBe('Access denied on ANIMATRIX')
    expect(openFailedLine('ANIMATRIX', 'update')).toBe('Update needed')
    expect(openFailedLine('ANIMATRIX', 'offline')).toBe("Couldn't reach ANIMATRIX")
    expect(openFailedLine('ANIMATRIX', undefined)).toBe("Couldn't reach ANIMATRIX")
  })
})
