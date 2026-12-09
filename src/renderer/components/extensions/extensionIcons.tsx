import { forwardRef } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import PuzzleIcon from '@hugeicons/core-free-icons/PuzzleIcon'
import type { IconComponent, IconProps } from '../../lib/icons'

/** The Extensions glyph (Hugeicons puzzle piece), drawn like every icon in lib/icons. */
export const Puzzle: IconComponent = forwardRef<SVGSVGElement, IconProps>(function Puzzle({ size = 16, stroke, strokeWidth, className = '', ...props }, ref) {
  return <HugeiconsIcon
    ref={ref}
    icon={PuzzleIcon}
    size={size}
    strokeWidth={strokeWidth === undefined ? (typeof stroke === 'number' ? stroke : 1.5) : Number(strokeWidth)}
    aria-hidden={props['aria-label'] ? undefined : true}
    data-icon-library="hugeicons"
    className={`mousse-icon ${className}`.trim()}
    {...props}
  />
})
Puzzle.displayName = 'Puzzle'
