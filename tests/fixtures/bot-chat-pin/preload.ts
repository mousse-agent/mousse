// A preload stand-in, set before the renderer's modules load: every `on…` returns an unsubscribe, every other call
// fails as if the service were offline. A worker's approvals are driven by hand through `approvals`: the first read
// waits until `release`, as a slow read of a worker's pending requests does, and `pending` tells the chat they changed.
const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => { throw new Error('offline') })
const group = (known: Record<string, unknown> = {}) => new Proxy(known, { get: (target, key: string) => target[key] ?? call(key) })
type Listener = (event: { threadId?: string }) => void
let release = () => {}
const firstRead = new Promise<void>((done) => { release = done })
export const approvals = {
  requests: [] as unknown[],
  listeners: [] as Listener[],
  release: () => release(),
  pending: (threadId: string) => { for (const listener of approvals.listeners) listener({ threadId }) }
}
const groups: Record<string, unknown> = {
  personalBots: group({ attachmentPath: async () => '' }),
  app: group({ setViewedBot: async () => undefined }),
  orchestrator: group({
    pendingQuestions: async () => { await firstRead; return approvals.requests },
    onQuestionsPending: (listener: Listener) => { approvals.listeners.push(listener); return () => {} }
  })
}
;(window as unknown as { mousse: unknown }).mousse = new Proxy(groups, { get: (target, key: string) => target[key] ?? group() })
