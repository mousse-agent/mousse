/**
 * What the protocol handlers need to know about the terminals other computers opened on this one
 * (`bridge/routed/terminals.ts`). A profile without Bridge has none, and every terminal is its own.
 */
export interface RoutedTerminalsPort {
  /** The computer that opened this terminal, if another computer did. */
  holderOf(ptyId: string): { node: string; name: string; openedAt: number } | undefined
  /** The terminal is being stopped by a person on this computer, not by the device that opened it. */
  stoppedByOwner(ptyId: string): void
  /** How many terminals are open for these computers. */
  openOf(nodes: readonly string[]): number
  /** The newest input number the owner applied from `node` for a terminal (0 when none). */
  lastSeq(node: string, ptyId: string): number
}
