// The bench's stand-in for the desktop's system confirmation of a Group change (src/main/ipc/groupConsent.ts), and for
// every other native dialog of a run that has no display. It is SIMULATED: no Touch ID, no person, no OS check. Nothing in
// the app changes: the app asks its dialog as always, and this answers in the bench's own entry (desktop-main.mjs).
//
// - Cancel, the dialog's own default (`cancelId: 0`), is the answer unless a step armed a Confirm.
// - A Confirm goes only to the Group confirmation, only once for each time a step armed it, and never to anything else.
// - Every answer to the Group confirmation is logged as `SIMULATED system confirmation (bench stand-in, not Touch ID)`
//   and counted, so the report can say how many there were.
// - Every other dialog is answered as before: its first button, logged as `native dialog`.

/** The words of the app's own dialog, which tell it from every other (groupConsent.ts). */
export const GROUP_CONFIRMATION = 'Confirm this Group change in Mousse?'
export const SIMULATED = 'SIMULATED system confirmation (bench stand-in, not Touch ID)'

export function consentStandIn(log = (line) => console.error(line)) {
  let armed = false
  const answers = { confirmed: 0, cancelled: 0, others: 0 }
  /** The options of a showMessageBox call, whether a window came first or not. */
  const optionsOf = (args) => args.find((arg) => arg && typeof arg === 'object' && typeof arg.message === 'string')
  return {
    answers,
    /** The next Group confirmation, and only that one, is answered with Confirm. */
    arm() { armed = true },
    disarm() { armed = false },
    get armed() { return armed },
    /**
     * The answer to one dialog call: `{ response }` for showMessageBox, the button's number for the synchronous ones, and
     * `confirm`, whether this is the one Confirm a step armed.
     */
    answer(name, args) {
      const options = optionsOf(args)
      if (name === 'showMessageBox' && options?.message === GROUP_CONFIRMATION && Array.isArray(options.buttons) && options.buttons[1] === 'Confirm') {
        const confirm = armed
        armed = false
        answers[confirm ? 'confirmed' : 'cancelled']++
        log(`${SIMULATED}: ${confirm ? 'Confirm' : 'Cancel'}`)
        return { response: confirm ? 1 : 0, confirm }
      }
      answers.others++
      log(`native dialog: ${name} ${JSON.stringify(args.filter((arg) => typeof arg === 'string' || arg?.message))}`)
      return { response: 0, confirm: false }
    },
  }
}
