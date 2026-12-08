import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** Where this code sits in a checkout of Mousse: its source, or a bundle of it. */
const CHECKOUT_LAYOUTS = [
  ['src', 'mms', 'bots', 'sandbox'],
  ['out', 'main'],
  ['out', 'main', 'chunks'],
  ['out', 'cli'],
  ['out', 'cli', 'chunks']
]

/** The root of the checkout of Mousse this code runs from (its source or a bundle of it), or undefined in a package. */
export function mousseCheckoutRoot(moduleFolder: string): string | undefined {
  if (/[\\/]app\.asar(?:[\\/]|$)/iu.test(moduleFolder)) return undefined
  const parts = moduleFolder.split(/[\\/]+/u).filter(Boolean)
  for (const tail of CHECKOUT_LAYOUTS) {
    const at = parts.length - tail.length
    if (at < 1 || !tail.every((part, index) => parts[at + index]!.toLowerCase() === part)) continue
    const root = resolve(moduleFolder, ...tail.map(() => '..'))
    try {
      if ((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown }).name === 'mousse') return root
    } catch {
      // Not a checkout.
    }
  }
  return undefined
}
