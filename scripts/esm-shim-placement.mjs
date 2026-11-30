import { parseAst } from 'vite'

/**
 * electron-vite gives each ES chunk of the main build `__dirname`, `__filename` and `require` with a few lines of
 * its own (the CommonJS shim). It puts them after the last text that looks like `import … from '…'`, found with a
 * regular expression over the whole chunk, so an import written in a comment counts too. unified's documentation
 * comments show one (`import {remark} from 'remark'`), and once unified was bundled into the daemon's chunks the
 * shim landed inside that comment: the chunk then had no `__dirname`, and the daemon stopped at startup with
 * "__dirname is not defined in ES module scope".
 *
 * This moves the shim to just after the chunk's real imports, found by parsing.
 */
const SHIM_START = '\n// -- CommonJS Shims --\n'
const SHIM_END = 'createRequire(import.meta.url);\n'

export function placeEsmShim(code) {
  const start = code.indexOf(SHIM_START)
  if (start < 0) return code
  const endAt = code.indexOf(SHIM_END, start)
  if (endAt < 0) throw new Error('esm-shim-placement: the CommonJS shim has no end; electron-vite changed its text')
  const end = endAt + SHIM_END.length
  // Rollup writes a chunk's imports first, one per line: a prefix of only such lines is already the right place.
  if (/^(?:import\b[^\n]*\n?)*$/.test(code.slice(0, start))) return code
  const rest = code.slice(0, start) + code.slice(end)
  let at = 0
  for (const node of parseAst(rest).body) {
    if (node.type !== 'ImportDeclaration') break
    at = node.end
  }
  return rest.slice(0, at) + code.slice(start, end) + rest.slice(at)
}

/** Vite plugin for the electron-vite main build. Post plugins listed after electron-vite's run after its shim. */
export function esmShimPlacementPlugin() {
  return {
    name: 'esm-shim-placement',
    apply: 'build',
    enforce: 'post',
    renderChunk(code, _chunk, { format }) {
      if (format !== 'es') return null
      const placed = placeEsmShim(code)
      return placed === code ? null : { code: placed, map: null }
    }
  }
}
