/**
 * Whose words began a bot's running turn in a Group, as Mousse proved it from the Group and its own sealed records. Never
 * from a model, a message or a tool's arguments. `owner`: the owner's own words, now. `continued`: only for the bot that made
 * the Group, when a result comes back for work it gave in a chain that its owner began. It then holds another bot's words, so
 * nothing outside the Group opens for it. Absent: neither is proven, and only what every bot has holds.
 */
export type GroupTurnBegun = {
  by: 'owner' | 'continued'
  /** Read again right before each thing that rests on it. */
  still(): boolean
}
