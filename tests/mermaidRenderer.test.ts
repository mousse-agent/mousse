// @vitest-environment jsdom
import DOMPurify from 'dompurify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderDiagram, resetDiagramCache, sanitizeDiagramSvg } from '../src/renderer/chat/components/agent-elements/mermaid-diagram'

const HOSTILE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 40 40" onload="steal()">',
  '<a href="https://evil.example" xlink:href="https://evil.example"><text onclick="steal()">link</text></a>',
  '<image href="https://evil.example/pixel.png" xlink:href="https://evil.example/pixel.png"/>',
  '<foreignObject><div>html</div></foreignObject>',
  '<script>steal()</script>',
  '<style>text { fill: red }</style>',
  '<use xlink:href="#shape" href="#shape"/>',
  '<rect width="10" height="10" style="fill:red" onclick="steal()"/>',
  '</svg>',
].join('')

afterEach(() => {
  resetDiagramCache()
  vi.doUnmock('pele/lazy')
  vi.resetModules()
})

describe('diagram SVG sanitizing', () => {
  const clean = sanitizeDiagramSvg(HOSTILE_SVG, DOMPurify)

  it.each([
    ['links', /<a[\s>]/i],
    ['images', /<image/i],
    ['foreignObject', /foreignObject/i],
    ['scripts', /<script/i],
    ['style elements', /<style/i],
    ['event handlers', /\bon[a-z]+=/i],
    ['href', /href=/i],
    ['external URLs', /evil\.example/],
  ])('strips %s', (_name, pattern) => {
    expect(clean).not.toMatch(pattern)
  })

  it('refuses to pass SVG through when there is no DOM to sanitize with', () => {
    const unsupported = { isSupported: false, sanitize: (dirty: unknown) => String(dirty) }
    expect(() => sanitizeDiagramSvg(HOSTILE_SVG, unsupported)).toThrow(/sanitizer/)
  })
})

describe('drawing diagrams', () => {
  it('leaves click links out of the drawing', async () => {
    const outcome = await renderDiagram(
      'flowchart LR\n  A[Docs] --> B[Home]\n  click A "https://evil.example" "open"',
    )
    expect(outcome.status).toBe('ready')
    if (outcome.status !== 'ready') return
    expect(outcome.svg).not.toMatch(/<a[\s>]|href=|evil\.example/i)
  })
})
