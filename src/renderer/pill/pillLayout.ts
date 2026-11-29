import { PILL_BEAD_SIZE, type PillSize, type PillSizeRequest } from '../../shared/pill'

/**
 * The pill's geometry in CSS pixels. `PILL_BEAD_SIZE` is the bead's square in the window (48, 56 or 64): the drawn bead
 * (32, 40 or 48, the mockup's S, M and L) sits in it with `BEAD_INSET` on every side, which holds its drop shadow and
 * the signs that reach past its edge.
 */
export const BEAD_INSET = 8
/** The arrow beside the face that opens the bot list. */
export const ARROW_WIDTH = 18
/** The composer's round buttons (More, and the mode buttons later slices add). */
export const BUTTON_SIZE = 30
const BUTTON_GAP = 2
const CAPSULE_END_PAD = 5
/** Between the bead's box and a menu. */
export const MENU_GAP = 6
export const BOT_MENU_WIDTH = 220
export const MORE_MENU_WIDTH = 200
/** The shared menu (threads-context-menu): 4 px padding, a 1 px border, 30 px rows, a 9 px separator, a 26 px heading. */
const MENU_FRAME = 2 * (4 + 1)
const MENU_ROW = 30
const MENU_SEPARATOR = 9
const MENU_HEADING = 26

export type PillMenu = 'bots' | 'more'

export function beadBox(size: PillSize): number {
  return PILL_BEAD_SIZE[size]
}

export function beadDiameter(size: PillSize): number {
  return beadBox(size) - 2 * BEAD_INSET
}

/** The hovered capsule: the bead, the arrow, one button per mode button, then More. */
export function capsuleWidth(size: PillSize, modeButtons: number): number {
  const buttons = modeButtons + 1
  return beadDiameter(size) + ARROW_WIDTH + buttons * (BUTTON_SIZE + BUTTON_GAP) + CAPSULE_END_PAD
}

/** The bot list: one row per bot, and a separator between the owner's bots and the built-in ones when both are listed. */
export function botMenuHeight(rows: number, separators: number): number {
  return MENU_FRAME + Math.max(rows, 1) * MENU_ROW + separators * MENU_SEPARATOR
}

/** More: the heading with the bot's face and name, Open Mousse, a separator, Hide the pill and Quit Mousse. */
export function moreMenuHeight(): number {
  return MENU_FRAME + MENU_HEADING + 3 * MENU_ROW + MENU_SEPARATOR
}

export interface PillLayoutInput {
  size: PillSize
  /** The capsule shows: hovered, or a menu is open. */
  expanded: boolean
  menu: PillMenu | null
  modeButtons: number
  /** The open menu's height (`botMenuHeight` or `moreMenuHeight`). */
  menuHeight: number
}

/**
 * The one size request for what the pill shows at rest. The bead alone is its box. The capsule grows sideways from the
 * bead (`composer`). An open menu needs room above or below the bead; main centres a `composer` request on the bead,
 * so the request holds the menu's height on both sides and the pill draws it on the side with more room. Every menu
 * keeps `BEAD_INSET` from the window's edges for its shadow.
 */
export function restSizeRequest({ size, expanded, menu, modeButtons, menuHeight }: PillLayoutInput): PillSizeRequest {
  const box = beadBox(size)
  if (!expanded && !menu) return { layout: 'bead', width: box, height: box, beadSize: box }
  const capsule = capsuleWidth(size, modeButtons) + 2 * BEAD_INSET
  if (!menu) return { layout: 'composer', width: capsule, height: box, beadSize: box }
  const menuWidth = (menu === 'bots' ? BOT_MENU_WIDTH : MORE_MENU_WIDTH) + 2 * BEAD_INSET
  return { layout: 'composer', width: Math.max(capsule, menuWidth), height: box + 2 * (MENU_GAP + menuHeight + BEAD_INSET), beadSize: box }
}

/** A size request as one comparable key, so the same request is never sent twice. */
export function sizeKey(request: PillSizeRequest): string {
  return `${request.layout}:${request.width}x${request.height}:${request.beadSize}`
}

/**
 * Where a menu sits in the window main returned: above the bead's box when there is room for it there, else below.
 * Its left edge lines up with the capsule's, at the bead's side of the window.
 */
export function menuPlacement(
  content: { width: number; height: number; beadX: number; beadY: number },
  box: number,
  menuWidth: number,
  menuHeight: number
): { left: number; top: number } {
  const above = content.beadY - MENU_GAP - menuHeight
  const below = content.beadY + box + MENU_GAP
  const top = above >= 0 || below + menuHeight > content.height ? Math.max(0, above) : below
  const mirrored = content.beadX > 0
  const left = mirrored
    ? Math.max(0, content.beadX + box - BEAD_INSET - menuWidth)
    : Math.min(content.beadX + BEAD_INSET, Math.max(0, content.width - menuWidth))
  return { left, top }
}
