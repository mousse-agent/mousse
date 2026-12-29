import { Select } from '../ui/Select'

/** What New bot is made of, wherever a bot is made: a person's own bots, and a Group's. */
export const NEW_BOT_STEPS = ['Look', 'What it does']
/** The Look step's face: larger than Change look's, with the tiles still eight to a row at this width. */
export const LOOK_PREVIEW_SIZE = 150

export interface BotHome {
  node: string
  name: string
  offline?: boolean
  /** Why the bot can't live there: greyed, with this under its name. */
  unavailable?: string
}

/** Lives on: this computer (null) or another of the person's. An offline one is greyed. */
export function LivesOnRow({ node, computers, home, disabled, title, onPick }: {
  node: string | null
  computers: readonly BotHome[]
  /** The name of the computer picked, which stays shown when it leaves the list. */
  home?: string
  disabled?: boolean
  title: string
  onPick(node: string | null): void
}) {
  return <div className="bot-new-row">
    <span title="The computer that keeps the bot and does its work">Lives on</span>
    <Select ariaLabel="Computer the new bot lives on" size="small" value={node ?? ''} disabled={disabled} onChange={(value) => onPick(value || null)}
      title={title}
      options={[{ value: '', label: 'This computer' }, ...computers.map(({ node: value, name, offline, unavailable }) => ({
        value, label: offline ? `${name} · offline` : name, ...(offline || unavailable ? { disabled: true } : {}), ...(unavailable ? { description: unavailable } : {})
      })),
      ...(node && !computers.some((computer) => computer.node === node) ? [{ value: node, label: `${home} · no access`, disabled: true }] : [])]} />
  </div>
}
