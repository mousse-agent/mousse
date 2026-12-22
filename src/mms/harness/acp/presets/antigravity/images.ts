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

/** The tools of a picture's run: its one subagent, that one's one picture, and the subagent's answer to the agent. */
export class AntigravityPictureTools {
  /** The calls let through, by id: a later report of one may leave its name out. */
  private readonly calls = new Map<string, string>()

  /** The subagent was called, and started: from here on a picture may have been made and counted. */
  asked = false

  readonly allows = (tool: OneShotTool): boolean => {
    const id = tool.toolCallId
    if (!id) return false
    const name = tool.name ?? this.calls.get(id)
    if (name === 'send_message') return this.let(id, name)
    if (name !== 'invoke_subagent' && name !== 'generate_image') return false
    const type = (tool.rawInput as { TypeName?: unknown } | null | undefined)?.TypeName
    if (name === 'invoke_subagent' && type !== undefined && type !== 'image-generator') return false
    // One subagent and one picture: a second call of either is another request.
    if ([...this.calls].some(([other, called]) => called === name && other !== id)) return false
    this.asked = name === 'generate_image' || tool.status !== 'failed'
    return this.let(id, name)
  }

  private let(id: string, name: string): true {
    this.calls.set(id, name)
    return true
  }
}

const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' } as const

/**
 * Looks for the picture in a session's folder: a file that is one by its first bytes and has the same size as at the
 * look before, so one still being written is left for the next. `last`: nothing writes there any more.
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
        if (type) return { mimeType: MIME[type], data: bytes.toString('base64') }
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

/** Why a run made no picture: before the subagent was called nothing was, so another account may be asked. */
export function pictureFailure(asked: boolean, failure: unknown, text: string): ImageRequestError {
  const code = failure instanceof AppError ? failure.code : undefined
  const detail = failure === undefined ? text : failure instanceof Error ? failure.message : String(failure)
  if (!asked) return new ImageRequestError(code === 'signed_out' ? 'signed_out' : code === 'rate_limited' ? 'busy' : 'unsupported', detail)
  if (failure === undefined) return new ImageRequestError('no_image', detail)
  // The agent ended, or ran out of time, while its subagent worked.
  return new ImageRequestError(!code || code === 'timeout' ? 'no_answer' : 'failed', detail)
}
