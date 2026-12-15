import { describe, expect, it } from 'vitest'
import { formatCountdown, secondsLeft } from '../../src/renderer/lib/countdown'

describe('a sign-in code countdown', () => {
  it('counts whole seconds left, never below zero, as minutes and seconds', () => {
    expect(secondsLeft(10_500, 1000)).toBe(10)
    expect(secondsLeft(0, 1000)).toBe(0)
    expect(formatCountdown(605)).toBe('10:05')
  })
})
