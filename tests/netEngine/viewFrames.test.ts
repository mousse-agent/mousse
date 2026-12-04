/**
 * Pictures on an engine stream (`src/mms/netEngine/session/viewFrames.ts`): packed into a head and parts under one
 * message each, and put back together only whole, within the receiver's limits.
 */
import { describe, expect, it } from 'vitest'
import { FrameAssembler, sendFrame, type AssembledFrame } from '../../src/mms/netEngine/session/viewFrames'
import { encodeMessage, MessageReader, type EngineMessage } from '../../src/mms/netEngine/session/frame'

const PART = 16
const LIMITS = { maxParts: 4, maxBytes: 4 * PART }

/** The messages `sendFrame` writes, as they come off a stream. */
function sent(bytes: Uint8Array, at = 1): EngineMessage[] {
  const out: EngineMessage[] = []
  const reader = new MessageReader()
  sendFrame({ send: (header, parts) => void out.push(...reader.push(encodeMessage(header, parts))) }, bytes, { head: (pieces) => ({ t: 'head', at, pieces }), part: { t: 'part' } }, PART)
  return out
}

/** What an assembler gives for each message, as the receiver reads them. */
function receive(assembler: FrameAssembler<number>, messages: EngineMessage[]): Array<AssembledFrame<number>> {
  const whole: Array<AssembledFrame<number>> = []
  for (const message of messages) {
    const frame = message.header.t === 'head' ? assembler.start(message.header.at as number, message.header.pieces as number, message.parts[0]) : assembler.push(message.parts[0])
    if (frame) whole.push(frame)
  }
  return whole
}

const bytesOf = (length: number, fill = 7) => Buffer.alloc(length, fill)

describe('a picture sent in parts', () => {
  // Sizes around the part size: none, one byte, exactly one part, one over, and the receiver's most.
  it.each([
    [0, 1],
    [1, 1],
    [PART, 1],
    [PART + 1, 2],
    [4 * PART, 4]
  ])('of %i bytes crosses in %i message(s), each under the part size, and comes out whole', (length, messages) => {
    const picture = Buffer.from(Array.from({ length }, (_, at) => at % 251))
    const wire = sent(picture)
    expect(wire).toHaveLength(messages)
    expect(wire[0]!.header).toMatchObject({ t: 'head', pieces: messages })
    expect(wire.every((message) => message.parts.length === 1 && message.parts[0]!.byteLength <= PART)).toBe(true)
    const whole = receive(new FrameAssembler(LIMITS), wire)
    expect(whole).toHaveLength(1)
    expect(whole[0]!.meta).toBe(1)
    expect(Buffer.compare(whole[0]!.bytes, picture)).toBe(0)
  })
})

describe('a picture that is not whole', () => {
  it('is dropped when the next head comes before its last part, and the next picture comes out alone', () => {
    const first = sent(bytesOf(3 * PART, 1), 1)
    const second = sent(bytesOf(2 * PART, 2), 2)
    const whole = receive(new FrameAssembler(LIMITS), [...first.slice(0, 2), ...second])
    expect(whole.map((frame) => frame.meta)).toEqual([2])
    expect(whole[0]!.bytes.equals(bytesOf(2 * PART, 2))).toBe(true)
  })

  it('is dropped on reset, and its parts still to come complete nothing', () => {
    const assembler = new FrameAssembler<number>(LIMITS)
    const wire = sent(bytesOf(3 * PART), 1)
    expect(receive(assembler, wire.slice(0, 2))).toEqual([])
    expect(assembler.assembling).toBe(true)
    assembler.reset()
    expect(assembler.assembling).toBe(false)
    expect(receive(assembler, wire.slice(2))).toEqual([])
  })

  // A message with no binary part is not an empty part: the picture it belongs to is dropped, with its parts to come.
  it.each([
    ['its only part', 1],
    ['its first of three', 3]
  ])('is dropped when its head comes without %s', (_case, pieces) => {
    const assembler = new FrameAssembler<number>(LIMITS)
    expect(assembler.start(1, pieces, undefined)).toBeUndefined()
    expect(assembler.assembling).toBe(false)
    expect(receive(assembler, sent(bytesOf(3 * PART)).slice(1))).toEqual([])
  })

  it('is dropped when one of its parts comes without its bytes, and the parts after it complete nothing', () => {
    const assembler = new FrameAssembler<number>(LIMITS)
    const wire = sent(bytesOf(3 * PART), 1)
    expect(receive(assembler, wire.slice(0, 2))).toEqual([])
    expect(assembler.push(undefined)).toBeUndefined()
    expect(assembler.assembling).toBe(false)
    expect(receive(assembler, wire.slice(2))).toEqual([])
  })

  it('ignores a part with no picture in progress', () => {
    const assembler = new FrameAssembler<number>(LIMITS)
    expect(assembler.push(bytesOf(PART))).toBeUndefined()
    expect(receive(assembler, sent(bytesOf(PART), 3)).map((frame) => frame.meta)).toEqual([3])
  })
})

describe('a picture past the receiver’s limits', () => {
  // What a head may say: too many parts, none, or not a count. The parts that follow complete nothing either.
  it.each([
    ['more parts than the most', LIMITS.maxParts + 1],
    ['no parts', 0],
    ['a fraction of parts', 1.5],
    ['fewer than none', -1]
  ])('is dropped when its head says %s', (_case, pieces) => {
    const assembler = new FrameAssembler<number>(LIMITS)
    expect(assembler.start(1, pieces, bytesOf(1))).toBeUndefined()
    expect(assembler.assembling).toBe(false)
    expect(assembler.push(bytesOf(1))).toBeUndefined()
  })

  it('is dropped once its parts go over the most bytes, and the rest of its parts complete nothing', () => {
    const assembler = new FrameAssembler<number>({ maxParts: 4, maxBytes: 2 * PART })
    // Parts larger than the sender's usual size, so three of them pass the byte limit before the last.
    const big = bytesOf(PART + 1)
    expect(assembler.start(1, 3, big)).toBeUndefined()
    expect(assembler.push(big)).toBeUndefined()
    expect(assembler.assembling).toBe(false)
    expect(assembler.push(big)).toBeUndefined()
    // A picture within the limit after it comes out.
    expect(receive(assembler, sent(bytesOf(2 * PART), 2)).map((frame) => frame.meta)).toEqual([2])
  })
})
