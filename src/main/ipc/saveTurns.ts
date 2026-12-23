/** The save to each other computer that runs or waits last: the next one to that computer starts after it. */
const savesByComputer = new Map<string, Promise<unknown>>()

/**
 * Runs `save` after every save to `node` asked before it. That computer writes one large save from this computer at a
 * time and refuses the next meanwhile (this computer's service sends a large file ahead of the call), so tabs saved
 * together, or closed together, take turns instead of one failing.
 */
export function afterEarlierSaves<T>(node: string, save: () => Promise<T>): Promise<T> {
  const earlier = savesByComputer.get(node) ?? Promise.resolve()
  const run = earlier.then(save, save)
  const settled = run.catch(() => undefined)
  savesByComputer.set(node, settled)
  void settled.then(() => { if (savesByComputer.get(node) === settled) savesByComputer.delete(node) })
  return run
}
