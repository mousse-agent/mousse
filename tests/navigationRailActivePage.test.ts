import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))

import { escapeLeavesRailPage } from '../src/renderer/lib/railPages'
import { useCommandRegistry } from '../src/renderer/commands/commandRegistry'

const closed = { scheduledOpen: false, usageOpen: false, settingsOpen: false }

describe('Escape on a rail page', () => {
  const field = { closest: (selector: string) => (selector.includes('input') ? {} : null) }
  const button = { closest: () => null }
  const esc = (over: Partial<Parameters<typeof escapeLeavesRailPage>[0]> = {}) => ({
    key: 'Escape',
    defaultPrevented: false,
    target: button as unknown as EventTarget,
    ...over
  })

  beforeEach(() => useCommandRegistry.setState({ overlays: [] }))

  it('leaves the key to whatever else wants it', () => {
    const page = { ...closed, scheduledOpen: true }
    expect(escapeLeavesRailPage(esc(), closed)).toBe(false)
    expect(escapeLeavesRailPage(esc(), { ...closed, settingsOpen: true })).toBe(false)
    expect(escapeLeavesRailPage(esc({ key: 'Enter' }), page)).toBe(false)
    expect(escapeLeavesRailPage(esc({ defaultPrevented: true }), page)).toBe(false)
    expect(escapeLeavesRailPage(esc({ isComposing: true }), page)).toBe(false)
    expect(escapeLeavesRailPage(esc({ target: field as unknown as EventTarget }), page)).toBe(false)
    useCommandRegistry.setState({ overlays: ['palette'] })
    expect(escapeLeavesRailPage(esc(), page)).toBe(false)
  })
})
