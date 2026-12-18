import { describe, expect, it } from 'vitest'
import { chooseComputerName } from '../src/mms/computerName'

describe('computer name', () => {
  it('prefers the name the system reports on macOS and Linux', () => {
    expect(chooseComputerName({ platform: 'darwin', env: {}, hostname: 'x.local', lookup: "Avarnic's Mac mini\n" }))
      .toBe("Avarnic's Mac mini")
    expect(chooseComputerName({ platform: 'linux', env: {}, hostname: 'x', lookup: 'Work laptop\n' })).toBe('Work laptop')
  })

  it('uses COMPUTERNAME on Windows, then the hostname', () => {
    expect(chooseComputerName({ platform: 'win32', env: { COMPUTERNAME: 'DESKTOP-1' }, hostname: 'desktop-1.lan' })).toBe('DESKTOP-1')
    expect(chooseComputerName({ platform: 'win32', env: {}, hostname: 'desktop-1.lan' })).toBe('desktop-1.lan')
  })
})
