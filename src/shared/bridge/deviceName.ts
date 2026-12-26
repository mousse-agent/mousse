/** The longest device name shown in a notice and in Devices. */
export const DEVICE_NAME_SHOWN_MAX = 64

/**
 * A device name as a person reads it: control and format characters (newlines, bidirectional overrides, zero-width
 * marks) are dropped, runs of white space become one space, and a long name is cut. A name is the user's own text, but
 * it is shown where access is decided, so it must not be able to reorder or break them.
 */
export function cleanDeviceName(name: string, fallback = 'Another computer'): string {
  const cleaned = name
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!cleaned) return fallback
  const letters = [...cleaned]
  return letters.length > DEVICE_NAME_SHOWN_MAX ? `${letters.slice(0, DEVICE_NAME_SHOWN_MAX - 1).join('')}…` : cleaned
}
