import { expect, it } from 'vitest'
import { systemAudioAvailability } from '../../src/main/pill/systemAudio'

it.each([
  { platform: 'darwin', output: true, reason: /cannot be captured/ },
  { platform: 'linux', output: true, reason: /cannot be captured/ },
  { platform: 'win32', output: undefined, reason: /could not check/i },
  { platform: 'win32', output: false, reason: /no audio output device/i }
] as const)('explains unavailability on $platform with output=$output', ({ platform, output, reason }) => {
  expect(systemAudioAvailability(platform, output)).toMatchObject({ available: false, reason: expect.stringMatching(reason) })
})

it('offers Windows loopback when an output exists', () => {
  expect(systemAudioAvailability('win32', true)).toEqual({ available: true, reason: null })
})
