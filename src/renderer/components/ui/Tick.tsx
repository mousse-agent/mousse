import type { ComponentProps } from 'react'
import '../../styles/tick.css'

/** The app's on/off mark, drawn by tick.css: a flat line that folds into a tick. A `Checkbox` is the bare mark; a `Switch` has it on its key. */
export function TickMark() {
  return (
    <svg className="tick-mark" viewBox="0 0 21 15" aria-hidden="true">
      <path />
    </svg>
  )
}

interface CheckboxProps extends Omit<ComponentProps<'input'>, 'type' | 'ref'> {
  /** Only some of what it stands for is chosen. */
  partial?: boolean
}

/** A choice to tick in a list, a form or a dialog. For a setting that is on or off, use `Switch`. */
export function Checkbox({ partial = false, className, ...input }: CheckboxProps) {
  return (
    <span className={`tick-box${className ? ` ${className}` : ''}`}>
      <input
        {...input}
        type="checkbox"
        ref={(element) => {
          if (element) element.indeterminate = partial
        }}
      />
      <TickMark />
    </span>
  )
}
