import { events } from '../bot-chat-scroll/preload'

// The bot chat's stand-in, with the real applet calls in it. Set before the renderer's modules load.
const page = window as unknown as { mousse: Record<string, unknown>; appletIpc: unknown }
const { mousse } = page
page.mousse = new Proxy(mousse, { get: (target, key: string) => (key === 'applets' ? page.appletIpc : target[key]) })
export { events }
