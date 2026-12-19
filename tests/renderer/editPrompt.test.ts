// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { editablePrompt } from '../../src/renderer/components/PromptUndoControls'
import type { ThreadActionHistory } from '../../src/renderer/utils/threadActionHistory'
import type { ThreadAction } from '../../src/shared/threadActions'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const action = (turnId: string, extra: Partial<ThreadAction> = {}) => ({
  id: `action-${turnId}`, turnId, conversationBranchId: 'main', state: 'completed',
  conversationStartBoundary: { headEntryId: null }, conversationBoundary: { headEntryId: 'msg-2' }, ...extra
}) as ThreadAction

describe('which prompts can be edited', () => {
  const history = (actions: ThreadAction[]): ThreadActionHistory => ({ actions, receipts: [], journalGeneration: 1, activeBranchId: 'main' })
  it('not a running turn, one on another branch, one with no recorded start, a chat with no files, or a copy', () => {
    expect(editablePrompt(history([action('t1', { state: 'running' })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1', { conversationBranchId: 'other' })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1', { conversationStartBoundary: undefined })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1', { scope: 'conversation' })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1')]), undefined)).toBeUndefined()
  })
})
