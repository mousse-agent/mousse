// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { splitExitCode } from '../../src/renderer/chat/components/agent-elements/utils/bash-output'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const output = ['✓ tests/checkout.test.ts (1) 4ms', '× adds', 'AssertionError: expected 2.2000000000000002 to be 2.2', 'Test Files  1 failed | 5 passed (6)'].join('\n')

describe('the exit code line', () => {
  it('splits the `Exit code N` line a runtime puts first from the output', () => {
    expect(splitExitCode('Exit code 1\nFAIL a.test.ts\n')).toEqual({ exitCode: 1, output: 'FAIL a.test.ts\n' })
    expect(splitExitCode('Exit code 127')).toEqual({ exitCode: 127, output: '' })
    expect(splitExitCode('ok\nExit code 1')).toEqual({ output: 'ok\nExit code 1' })
  })
})
