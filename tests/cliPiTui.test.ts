import { describe, expect, it, vi } from 'vitest'
import { canUsePiTui } from '../src/cli/interactive/piTui'

describe('CLI pi-tui capability detection', () => {
  const tty = {
    stdin: { isTTY: true, setRawMode: vi.fn() },
    stdout: { isTTY: true }
  }

  it('rejects Electron main even when TTY + setRawMode look available', () => {
    expect(
      canUsePiTui(tty, { isElectronMain: true, env: {} })
    ).toBe(false)
  })

  it('rejects Electron Windows console handles that libuv does not expose as TTYs', () => {
    expect(
      canUsePiTui(
        { stdin: { isTTY: false }, stdout: { isTTY: false } },
        { isElectronMain: false, env: {} }
      )
    ).toBe(false)
  })
})
