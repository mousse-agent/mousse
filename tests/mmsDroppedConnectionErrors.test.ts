/**
 * A request in flight when this app drops its connection to the service (the service paused partway through a large
 * answer, or sent something this app could not read) fails as a lost connection: the window says the background
 * service stopped answering and a send is not offered back as a draft. Before, the request failed with the decoder's
 * own error, which windows showed as "Something went wrong ... Reference: <id>" (seen on a bot chat send while the
 * service stalled for about a minute).
 *
 * A fake service over a real socket, a real `LocalMmsClient`, and the error mapping each window request goes through.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { guiPlatformRequestError, guiSendFailureAnswer } from '../src/main/mms/requestErrors'
import { HELLO_TIMEOUT_CODE, LocalMmsClient } from '../src/mms/protocol/client'
import { envelopeFrames } from '../src/mms/protocol/envelopeChunks'
import { FrameDecoder, encodeFrame } from '../src/mms/protocol/framing'
import { MMS_PROTOCOL_CHUNK_BYTES, MMS_PROTOCOL_CHUNK_CAPABILITY, MMS_PROTOCOL_VERSION } from '../src/mms/protocol/types'

const ENVELOPE_TIMEOUT_MS = 150

/** A frame whose header is valid and whose body is not JSON. */
function malformedFrame(): Buffer {
  const body = Buffer.from('{not json', 'utf-8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

/** The frames of an answer large enough to be sent in chunks. */
function chunkedAnswer(id: string): Buffer[] {
  const body = Buffer.from(JSON.stringify({ kind: 'res', id, ok: true, result: { text: 'x'.repeat(MMS_PROTOCOL_CHUNK_BYTES * 3) } }), 'utf-8')
  return [...envelopeFrames(body, true)]
}

/** How the fake service answers a request, one row per way the connection can drop under it. */
const DROPS: Array<[string, (socket: Socket, id: string) => void]> = [
  ['the service pauses partway through a chunked answer', (socket, id) => { socket.write(chunkedAnswer(id)[0]) }],
  ['the service sends a frame that is not JSON', (socket) => { socket.write(malformedFrame()) }],
  ['the service sends an answer’s chunks out of order', (socket, id) => { socket.write(chunkedAnswer(id)[1]) }],
  ['the service closes the connection', (socket) => { socket.destroy() }]
]

describe('a request in flight when the connection to the service drops', () => {
  let dir: string
  let server: Server
  let client: LocalMmsClient
  let onRequest: (socket: Socket, id: string) => void

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mdc-'))
    const endpoint = join(dir, 's.sock')
    server = createServer((socket) => {
      const decoder = new FrameDecoder()
      socket.on('error', () => undefined)
      socket.on('data', (chunk) => {
        decoder.push(chunk)
        let frame: unknown
        while ((frame = decoder.shift()) !== null) {
          const message = frame as { kind: string; id?: string }
          if (message.kind === 'hello') {
            socket.write(encodeFrame({ kind: 'hello_ok', protocolVersion: MMS_PROTOCOL_VERSION, serverVersion: 'test', instanceId: 'fake', capabilities: [MMS_PROTOCOL_CHUNK_CAPABILITY], globalSequence: 0 }))
          } else if (message.kind === 'req') {
            onRequest(socket, message.id!)
          }
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(endpoint, resolve))
    client = new LocalMmsClient({ homeDir: dir, ownerToken: 'token', endpoint, clientType: 'test', envelopeTimeoutMs: ENVELOPE_TIMEOUT_MS })
    await client.connect()
  })

  afterEach(async () => {
    await client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  })

  it('still answers a whole chunked answer (control: the fake service and the chunks are sound)', async () => {
    onRequest = (socket, id) => { for (const frame of chunkedAnswer(id)) socket.write(frame) }
    await expect(client.request('bots.chat.send', {})).resolves.toMatchObject({ text: expect.any(String) })
  })

  it.each(DROPS)('%s: a window is told the service stopped answering, with no reference, and a send is not given back', async (_name, drop) => {
    onRequest = drop
    const cause = await client.request('bots.chat.send', {}).then(() => null, (error: unknown) => error)
    expect(cause).toBeInstanceOf(Error)
    expect(client.connected).toBe(false)

    const platform = guiPlatformRequestError(cause, 'bots.chat.send')
    expect(platform.code).toBe('service_connection_lost')
    expect(platform.message).not.toContain('Reference:')
    expect(platform.errorInfo).toMatchObject({ retryable: true })

    // A thread send whose connection dropped may have started its turn: it is never offered back as a draft.
    const send = guiSendFailureAnswer(cause)
    expect(send.error.code).toBe('workspace_connection_lost')
    expect(send.answer).not.toHaveProperty('requestAcknowledged')
  })
})

describe('a window request this app refused while its connection to the service was down or being opened again', () => {
  // `GuiMmsController`'s own refusals: nothing was written, so a bot chat send tries again with the same request id.
  it.each(['not_connected', 'window_not_connected', 'window_closing', 'reconnect_timeout', 'service_start_timeout', 'service_not_ready', 'service_exiting', 'service_exited', 'service_unresponsive', HELLO_TIMEOUT_CODE])('%s: never left, so the window may retry it, with no reference', (code) => {
    const platform = guiPlatformRequestError(Object.assign(new Error('MMS client not connected'), { code }), 'bots.chat.send')
    expect(platform.code).toBe('service_reconnecting')
    expect(platform.message).not.toContain('Reference:')
    expect(platform.errorInfo).toMatchObject({ retryable: true })
  })

  it('an update being installed, or this app stopping, is not', () => {
    for (const code of ['installing', 'stopped']) expect(guiPlatformRequestError(Object.assign(new Error('held'), { code }), 'bots.chat.send').code).not.toMatch(/^service_(connection_lost|reconnecting)$/)
  })
})
