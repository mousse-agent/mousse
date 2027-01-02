import { PILL_BEAD_SIZE, PILL_FRAME_REACH, type PillContentBounds, type PillSize, type PillSizeRequest } from '../../shared/pill'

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

/** The tallest menu the window's frame holds beside the bead. */
export const BOT_MENU_MAX_HEIGHT = PILL_FRAME_REACH.y - MENU_GAP - BEAD_INSET

/**
 * The bot list: one row per bot, and a separator between its groups (the owner's bots, the built-in ones, those of other
 * computers). A list taller than `BOT_MENU_MAX_HEIGHT` scrolls.
 */
export function botMenuHeight(rows: number, separators: number): number {
  return Math.min(MENU_FRAME + Math.max(rows, 1) * MENU_ROW + separators * MENU_SEPARATOR, BOT_MENU_MAX_HEIGHT)
}

/** More: the heading with the bot's face and name, Meeting notes…, Open Mousse, a separator, Hide the pill and Quit Mousse. */
export function moreMenuHeight(): number {
  return MENU_FRAME + MENU_HEADING + 4 * MENU_ROW + MENU_SEPARATOR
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
 * bead (`composer`). An open menu asks for the bead, the gap and the menu (`menu`): main grows the window toward the
 * side with more room and says which (`menuSide`). The menu keeps `BEAD_INSET` from the window's far edge for its
 * shadow, as the bead does inside its box.
 */
export function restSizeRequest({ size, expanded, menu, modeButtons, menuHeight }: PillLayoutInput): PillSizeRequest {
  const box = beadBox(size)
  if (!expanded && !menu) return { layout: 'bead', width: box, height: box, beadSize: box }
  const capsule = capsuleWidth(size, modeButtons) + 2 * BEAD_INSET
  if (!menu) return { layout: 'composer', width: capsule, height: box, beadSize: box }
  const menuWidth = (menu === 'bots' ? BOT_MENU_WIDTH : MORE_MENU_WIDTH) + 2 * BEAD_INSET
  return { layout: 'menu', width: Math.max(capsule, menuWidth), height: box + MENU_GAP + menuHeight + BEAD_INSET, beadSize: box }
}

/** A size request as one comparable key, so the same request is never sent twice. */
export function sizeKey(request: PillSizeRequest): string {
  return `${request.layout}:${request.width}x${request.height}:${request.beadSize}`
}

/**
 * Where a menu sits in the window main returned: on the side main chose (`menuSide`), next to the bead's box. Its left
 * edge lines up with the capsule's, at the bead's side of the window.
 */
export function menuPlacement(
  content: PillContentBounds,
  box: number,
  menuWidth: number,
  menuHeight: number
): { left: number; top: number } {
  const top = content.menuSide === 'above'
    ? Math.max(0, content.beadY - MENU_GAP - menuHeight)
    : content.beadY + box + MENU_GAP
  const mirrored = content.beadX > 0
  const left = mirrored
    ? Math.max(0, content.beadX + box - BEAD_INSET - menuWidth)
    : Math.min(content.beadX + BEAD_INSET, Math.max(0, content.width - menuWidth))
  return { left, top }
}

/** Quick chat's composer and the reply toast above or below it: the mockup's 360 px. */
export const COMPOSER_WIDTH = 360
/**
 * The composer is the drawn bead plus 2 px on each side, centred on the bead, so the face stays where it was at rest.
 * That leaves this much of the bead's box around it, for its shadow.
 */
const COMPOSER_INSET = 6
/** The bot composer's field grows to seven lines; past that it scrolls inside itself. */
export const COMPOSER_MAX_HEIGHT = 176
/** Between the composer and the toast. */
export const PANEL_GAP = 8

export function composerMinHeight(size: PillSize): number {
  return beadDiameter(size) + 4
}

export function composerHeightOf(size: PillSize, wanted: number): number {
  return Math.max(composerMinHeight(size), Math.min(Math.round(wanted), COMPOSER_MAX_HEIGHT))
}

/**
 * Quick chat's one size request: the composer, and the toast when one shows. One line high with no toast it is the
 * capsule's `composer` size. Taller, it asks for the `menu` layout: main keeps the bead where it is, grows the window
 * up or down toward the side with more room and says which (`menuSide`), and grows it sideways away from the nearer
 * edge, as the composer does. (Main's `toast` layout centres the window on the bead, which a composer that grows
 * sideways from the bead does not fit.)
 */
export function quickChatSizeRequest({ size, composerHeight, toastHeight }: { size: PillSize; composerHeight: number; toastHeight: number }): PillSizeRequest {
  const box = beadBox(size)
  const height = composerHeightOf(size, composerHeight) + 2 * COMPOSER_INSET + (toastHeight > 0 ? PANEL_GAP + Math.ceil(toastHeight) : 0)
  return { layout: height > box ? 'menu' : 'composer', width: COMPOSER_WIDTH + 2 * COMPOSER_INSET, height, beadSize: box }
}

/**
 * Where Quick chat's parts sit in the window main returned. The composer's first line stays on the bead; more lines
 * and the toast grow toward the side main chose, so with the bead near the bottom of the screen they rise above it.
 */
export function quickChatPlacement(content: PillContentBounds, size: PillSize, composerHeight: number, toastHeight: number): {
  left: number
  composerTop: number
  toastTop: number
} {
  const box = beadBox(size)
  const height = composerHeightOf(size, composerHeight)
  const left = content.beadX > 0 ? content.beadX + box - COMPOSER_INSET - COMPOSER_WIDTH : content.beadX + COMPOSER_INSET
  const above = content.menuSide === 'above'
  const composerTop = above ? content.beadY + box - COMPOSER_INSET - height : content.beadY + COMPOSER_INSET
  const toastTop = above ? composerTop - PANEL_GAP - toastHeight : composerTop + height + PANEL_GAP
  return { left: Math.max(0, left), composerTop, toastTop }
}

/**
 * A reply toast at rest, after Quick chat closed with a run going: the bead (or the hovered capsule), the gap and the
 * toast, on the side with room, as a menu is (`menuPlacement` places it).
 */
export function restToastSizeRequest({ size, expanded, modeButtons, toastHeight }: { size: PillSize; expanded: boolean; modeButtons: number; toastHeight: number }): PillSizeRequest {
  const box = beadBox(size)
  const width = Math.max(COMPOSER_WIDTH, expanded ? capsuleWidth(size, modeButtons) : 0) + 2 * BEAD_INSET
  return { layout: 'menu', width, height: box + MENU_GAP + Math.ceil(toastHeight) + BEAD_INSET, beadSize: box }
}

/** Meeting notes' start card, beside the bead as a menu is. */
export const MEETING_CARD_WIDTH = 300
/** Before the start card has been measured, the pill asks for this much room for it. */
export const MEETING_CARD_FALLBACK_HEIGHT = 200

/**
 * The start card's one size request: the bead, the gap and the card, on the side with room (`menuPlacement` places
 * it), as a menu is.
 */
export function meetingCardSizeRequest({ size, cardHeight }: { size: PillSize; cardHeight: number }): PillSizeRequest {
  const box = beadBox(size)
  return {
    layout: 'menu',
    width: MEETING_CARD_WIDTH + 2 * BEAD_INSET,
    height: box + MENU_GAP + Math.ceil(cardHeight) + BEAD_INSET,
    beadSize: box
  }
}
