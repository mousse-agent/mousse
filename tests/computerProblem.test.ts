/**
 * A window reads why a call to another computer failed from its message alone (the code does not cross the window's
 * process boundary): each sentence the router makes names one problem, so a thread that cannot be opened says
 * Busy, Didn't answer, Access denied or Update needed, and only an unreachable computer says it could not be reached.
 */
import { describe, expect, it } from 'vitest'
import {
  computerForbidden,
  computerNeedsUpdate,
  computerOffline,
  computerOutdated,
  translateNetError,
  type ComputerForbiddenReason
} from '../src/mms/bridge/routed/computerErrors'
import { computerProblem } from '../src/shared/bridge/computerErrors'
import { NetError, type NodeId } from '../src/shared/net'
import { openFailedLine } from '../src/renderer/components/ThreadOpening'

const computer = { node: 'nod_a' as NodeId, name: 'ANIMATRIX' }
const crossed = (message: string) => `Error invoking remote method 'threads:select': Error: ${message}`
const net = (code: string) => translateNetError(new NetError(code as never), computer, 'thread.snapshot')!.message

describe('the problem a failed call to another computer names', () => {
  it('reads each of the router\'s sentences, as they arrive in a window', () => {
    expect(computerProblem(crossed(computerOffline(computer).message))).toBe('offline')
    expect(computerProblem(crossed(net('disabled')))).toBe('offline')
    expect(computerProblem(crossed(net('rate_limited')))).toBe('busy')
    expect(computerProblem(crossed(net('deadline_exceeded')))).toBe('no_answer')
    expect(computerProblem(crossed(computerNeedsUpdate(computer, 'there').message))).toBe('update')
    expect(computerProblem(crossed(computerNeedsUpdate(computer, 'here').message))).toBe('update')
    expect(computerProblem(crossed(computerOutdated(computer, 'thread.snapshot').message))).toBe('update')
    const denied: ComputerForbiddenReason[] = ['blocked', 'setting_off', 'capability', 'not_connected', 'work_off', 'unknown']
    for (const reason of denied) expect(computerProblem(crossed(computerForbidden(computer, reason).message)), reason).toBe('denied')
  })

  it('names nothing for a message that is not the router\'s', () => {
    expect(computerProblem(undefined)).toBeUndefined()
    expect(computerProblem(crossed('Thread not found'))).toBeUndefined()
  })

  it('gives the failure view a few fixed words, and "Couldn\'t reach" only when the computer was not reached', () => {
    expect(openFailedLine('ANIMATRIX', 'busy')).toBe('ANIMATRIX is busy')
    expect(openFailedLine('ANIMATRIX', 'no_answer')).toBe("ANIMATRIX didn't answer")
    expect(openFailedLine('ANIMATRIX', 'denied')).toBe('Access denied on ANIMATRIX')
    expect(openFailedLine('ANIMATRIX', 'update')).toBe('Update needed')
    expect(openFailedLine('ANIMATRIX', 'offline')).toBe("Couldn't reach ANIMATRIX")
    expect(openFailedLine('ANIMATRIX', undefined)).toBe("Couldn't reach ANIMATRIX")
  })
})
