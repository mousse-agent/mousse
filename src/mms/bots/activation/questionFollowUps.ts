/**
 * The id of a held action's nudge row (`bm_<action>_n1`, `_n2`): rows builds before the needs-you slot posted to remind
 * the owner of an action waiting to be sent. Nothing posts them any more; the ones kept are read by this.
 */
export function actionNudgeId(messageId: string): string | undefined {
  return /^bm_(action_[a-zA-Z0-9-]+)_n[12]$/.exec(messageId)?.[1]
}
