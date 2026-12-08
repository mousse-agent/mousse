import { describe, expect, it, vi } from 'vitest'

// Pi's file tools rebuilt by Mousse's extension (`slimBuiltins.ts`) are built as Pi builds its own: `read` takes the
// profile's `images.autoResize`, so a full turn after a compact one in the same process resizes images as before.
const read = vi.hoisted(() => vi.fn())
vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-coding-agent')>()
  read.mockImplementation((cwd: string, options?: object) => actual.createReadToolDefinition(cwd, options as never))
  return { ...actual, createReadToolDefinition: read }
})

const { builtinDefinition, builtinOptionsOf, SLIM_BUILTIN_DESCRIPTIONS } = await import('../../src/mms/harness/pi/extension/slimBuiltins')

describe("Pi's file tools as Mousse's extension registers them", () => {
  it('reads images.autoResize from the settings, true when unset', () => {
    expect(builtinOptionsOf({ images: { autoResize: false } })).toEqual({ autoResizeImages: false })
    expect(builtinOptionsOf({})).toEqual({ autoResizeImages: true })
    expect(builtinOptionsOf(undefined)).toEqual({ autoResizeImages: true })
  })

  it.each([false, true])('builds read with the configured image resize, full or slim (slim: %s)', (slim) => {
    read.mockClear()
    const definition = builtinDefinition('read', '/tmp', slim, builtinOptionsOf({ images: { autoResize: false } }))
    expect(read).toHaveBeenCalledWith('/tmp', { autoResizeImages: false })
    expect(definition.description === SLIM_BUILTIN_DESCRIPTIONS.read).toBe(slim)
  })
})
