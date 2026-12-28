/** A saved choice under a `taskmaster.` key; the value saved under the old `workbus.` name of the key is used until it is saved again. May throw, like localStorage. */
export function readSaved(key: string): string | null {
  return localStorage.getItem(key) ?? localStorage.getItem(key.replace(/^taskmaster\./, 'workbus.'))
}
