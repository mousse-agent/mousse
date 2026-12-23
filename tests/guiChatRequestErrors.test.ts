import { describe, expect, it } from 'vitest'
import { guiChatRequestError, guiSendFailureAnswer } from '../src/main/mms/requestErrors'
import { HELLO_TIMEOUT_CODE, MmsProtocolError } from '../src/mms/protocol/client'
import { FrameTooLargeError } from '../src/mms/protocol/framing'

describe('GUI chat connection errors', () => {
  it.each(['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENOTCONN'])('explains %s without promising a rejected turn or safe replay', (code) => {
    const cause = Object.assign(new Error('private socket details'), { code })
    const error = guiChatRequestError(cause)
    expect(error.code).toBe('workspace_connection_lost')
    expect(error.message).toContain('turn may still be running')
    expect(error.message).not.toContain('private socket details')
    expect(error.errorInfo).toEqual({ category: 'unavailable', retryable: false })
    expect(error.cause).toBe(cause)
  })
  it('classifies the app closing its own connection (a quit during a turn) as a lost connection, not a refusal', () => {
    expect(guiChatRequestError(new Error('Client closed')).code).toBe('workspace_connection_lost')
    // The composer gives a prompt back only for a send answered as not taken.
    expect(guiSendFailureAnswer(new Error('Client closed')).answer).not.toHaveProperty('requestAcknowledged')
    expect(guiSendFailureAnswer(new MmsProtocolError('thread_busy', 'Busy')).answer.requestAcknowledged).toBe(false)
  })
  // Each way a send fails before its connection's handshake: nothing reached the service, so the window keeps the
  // message and sends it again once it reconnects. Never the generic error with a reference.
  it.each([
    ['the service did not answer the handshake', Object.assign(new Error('Hello timeout'), { code: HELLO_TIMEOUT_CODE })],
    ['the window has no open connection', Object.assign(new Error('Window MMS session is not connected'), { code: 'window_not_connected' })],
    ['the app has no open connection', Object.assign(new Error('MMS client not connected'), { code: 'not_connected' })],
    ['the reconnect took too long', Object.assign(new Error('MMS reconnect timed out after 90000ms'), { code: 'reconnect_timeout' })],
    ['the client was not connected', new Error('Not connected')],
    ['the connection closed during its handshake', new Error('Connection closed before hello')]
  ])('answers a send that never left (%s) as not taken, to send again once the window reconnects', (_name, cause) => {
    const { error, answer } = guiSendFailureAnswer(cause)
    expect(error.code).toBe('service_reconnecting')
    expect(error.errorInfo).toEqual({ category: 'unavailable', retryable: true })
    expect(error.message).not.toMatch(/Something went wrong|Reference/)
    expect(answer.requestAcknowledged).toBe(false)
  })
  it('treats a request the client stopped waiting for as one that may have happened', () => {
    const cause = new Error('Request timeout: orchestrator.send')
    const error = guiChatRequestError(cause)
    expect(error.code).toBe('outcome_uncertain')
    expect(error.message).toContain('may have arrived')
    expect(error.errorInfo).toEqual({ category: 'unavailable', retryable: true })
    expect(error.cause).toBe(cause)
  })
  it('answers a request too large to write with a plain line, as not taken, never an internal error', () => {
    for (const cause of [
      new FrameTooLargeError(5 * 1024 * 1024, 4 * 1024 * 1024),
      new MmsProtocolError('request_too_large', 'This message is too large to send.', undefined, { category: 'invalid', retryable: false })
    ]) {
      const error = guiChatRequestError(cause)
      expect(error.code).toBe('request_too_large')
      expect(error.message).toMatch(/too large to send/)
      expect(guiSendFailureAnswer(cause).answer.requestAcknowledged).toBe(false)
    }
  })
})
