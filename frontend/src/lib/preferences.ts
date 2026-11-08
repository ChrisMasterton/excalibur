/** UI preferences are best effort; storage failure must leave the in-memory UI usable. */
export function readPreference(key: string): string | null {
  try { return window.localStorage.getItem(key) } catch { return null }
}

export function writePreference(key: string, value: string) {
  try { window.localStorage.setItem(key, value) } catch {
    // Document/session persistence reports durability failures separately.
  }
}
