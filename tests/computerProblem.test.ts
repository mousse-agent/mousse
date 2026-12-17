/**
 * Why a call to another computer failed is read from its code, in one fixed set of kinds (connecting, offline, busy,
 * didn't answer, access denied, update needed, may have happened), never from its words: the window gets the code and
 * details (`shared/ipcFailure.ts`). A thread that cannot be opened says its kind in a few fixed words, and only an
 * unreachable computer says it could not be reached.
 */
import { describe, expect, it } from 'vitest'
import { computerConnecting, computerNeedsUpdate, translateNetError } from '../src/mms/bridge/routed/computerErrors'
import { isComputerUnreached } from '../src/shared/bridge/computerErrors'
import { serializeAppError } from '../src/shared/errors'
import { NetError, type NodeId } from '../src/shared/net'

const computer = { node: 'nod_a' as NodeId, name: 'ANIMATRIX' }
const net = (code: string) => translateNetError(new NetError(code as never), computer, 'thread.snapshot')!
// As the window receives it: code, message and the allowed details, never the class.
const crossed = (error: { code: string; message: string; details?: unknown }) => ({ name: 'AppError', ...serializeAppError(error) })

describe('the kind a failed call to another computer names', () => {
  it('gives "needs update" a code of its own, so it is not read as offline', () => {
    const cutOff = computerNeedsUpdate(computer, 'there')
    expect(cutOff.code).toBe('computer_needs_update')
    expect(crossed(cutOff).details).toEqual({ node: 'nod_a', name: 'ANIMATRIX', needsUpdate: 'there' })
    // It still cannot be reached now, like an offline computer or one still connecting.
    expect(isComputerUnreached(cutOff)).toBe(true)
    expect(isComputerUnreached(computerConnecting(computer))).toBe(true)
    expect(isComputerUnreached(net('rate_limited'))).toBe(false)
  })
})
