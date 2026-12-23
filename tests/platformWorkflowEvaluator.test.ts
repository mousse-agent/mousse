import { describe, expect, it } from 'vitest'
import { evaluateBinding } from '../src/mms/workflows/evaluator/evaluate'

describe('bounded expression evaluator', () => {
  it('does not evaluate secret bindings without an explicit secret context', () => {
    const result = evaluateBinding({ secretRef: 'token' }, { input: {} })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('EXPR_SECRET')
  })
})
