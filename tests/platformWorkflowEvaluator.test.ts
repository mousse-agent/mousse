import { describe, expect, it } from 'vitest'
import { evaluateRawExpression } from '../src/mms/workflows/evaluator/evaluate'

describe('bounded expression evaluator', () => {
  it('does not evaluate secret bindings without an explicit secret context', () => {
    const result = evaluateRawExpression({ secretRef: 'token' }, { input: {} })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('EXPR_SECRET')
  })
})
