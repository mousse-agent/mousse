import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LlmModelOption } from '../../../../../shared/settings'
import { botModelTier } from '../../../../../shared/bots/personal/modelTiers'
import { AppError } from '../../../../../shared/errors'
import { lowestReasoningLevel } from '../../../../../shared/modelVariants'
import { imageTypeOf } from '../../../../bots/images/pictures'
import { modelCatalog } from '../../../../models/modelCatalog'
import { ImageRequestError, type GeneratedImage, type ImageModelFacts, type ImageRequestSpec } from '../../../driver'
import type { OneShotTool } from '../../session'

/**
 * Pictures on an Antigravity entry. `agy` has no request for one: its agent hands the work to its own `image-generator`
 * subagent, which calls `generate_image` and leaves the file in the session's folder in `agy`'s app data (seen on agy
 * 1.6.2: a 1024×1024 JPEG in 26 seconds). So Mousse runs one sealed request that may use those tools only, takes the
 * first whole picture and ends the run (`AntigravityProviderService.generateImage`).
 */

/** What `agy` says its `generate_image` runs on. The plan pays, so it has no price. */
export const ANTIGRAVITY_IMAGE_MODELS: readonly ImageModelFacts[] = Object.freeze([
  Object.freeze({ id: 'nano-banana', label: 'Nano Banana', price: { input: 0, output: 0 }, default: true as const, agentAccount: true as const })
])

/** The `AspectRatio` each shape of `make_image` is, as `agy` names them. */
const RATIO: Record<NonNullable<ImageRequestSpec['shape']>, string> = { square: '1:1', landscape: '3:2', portrait: '2:3' }

/** The prompt of a picture's run. The subagent may try an image three times unless it is told to keep the first. */
export function antigravityPicturePrompt(spec: Pick<ImageRequestSpec, 'prompt' | 'shape'>): string {
  return [
    'Call invoke_subagent once, with TypeName "image-generator", Role "Image Generator" and, as its Prompt, the text between the two lines of dashes, word for word. Make no other call.',
    '---',
    `Call generate_image once${spec.shape ? `, with AspectRatio "${RATIO[spec.shape]}"` : ''}, and keep the picture it makes. The picture:`,
    spec.prompt,
    '---'
  ].join('\n')
}

const TIERS = ['small', 'standard', 'frontier', 'unknown'] as const

/** The model that passes a picture's request on: the smallest the account lists, at its lowest level. */
export function antigravityPictureAgent(models: readonly LlmModelOption[]): string | undefined {
  const rank = (model: LlmModelOption) => TIERS.indexOf(botModelTier(model.id, modelCatalog()))
  const model = [...models].sort((a, b) => rank(a) - rank(b))[0]
  const effort = lowestReasoningLevel(model?.efforts)
  return model && (effort ? `${model.id}:${effort}` : model.id)
}

/**
 * The tools of a picture's run: its one subagent, that one's one picture, and what the subagent answers the agent. A
 * message goes only between the agents of the run, each of whose own tools is checked here too.
 */
export class AntigravityPictureTools {
  /** The calls let through, by session and id: a later report of one may leave its name and arguments out. */
  private readonly calls = new Map<string, string>()

  /** The subagent was called, and is not reported as failed. */
  private called = false

  /** A picture was started, or a call ran that may have started one. Never taken back. */
  started = false

  /** A picture may have been made and counted. */
  get asked(): boolean {
    return this.started || this.called
  }

  readonly allows = (tool: OneShotTool, sessionId = ''): boolean => {
    // An id is a call's own only in its session, and the subagent has another.
    const id = `${sessionId} ${tool.toolCallId}`
    const name = tool.name ?? this.calls.get(id)
    if (tool.toolCallId && name && this.may(id, name, tool)) {
      this.calls.set(id, name)
      if (name === 'invoke_subagent') this.called = tool.status !== 'failed'
      if (name === 'generate_image') this.started = true
      return true
    }
    // Refused, but it ran already: one that names no tool, or one of these two, may have been a picture's.
    const ran = tool.status === 'in_progress' || tool.status === 'completed'
    if (ran && (!name || name === 'invoke_subagent' || name === 'generate_image')) this.started = true
    return false
  }

  private may(id: string, name: string, tool: OneShotTool): boolean {
    const called = (what: string) => [...this.calls].find(([, call]) => call === what)?.[0]
    if (name === 'send_message') return called('invoke_subagent') !== undefined
    if (name !== 'invoke_subagent' && name !== 'generate_image') return false
    // One subagent and one picture: a second call of either is another request.
    const first = called(name)
    if (first !== undefined && first !== id) return false
    if (name === 'generate_image') return true
    // Named as the image one, now or when this call was let through.
    const type = (tool.rawInput as { TypeName?: unknown } | null | undefined)?.TypeName
    return type === undefined ? first === id : type === 'image-generator'
  }
}

const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const

/**
 * Whether a file of each type is all there. A PNG and a JPEG are read part by part, by the length each part gives: one
 * may hold a smaller picture (a preview), whose end is not the file's.
 */
const WHOLE: Record<keyof typeof MIME, (bytes: Buffer) => boolean> = {
  png: (bytes) => {
    for (let at = 8; at + 12 <= bytes.length; at += 12 + bytes.readUInt32BE(at))
      if (bytes.toString('latin1', at + 4, at + 8) === 'IEND') return true
    return false
  },
  jpg: (bytes) => {
    for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff; at += 2 + bytes.readUInt16BE(at + 2))
      if (bytes[at + 1] === 0xda) return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9
    return false
  },
  webp: (bytes) => bytes.length >= bytes.readUInt32LE(4) + 8
}

/**
 * Looks for the picture in a session's folder: a file that is one by its first bytes, is all there and has the same size
 * as at the look before, so one still being written is left for the next. `last`: nothing writes there any more.
 */
export function pictureIn(folder: string): (last?: boolean) => GeneratedImage | undefined {
  const sizes = new Map<string, number>()
  return (last = false) => {
    for (const name of namesIn(folder)) {
      const path = join(folder, name)
      try {
        const stats = lstatSync(path)
        if (!stats.isFile() || !stats.size) continue
        if (!last && sizes.get(name) !== stats.size) {
          sizes.set(name, stats.size)
          continue
        }
        const bytes = readFileSync(path)
        const type = imageTypeOf(bytes)
        if (type && type !== 'gif' && WHOLE[type](bytes)) return { mimeType: MIME[type], data: bytes.toString('base64') }
      } catch {
        // Gone or not readable yet: the next look.
      }
    }
    return undefined
  }
}

/** The sessions of the subagents a session started: `agy` keeps a record of each under its folder. */
export function subagentSessions(folder: string): string[] {
  return namesIn(join(folder, '.system_generated', 'subagents')).flatMap((name) => (name.endsWith('.json') ? [name.slice(0, -5)] : []))
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

/**
 * Why a run gave no picture. Another account may be asked only when none can have been made: no call that makes one was
 * seen (`asked`), and the agent answered or was never `sent` the request. After a lost connection it may have been.
 */
export function pictureFailure(run: { asked: boolean; sent: boolean; failure?: unknown; text: string }): ImageRequestError {
  const { asked, sent, failure, text } = run
  const answered = failure === undefined
  const code = failure instanceof AppError ? failure.code : undefined
  const detail = answered ? text : failure instanceof Error ? failure.message : String(failure)
  const lost = !answered && (!code || code === 'timeout' || code === 'protocol')
  if (lost && (asked || sent)) return new ImageRequestError('no_answer', detail)
  if (asked) return new ImageRequestError(answered ? 'no_image' : 'failed', detail)
  return new ImageRequestError(code === 'signed_out' ? 'signed_out' : code === 'rate_limited' ? 'busy' : 'unsupported', detail)
}
