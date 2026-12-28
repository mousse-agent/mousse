import { messageBox } from '../../src/renderer/lib/executeQuickAction'

/** A message box as the chat registers it, that only sends: for what a quick action makes and sends without the chat on screen. */
export function standInMessageBox(): void {
  messageBox.send = async (threadId, content, mode, { leaves, expect, onAdmitted }) => {
    if (leaves?.() === false) return false
    const { error } = await window.mousse.orchestrator.sendToThread(threadId, { requestId: crypto.randomUUID(), content, mode, ...(expect ? { expect } : {}) })
    if (error) return false
    onAdmitted?.()
    return true
  }
}
