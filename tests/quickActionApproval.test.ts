import { describe, expect, it } from 'vitest'
import { questionAnswerThreadId } from '../src/renderer/chat/components/agent-elements/tools/quick-action-approval'

describe('questionAnswerThreadId', () => {
  it("answers on the question's own thread, which may be on another computer", () => {
    const remote = 'nod_0123456789abcdefghjkmnpqrs:thread-9'
    expect(questionAnswerThreadId({ threadId: remote }, 'thread-shown')).toBe(remote)
  })
})
