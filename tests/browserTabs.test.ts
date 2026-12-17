import { afterEach, describe, expect, it } from 'vitest'
import { useAppStore } from '../src/renderer/stores/appStore'
import {
  isAllowedBrowserPopupUrl
} from '../src/main/browser/browserPolicy'

function resetBrowserTabs(): void {
  useAppStore.setState({
    browserTabs: [],
    browserActiveTabByThread: {},
    projectTerminalTabs: [],
    activeProjectTerminalTabByThread: {}
  })
}

afterEach(() => {
  resetBrowserTabs()
})

describe('embedded browser authentication policy', () => {
  it('allows web auth popups but rejects privileged protocols', () => {
    expect(isAllowedBrowserPopupUrl('about:blank')).toBe(true)
    expect(isAllowedBrowserPopupUrl('https://accounts.google.com/signin')).toBe(true)
    expect(isAllowedBrowserPopupUrl('http://localhost:3000/login')).toBe(true)
    expect(isAllowedBrowserPopupUrl('file:///tmp/secret')).toBe(false)
    expect(isAllowedBrowserPopupUrl('javascript:alert(1)')).toBe(false)
  })
})
