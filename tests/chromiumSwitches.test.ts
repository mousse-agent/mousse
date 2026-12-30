import { expect, it } from 'vitest'
import { addFieldTrial } from '../src/shared/chromiumSwitches'

const commandLine = (value = '') => {
  const values = new Map([['force-fieldtrials', value]])
  return { getSwitchValue: (name: string) => values.get(name) ?? '', appendSwitch: (name: string, next = '') => { values.set(name, next) } }
}

// Chromium refuses a malformed list, or one trial in two groups, and then no trial in it counts.
it.each([
  ['none', '', 'Echo/Enabled/'],
  ['another one', 'Other/Group/', 'Other/Group/Echo/Enabled/'],
  ['another one without the last slash', 'Other/Group', 'Other/Group/Echo/Enabled/'],
  ['a group of the same name', 'Other/Echo/', 'Other/Echo/Echo/Enabled/'],
  ['the same one, off', 'Echo/Disabled/', 'Echo/Disabled/'],
  ['the same one, active from the start', '*Echo/Disabled/Other/Group/', '*Echo/Disabled/Other/Group/']
])('adds a field trial to %s on the command line', (_what, given, expected) => {
  const line = commandLine(given)
  addFieldTrial(line, 'Echo', 'Enabled')
  addFieldTrial(line, 'Echo', 'Enabled')
  expect(line.getSwitchValue('force-fieldtrials')).toBe(expected)
})
