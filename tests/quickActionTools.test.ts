import { describe, expect, it } from 'vitest'
import {
  QuickActionTools,
  validateStagedQuickAction,
  type CreatedQuickAction
} from '../src/mms/orchestrator/QuickActionTools'

const VALID_ARGS = {
  label: 'Commit and push',
  kind: 'send-current',
  payload: 'Commit and push your changes feature wise'
}

function makeTools() {
  const published: CreatedQuickAction[] = []
  const tools = new QuickActionTools((action) => {
    published.push(action)
  })
  return { tools, published }
}

describe('validateStagedQuickAction', () => {
  it('accepts valid send/bash actions', () => {
    expect(validateStagedQuickAction(VALID_ARGS)).toBeUndefined()
    expect(
      validateStagedQuickAction({ label: 'Status', kind: 'bash', payload: 'git status --short' })
    ).toBeUndefined()
  })

  it('rejects empty/overlong/invalid fields', () => {
    expect(validateStagedQuickAction({ ...VALID_ARGS, label: '  ' })).toBeDefined()
    expect(validateStagedQuickAction({ ...VALID_ARGS, label: 'x'.repeat(61) })).toBeDefined()
    expect(validateStagedQuickAction({ ...VALID_ARGS, kind: 'email' })).toBeDefined()
    expect(validateStagedQuickAction({ ...VALID_ARGS, payload: '' })).toBeDefined()
    expect(validateStagedQuickAction({ ...VALID_ARGS, payload: 'x'.repeat(4001) })).toBeDefined()
  })
})

describe('QuickActionTools', () => {
  it('claims only its own tool name', () => {
    const { tools } = makeTools()
    expect(tools.isQuickActionTool('create_quick_action')).toBe(true)
    expect(tools.isQuickActionTool('question_ask')).toBe(false)
  })

  it('publishes the action', async () => {
    const { tools, published } = makeTools()
    const result = await tools.execute('create_quick_action', { ...VALID_ARGS })
    expect(result.isError).toBe(false)
    expect(result.text).toContain('Commit and push')
    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({ label: 'Commit and push', kind: 'send-current', payload: VALID_ARGS.payload })
    expect(published[0].id).toBeTruthy()
    expect(published[0].createdAt).toBeTruthy()
  })

  it('rejects bad args and other tool names', async () => {
    const { tools, published } = makeTools()
    const badArgs = await tools.execute('create_quick_action', { ...VALID_ARGS, kind: 'nope' })
    expect(badArgs.isError).toBe(true)
    const unknown = await tools.execute('other_tool', {})
    expect(unknown.isError).toBe(true)
    expect(published).toHaveLength(0)
  })
})
