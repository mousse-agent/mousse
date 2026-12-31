/** The rules that the shapes at this service's edges are made of (`validation`, `messageRules`). */
export type Rule = (value: unknown) => boolean
export type Fields = Record<string, Rule>

export function exact(required: Fields, optional: Fields = {}): Rule {
  return (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') return false
      const rule = Object.hasOwn(required, key)
        ? required[key]
        : Object.hasOwn(optional, key)
          ? optional[key]
          : undefined
      const field = Object.getOwnPropertyDescriptor(value, key)!
      if (!rule || !field.enumerable || !('value' in field) || !rule(field.value)) return false
    }
    return Object.keys(required).every((key) => Object.hasOwn(value, key))
  }
}

export const id: Rule = (v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
export const count: Rule = (v) =>
  typeof v === 'string' && /^(0|[1-9]\d{0,18})$/.test(v) && BigInt(v) <= 0x7fffffffffffffffn
export const sequence: Rule = (v) => count(v) && v !== '0'
export const flag: Rule = (v) => typeof v === 'boolean'
export const size: Rule = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff
export const list =
  (rule: Rule, key?: string, max = 256): Rule =>
  (v) =>
    Array.isArray(v) &&
    v.length <= max &&
    v.every((item) => rule(item)) &&
    new Set(key ? v.map((item) => item[key]) : v).size === v.length
// A Group has no limit on people or bots.
export const ANY = Number.MAX_SAFE_INTEGER
// Client operation tokens: 1-128 ASCII letters, digits or `-_:.` (the child's journal key).
export const token: Rule = (v) => typeof v === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(v)
export const millis: Rule = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
// A hole, getter or extra field must not become a different selection on the way to the client.
export function inputList(rule: Rule, key?: string, max = 256): Rule {
  const check = list(rule, key, max)
  return (v) => {
    if (!Array.isArray(v) || v.length > max || Reflect.ownKeys(v).length !== v.length + 1) return false
    for (let i = 0; i < v.length; i++) {
      const field = Object.getOwnPropertyDescriptor(v, i)
      if (!field?.enumerable || !('value' in field)) return false
    }
    return check(v)
  }
}
