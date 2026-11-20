/**
 * Element ids and fractional indices for elements the engine adds.
 *
 * Excalidraw orders elements by a fractional `index` string and, in dev and
 * test builds, throws from `updateScene` when the order is broken. Its own
 * helpers for this are internal, so the few lines needed to append after the
 * current last element live here. They follow the `fractional-indexing`
 * format Excalidraw uses: an integer part whose length the head character
 * encodes, then an optional fraction.
 */

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-'
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** A 21-character id in the same alphabet as Excalidraw's nanoid ids. */
export function randomElementId() {
  const bytes = new Uint8Array(21)
  crypto.getRandomValues(bytes)
  let id = ''
  for (const byte of bytes) {
    id += ID_ALPHABET[byte & 63]
  }
  return id
}

function integerLength(head: string) {
  if (head >= 'a' && head <= 'z') {
    return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2
  }
  if (head >= 'A' && head <= 'Z') {
    return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2
  }
  return 0
}

/** Whether `key` is a well-formed index (good enough to build on, not a full validator). */
function isOrderKey(key: unknown): key is string {
  if (typeof key !== 'string' || !key) {
    return false
  }
  const length = integerLength(key[0])
  if (!length || key.length < length) {
    return false
  }
  for (const char of key.slice(1)) {
    if (!DIGITS.includes(char)) {
      return false
    }
  }
  return !(key.length > length && key.endsWith('0'))
}

function incrementInteger(integer: string): string | null {
  const head = integer[0]
  const digits = integer.slice(1).split('')
  let carry = true
  for (let index = digits.length - 1; carry && index >= 0; index -= 1) {
    const next = DIGITS.indexOf(digits[index]) + 1
    if (next === DIGITS.length) {
      digits[index] = '0'
    } else {
      digits[index] = DIGITS[next]
      carry = false
    }
  }
  if (!carry) {
    return head + digits.join('')
  }
  if (head === 'Z') {
    return 'a0'
  }
  if (head === 'z') {
    return null
  }
  const nextHead = String.fromCharCode(head.charCodeAt(0) + 1)
  if (nextHead > 'a') {
    digits.push('0')
  } else {
    digits.pop()
  }
  return nextHead + digits.join('')
}

/** The smallest integer key after `key`, or a key one fraction digit longer when the integers run out. */
function keyAfter(key: string) {
  const integer = key.slice(0, integerLength(key[0]))
  return incrementInteger(integer) ?? `${key}V`
}

/** `count` increasing indices that all sort after every index already in the scene. */
export function indicesAfter(existing: readonly { index?: unknown }[], count: number) {
  let last: string | null = null
  for (const element of existing) {
    if (isOrderKey(element.index) && (last === null || element.index > last)) {
      last = element.index
    }
  }
  const keys: string[] = []
  let current = last
  for (let index = 0; index < count; index += 1) {
    current = current === null ? 'a0' : keyAfter(current)
    keys.push(current)
  }
  return keys
}
