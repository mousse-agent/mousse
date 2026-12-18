import { describe, expect, it } from 'vitest'
import { lastJson, parseJsonLines } from '../scripts/qualification/json-lines.mjs'
import { parseRunnerArgs } from '../scripts/qualification/windows/windowsPackageQualification.mjs'

describe('Package qualification', () => {
  it('reads CLI results alongside diagnostics', () => {
    const output = 'not json\r\n{"started":true,"pid":12}\r\n{"a":1}\r\n'
    expect(parseJsonLines(output)).toEqual([{ started: true, pid: 12 }, { a: 1 }])
    expect(lastJson(output)).toEqual({ a: 1 })
  })

  it('requires an explicit package and isolated work directory', () => {
    expect(parseRunnerArgs(['--package', 'win-unpacked', '--work-root', 'q04'])).toEqual({
      packageDir: 'win-unpacked',
      workRoot: 'q04'
    })
    expect(() => parseRunnerArgs(['--package', 'win-unpacked'])).toThrow(/--work-root/)
  })
})
