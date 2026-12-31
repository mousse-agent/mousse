import { transform } from 'esbuild'

/**
 * Compacts emitted JavaScript chunks of the Electron main/daemon build to cut V8's retained script
 * source memory without mangling identifiers or collapsing stack traces onto one line.
 *
 * Runs as a `post` build-only plugin listed after `esmShimPlacementPlugin()` (so the CommonJS shim
 * has already been relocated past real imports) and before `asciiSourcePlugin()` in `generateBundle`
 * (which escapes non-ASCII characters outside tagged templates into 1-byte ASCII).
 */
export const COMPACT_MAIN_LINE_LIMIT = 160

/**
 * @param {string} code
 * @param {{ fileName?: string; format?: string; sourcemap?: boolean }} [options]
 */
export async function compactMainChunk(code, options = {}) {
  const format = options.format === 'es' ? 'esm' : options.format === 'cjs' ? 'cjs' : undefined
  const sourcemap = Boolean(options.sourcemap)
  const result = await transform(code, {
    sourcefile: options.fileName ?? 'chunk.js',
    loader: 'js',
    ...(format ? { format } : {}),
    target: 'esnext',
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    // No keepNames helper: Git workers run serialized functions without the surrounding module.
    lineLimit: COMPACT_MAIN_LINE_LIMIT,
    legalComments: 'eof',
    sourcemap
  })
  return {
    code: result.code,
    map: sourcemap ? JSON.parse(result.map) : null
  }
}

/** Vite plugin for the electron-vite main build. Must be listed after `esmShimPlacementPlugin()`. */
export function compactMainPlugin() {
  return {
    name: 'compact-main',
    apply: 'build',
    enforce: 'post',
    // By default the bundler removes dead code after every plugin, which prints the code again, expanded.
    outputOptions: (options) => ({ ...options, minify: false }),
    // Vite's built-in target transform runs after user plugins and expands whitespace again.
    // Rollup's hook order places this after that transform, before ASCII escaping in generateBundle.
    renderChunk: {
      order: 'post',
      handler(code, chunk, outputOptions) {
        return compactMainChunk(code, {
          fileName: chunk.fileName,
          format: outputOptions.format,
          sourcemap: Boolean(outputOptions.sourcemap)
        })
      }
    }
  }
}
