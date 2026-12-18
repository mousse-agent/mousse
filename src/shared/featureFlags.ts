/** Profile-local Net rollout intent; never installation-wide MousseConfigStore features. */
export interface NetFeatureFlags {
  netBridge: boolean
  netSpaces: boolean
  /**
   * This computer sends the actions of a thread that another of the user's computers runs to that
   * computer (the router in `mms/bridge/routed/ThreadRouter.ts`), and lists those threads with this
   * computer's own. On by default, since the window shows them like local ones; it has an effect
   * only while `netBridge` is on.
   */
  netBridgeThreads: boolean
}
export const DEFAULT_NET_FEATURE_FLAGS: Readonly<NetFeatureFlags> = Object.freeze({
  netBridge: false,
  netSpaces: false,
  netBridgeThreads: true
})
