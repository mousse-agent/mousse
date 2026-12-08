import { describe, expect, it } from 'vitest'
import { placeEsmShim } from '../scripts/esm-shim-placement.mjs'

// electron-vite's shim for Node 20.11 and later, as its renderChunk inserts it.
const SHIM = [
  '',
  '// -- CommonJS Shims --',
  "import __cjs_mod__ from 'node:module';",
  'const __filename = import.meta.filename;',
  'const __dirname = import.meta.dirname;',
  'const require = __cjs_mod__.createRequire(import.meta.url);',
  ''
].join('\n')

const IMPORTS = 'import { join } from "node:path";\nimport { a } from "./a.js";\n'
// A dependency's documentation comment, as unified's, with an import in its example.
const DOC_COMMENT = "/**\n * ```js\n * import {remark} from 'remark'\n */\n"
const BODY = 'export const dir = join(__dirname, "x");\n'

/** Whether `__dirname` is declared where the chunk's code can see it: not in a comment. */
function declaresDirname(code: string): boolean {
  return /^const __dirname = /m.test(code.replace(/\/\*[\s\S]*?\*\//g, ''))
}

describe('placeEsmShim', () => {
  it('moves a shim that landed inside a comment to just after the real imports', () => {
    const misplaced = IMPORTS + DOC_COMMENT.replace("from 'remark'\n", `from 'remark'\n${SHIM}`) + BODY
    expect(declaresDirname(misplaced)).toBe(false)
    const placed = placeEsmShim(misplaced)
    expect(declaresDirname(placed)).toBe(true)
    expect(placed).toBe(IMPORTS.trimEnd() + SHIM + '\n' + DOC_COMMENT + BODY)
  })

  it('leaves a shim that is already after the imports, and a chunk without one', () => {
    const placed = IMPORTS.trimEnd() + SHIM + BODY
    expect(placeEsmShim(placed)).toBe(placed)
    expect(placeEsmShim(IMPORTS + BODY)).toBe(IMPORTS + BODY)
  })
})
