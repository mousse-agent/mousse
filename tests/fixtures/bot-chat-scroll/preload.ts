// A preload stand-in, set before the renderer's modules load: every `on…` returns an unsubscribe, every other call
// fails as if the service were offline. The bot's home thread (where its chat turn writes its reply) and its posted
// messages are driven by hand through `events`, as the window's thread and bot events would.
const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => { throw new Error('offline') })
const group = (known: Record<string, unknown> = {}) => new Proxy(known, { get: (target, key: string) => target[key] ?? call(key) })
type Listener = (event: never) => void
export const events = { added: [] as Listener[], updated: [] as Listener[], posted: [] as Listener[] }
const groups: Record<string, unknown> = {
  personalBots: group({
    attachmentPath: async () => '',
    onMessage: (listener: Listener) => { events.posted.push(listener); return () => {} }
  }),
  app: group({ setViewedBot: async () => undefined }),
  orchestrator: group({
    onThreadMessage: (listener: Listener) => { events.added.push(listener); return () => {} },
    onThreadMessageUpdated: (listener: Listener) => { events.updated.push(listener); return () => {} }
  })
}
;(window as unknown as { mousse: unknown }).mousse = new Proxy(groups, { get: (target, key: string) => target[key] ?? group() })
