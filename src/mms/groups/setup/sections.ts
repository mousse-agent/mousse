import type { GroupSetupSection } from './section'

/**
 * The parts a setup can have besides the Group, its channels and its bots, in the order their steps run: who may read
 * what comes first, and what posts by itself comes last.
 */
export const SECTION_ORDER = ['settings', 'access', 'reporting', 'targets', 'handoffs', 'tools', 'checkins'] as const
type SectionId = (typeof SECTION_ORDER)[number]

/**
 * Parts whose code is here but that no plan may use yet. Work that a bot hands to another channel is posted under its
 * owner's name, so it stays off until hosted checks show that it never counts as the owner's own word.
 */
export const SECTIONS_OFF: ReadonlySet<SectionId> = new Set(['handoffs'])

export function setupSections(parts: Partial<Record<SectionId, GroupSetupSection<any>>>, off: ReadonlySet<SectionId> = SECTIONS_OFF): GroupSetupSection[] {
  return SECTION_ORDER.flatMap((id) => {
    const section = parts[id]
    if (section && section.id !== id) throw new Error(`The setup section ${id} calls itself ${section.id}`)
    return section && !off.has(id) ? [section] : []
  })
}
