import { threadIdOfRequest } from '../../src/shared/newThreadId'
import { qualifyId } from '../../src/shared/threadRef'

/** The id the service gives the thread of a create, from its request; `otherwise` for a create without one. */
export async function idOfCreate(opts: { requestId?: string; node?: string } | undefined, otherwise = crypto.randomUUID() as string): Promise<string> {
  if (!opts?.requestId) return otherwise
  const id = await threadIdOfRequest(opts.requestId)
  return opts.node ? qualifyId(opts.node, id) : id
}
