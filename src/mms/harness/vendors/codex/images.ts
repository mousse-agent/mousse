import { redactSecrets } from '../../../../shared/errors'
import { ImageRequestError, type GeneratedImage, type ImageModelFacts, type ImageRequestSpec } from '../../driver'
import { failureKind } from '../../imageFailure'

/** The picture model Codex's own `image_gen` tool asks for (seen on codex-cli 0.179.0). */
export const CODEX_IMAGE_MODEL = 'gpt-image-2'

/** ChatGPT plans without Codex's picture tool: it is offered on paid plans only. */
const UNPAID_PLANS: ReadonlySet<string> = new Set(['free', 'unknown'])

export function paidChatGptPlan(planType: string): boolean {
  return !UNPAID_PLANS.has(planType.toLowerCase())
}

/** The picture models a `GET <base>/models` answer lists; none when it isn't such a list. */
export function listedImageModels(answer: unknown): string[] {
  const data = (answer as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return []
  return [...new Set(data.flatMap((model: unknown) => {
    const id = (model as { id?: unknown } | null)?.id
    return typeof id === 'string' && /^gpt-image-[a-z0-9.-]{1,40}$/.test(id) ? [id] : []
  }))]
}

/** `ids` as an entry's picture models: Codex's own is the default where it is listed. The plan pays, so none has a price. */
export function codexImageModels(ids: readonly string[]): ImageModelFacts[] {
  const chosen = ids.includes(CODEX_IMAGE_MODEL) ? CODEX_IMAGE_MODEL : ids[0]
  return ids.map((id) => ({
    id,
    label: id.replace(/^gpt-image-/, 'GPT Image ').replace(/-([a-z])/g, (_, letter: string) => ` ${letter.toUpperCase()}`),
    price: { input: 0, output: 0 },
    ...(id === chosen ? { default: true as const } : {}),
    agentAccount: true
  }))
}

/** The longest a picture request may take before it is given up. */
const CODEX_IMAGE_TIMEOUT_MS = 180_000

/** The sizes the shapes of `make_image` are sent as; without a shape the model chooses (`auto`), as Codex sends it. */
const SIZE: Record<NonNullable<ImageRequestSpec['shape']>, string> = { square: '1024x1024', landscape: '1536x1024', portrait: '1024x1536' }

/**
 * One picture on a Codex entry, by the request Codex's own picture tool sends: `POST <base>/images/generations`, to the
 * ChatGPT backend with Codex's sign-in, or to the address of the entry's agreed route with its key. Sent once: a lost
 * connection may have made the picture, so nothing is sent again. The token is only the request's credential, never
 * kept, and left out of an error's text.
 */
export async function runCodexImage(
  request: ImageRequestSpec & { baseUrl: string; token: string; headers?: Record<string, string> },
  signal: AbortSignal,
  send: typeof fetch = fetch
): Promise<GeneratedImage> {
  signal.throwIfAborted()
  const failed = (kind: ImageRequestError['kind'], text: string) => new ImageRequestError(kind, redactSecrets(text, [request.token]))
  const limit = AbortSignal.timeout(CODEX_IMAGE_TIMEOUT_MS)
  let status: number
  let body: string
  try {
    const response = await send(`${request.baseUrl.replace(/\/+$/, '')}/images/generations`, {
      method: 'POST',
      headers: { ...request.headers, authorization: `Bearer ${request.token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ prompt: request.prompt, background: 'auto', model: request.model, quality: 'auto', size: request.shape ? SIZE[request.shape] : 'auto' }),
      redirect: 'error',
      signal: AbortSignal.any([signal, limit])
    })
    status = response.status
    body = await response.text()
  } catch (error) {
    signal.throwIfAborted()
    // Node's fetch keeps what went wrong in `cause`: an address never reached was sent nothing, anything else may have been.
    const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined
    const text = [error instanceof Error ? error.message : String(error), ...(typeof cause === 'string' ? [cause] : [])].join(' ')
    throw failed(failureKind(text) === 'unreachable' ? 'unreachable' : 'no_answer', text)
  }
  if (status !== 200) throw failed(failureKind(`${status}: ${body}`), `${status}: ${body}`)
  let data: unknown
  try {
    data = (JSON.parse(body) as { data?: Array<{ b64_json?: unknown }> }).data?.[0]?.b64_json
  } catch {
    // Not JSON: no picture in it.
  }
  if (typeof data !== 'string' || !data) throw failed('no_image', body.slice(0, 2000))
  return { mimeType: 'image/png', data }
}
