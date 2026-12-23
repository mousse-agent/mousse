import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'
import { toAsciiSource } from '../scripts/ascii-source.mjs'
import { compactMainChunk, compactMainPlugin } from '../scripts/compact-main.mjs'
import { placeEsmShim } from '../scripts/esm-shim-placement.mjs'

const SHIM = [
  '',
  '// -- CommonJS Shims --',
  "import __cjs_mod__ from 'node:module';",
  'const __filename = import.meta.filename;',
  'const __dirname = import.meta.dirname;',
  'const require = __cjs_mod__.createRequire(import.meta.url);',
  ''
].join('\n')

describe('compactMainChunk', () => {
  it('compacts whitespace and comments while keeping names, legal comments, and multi-line output', async () => {
    const padding = Array.from({ length: 12 }, (_, i) => `  const stepValue${i} = inputValue + ${i};`).join('\n')
    const source = [
      '/*! @license MIT Example License */',
      '// Regular comment that should be stripped from the emitted chunk.',
      'export function computeServiceMetrics(inputValue) {',
      padding,
      '  const helper = () => stepValue0 + stepValue11;',
      '  return { name: helper.name, total: helper() };',
      '}'
    ].join('\n')

    const { code, map } = await compactMainChunk(source, { fileName: 'index.js', format: 'es', sourcemap: false })
    expect(map).toBeNull()
    expect(code.length).toBeLessThan(source.length)
    expect(code).not.toContain('Regular comment')
    expect(code).toContain('computeServiceMetrics')
    expect(code).toContain('stepValue0')
    expect(code).toContain('@license MIT Example License')
    expect(code.trim().split('\n').length).toBeGreaterThan(2)
  })

  it('works after esmShimPlacement and before asciiSource while preserving tagged templates', async () => {
    const misplaced = [
      'import { join } from "node:path";',
      '/**\n * import { remark } from "remark"\n' + SHIM + ' */',
      'export const dir = join(__dirname, "arrow →");',
      'export const rawArrow = String.raw`→`;'
    ].join('\n')

    const placed = placeEsmShim(misplaced)
    const { code: compacted } = await compactMainChunk(placed, { fileName: 'index.js', format: 'es' })
    const final = toAsciiSource(compacted)

    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'compact-main-')))
    try {
      const entry = join(dir, 'entry.mjs')
      writeFileSync(entry, final + '\nconsole.log(JSON.stringify([dir, rawArrow]))')
      const result = execFileSync(process.execPath, [entry], { encoding: 'utf8' })
      expect(JSON.parse(result)).toEqual([join(dir, 'arrow →'), '→'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps self-contained function.toString() worker source runnable outside the bundle', async () => {
    const source = [
      'function summarizeSample(values) {',
      '  const scale = (n) => n * 2;',
      '  return values.reduce((sum, v) => sum + scale(v), 0);',
      '}',
      'export const fnSource = summarizeSample.toString();'
    ].join('\n')

    const { code } = await compactMainChunk(source, { fileName: 'heapSummary.js', format: 'es' })
    const evalBody = code.replace(/\bexport\s+(?=(?:const|let|var|function)\b)/g, '').replace(/export\s*\{[^}]*\};?/g, '') + '\nreturn fnSource;'
    const fnSource = new Function(evalBody)() as string
    const runWorker = new Function(`const fn = (${fnSource}); return fn([1, 2, 3]);`)
    expect(runWorker()).toBe(12)
  })

  it('keeps the final Vite output compact after target transpilation', async () => {
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [{
        name: 'test-main-entry',
        resolveId: id => id === 'fixture.js' ? id : null,
        load: id => id === 'fixture.js' ? 'export function double(value) { return value * 2 }' : null
      }, compactMainPlugin()],
      build: {
        write: false, target: 'es2022', minify: false,
        rollupOptions: { input: 'fixture.js', preserveEntrySignatures: 'strict', output: { format: 'es' } }
      }
    })
    if (!('output' in result)) throw new Error('Expected a single build')
    expect(result.output[0].code).toContain('function double(value){return value*2}')
  })

  it('returns a source map when requested and configures a build-only post plugin', async () => {
    const plugin = compactMainPlugin()
    expect(plugin.apply).toBe('build')
    expect(plugin.enforce).toBe('post')

    const withMap = await compactMainChunk(
      'export const value = 1 + 2;\n',
      { fileName: 'index.js', format: 'es', sourcemap: true }
    )
    expect(withMap.code).toContain('value=3')
    expect(withMap.map).toMatchObject({ version: 3 })
  })
})
