import type { SetupKey } from './groupSetup'

/** Work that one bot may give to a bot in another channel of the same Group. The owner agrees to each on the setup card. */
export type SetupHandoffs = { routes: { from: SetupKey; to: SetupKey }[] }

/** A bot in the one channel it answers in. */
export type HandoffSeat = { botId: string; channelId: string }
export type HandoffRoute = { from: HandoffSeat; to: HandoffSeat }
