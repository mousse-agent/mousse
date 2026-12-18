import { describe, expect, it } from 'vitest'
import { noRouteHelp, remoteEditors } from '../src/renderer/components/sideCard/openInEditor'
import type { EditorInfo } from '../src/shared/types'

const zed: EditorInfo = { id: 'zed', label: 'Zed', kind: 'editor' }
const finder: EditorInfo = { id: 'files', label: 'Finder', kind: 'files' }

describe('a folder of another computer', () => {
  const code: EditorInfo = { id: 'vscode', label: 'VS Code', kind: 'editor', remote: true }
  const codium: EditorInfo = { id: 'vscodium', label: 'VSCodium', kind: 'editor', remote: true }
  const idea: EditorInfo = { id: 'idea', label: 'IntelliJ IDEA', kind: 'editor' }

  it('leaves out Zed for a Windows computer and Windsurf for any but Linux, and keeps JetBrains IDEs', () => {
    const remoteZed: EditorInfo = { ...zed, remote: true }
    const windsurf: EditorInfo = { id: 'windsurf', label: 'Windsurf', kind: 'editor', remote: true }
    const remoteIdea: EditorInfo = { ...idea, remote: true }
    const all = [code, remoteZed, windsurf, remoteIdea, finder]
    expect(remoteEditors(all, 'linux')).toEqual([code, remoteZed, windsurf, remoteIdea])
    expect(remoteEditors(all, 'darwin')).toEqual([code, remoteZed, remoteIdea])
    expect(remoteEditors(all, 'win32')).toEqual([code, remoteIdea])
    // The computer's system is not known yet: nothing is left out here.
    expect(remoteEditors(all)).toEqual([code, remoteZed, windsurf, remoteIdea])
  })

  it('asks to approve the address a computer offers, and otherwise sends to Devices whatever its system', () => {
    const offered = noRouteHelp(code, 'Computer B', { platform: 'darwin', sshOffer: { endpoint: 'dev@box.example.com:22' } })
    expect(offered).toEqual({
      message: 'Computer B offers SSH (dev@box.example.com:22)',
      action: 'approve',
      label: 'Approve address…',
      endpoint: 'dev@box.example.com:22'
    })
    // The interim "needs to reach it over SSH, Mousse sets SSH up only on Linux" text is gone: the SSH server
    // of a Mac or a Windows computer is said where the connection is made (`editorConnection.test.ts`).
    for (const platform of ['darwin', 'win32', 'linux']) {
      const help = noRouteHelp(code, 'Computer B', { platform })
      expect(help).toMatchObject({ action: 'devices', label: 'Open Devices…' })
      expect(help.message).not.toMatch(/needs to reach it over SSH|Linux computers|runs (Windows|macOS)/)
    }
    for (const help of [offered, noRouteHelp(code, 'Computer B')]) {
      expect(help.message).not.toMatch(/SSH route|editor connections|arrives/)
    }
  })
})
