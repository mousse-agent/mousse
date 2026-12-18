import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RegistryAgentView } from '../src/shared/harness/types'
import { RegistryConfirmStep } from '../src/renderer/components/providers/RegistryAgents'
import { registrySourceOf } from '../src/renderer/components/providers/providerView'

const unescape = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')

function agent(patch: Partial<RegistryAgentView> = {}): RegistryAgentView {
  return {
    id: 'gemini',
    name: 'Gemini CLI',
    version: '1.2.0',
    description: 'Google Gemini in your terminal',
    authors: ['Google'],
    license: 'Apache-2.0',
    distribution: 'binary',
    checksum: 'registry',
    artifactUrl: 'https://example.com/gemini-1.2.0.tar.gz',
    args: ['--acp'],
    env: { GEMINI_MODE: 'acp' },
    ...patch
  }
}

describe('registry source', () => {
  it('adds a checked download without consent', () => {
    expect(registrySourceOf(agent())).toEqual({ kind: 'registry', agentId: 'gemini', version: '1.2.0', distribution: 'binary' })
  })

  it('records consent for exactly this version and URL when the download has no checksum', () => {
    expect(registrySourceOf(agent({ checksum: 'none' }))).toEqual({
      kind: 'registry', agentId: 'gemini', version: '1.2.0', distribution: 'binary',
      consent: { version: '1.2.0', artifactUrl: 'https://example.com/gemini-1.2.0.tar.gz' }
    })
  })
})

describe('registry list and confirm panel', () => {
  const confirm = (view: RegistryAgentView) =>
    unescape(renderToStaticMarkup(createElement(RegistryConfirmStep, { agent: view, busy: false, disabled: false, error: null, onConfirm: () => undefined })))

  it('warns about an unverified download and waits for the explicit yes', () => {
    const html = confirm(agent({ checksum: 'none' }))
    expect(html).toContain('No registry checksum')
    expect(html).toContain("Mousse cannot verify this download. It records the files' fingerprints and refuses to run them if they change.")
    expect(html).toContain('type="checkbox"')
    expect(html).toMatch(/<button type="button" class="settings-btn" disabled="">Add and install<\/button>/)
  })
})
