// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { editablePrompt } from '../../src/renderer/components/PromptUndoControls'
import type { ThreadActionHistory } from '../../src/renderer/utils/threadActionHistory'
import type { ThreadAction } from '../../src/shared/threadActions'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const proof = { compactionGeneration: 0, fidelity: 'exact' as const, safeBoundaryProof: 'test' }
const action = (turnId: string, extra: Partial<ThreadAction> = {}) => ({
  id: `action-${turnId}`, turnId, conversationBranchId: 'main', state: 'completed',
  nativeContextStartBoundary: { messageIndex: 0, ...proof }, nativeContextBoundary: { messageIndex: 2, ...proof }, ...extra
}) as ThreadAction

describe('which prompts can be edited', () => {
  const history = (actions: ThreadAction[]): ThreadActionHistory => ({ actions, receipts: [], journalGeneration: 1, activeBranchId: 'main' })
  it('not a running turn, one on another branch, one with no recorded start or a legacy one, a chat with no files, or a copy', () => {
    expect(editablePrompt(history([action('t1', { state: 'running' })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1', { conversationBranchId: 'other' })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1', { nativeContextStartBoundary: undefined })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1', { nativeContextStartBoundary: { messageIndex: 0, compactionGeneration: 0, fidelity: 'legacy' } })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1', { scope: 'conversation' })]), 't1')).toBeUndefined()
    expect(editablePrompt(history([action('t1')]), undefined)).toBeUndefined()
  })
})
