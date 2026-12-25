/**
 * The computer whose Devices page this is, as its sentences name it: this one, or another of this person's computers
 * whose page is open here.
 */
export interface Place {
  /** "this computer", "Studio" */
  name: string
  /** The same at the start of a sentence. */
  start: string
  /** "here", "on Studio" */
  at: string
  other?: true
}

export const HERE: Place = Object.freeze({ name: 'this computer', start: 'This computer', at: 'here' })

export const placeOf = (name: string): Place => ({ name, start: name, at: `on ${name}`, other: true })
