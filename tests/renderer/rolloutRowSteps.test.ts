// @vitest-environment jsdom
/** What a row of Update everywhere says while a computer that installs itself works, and when it fails. */
import { describe, expect, it } from 'vitest'
import { rowReason, rowStatus } from '../../src/renderer/lib/updateRollout'

describe('Update everywhere rows of a computer that installs itself', () => {
  const row = { node: 'n', name: 'Server', via: 'request' as const }
  it('say what it is doing, and why it failed', () => {
    expect(rowStatus({ ...row, phase: 'downloading', step: 'checking' })).toBe('Checking')
    expect(rowStatus({ ...row, phase: 'downloading', step: 'downloading', percent: 40 })).toBe('Downloading 40%')
    expect(rowStatus({ ...row, phase: 'downloading', step: 'testing' })).toBe('Testing')
    expect(rowStatus({ ...row, phase: 'installing', step: 'restarting' })).toBe('Restarting')
    expect(rowStatus({ ...row, phase: 'installing' })).toBe('Installing')
    const failed = { ...row, phase: 'failed' as const, error: 'Download failed: Checksum mismatch' }
    expect(rowStatus(failed)).toBe('Failed')
    expect(rowReason(failed)).toBe('Download failed: Checksum mismatch')
    expect(rowReason({ ...row, phase: 'failed', error: 'Cancelled' })).toBeUndefined()
  })
})
