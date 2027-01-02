import { vi } from "vitest"

type Methods = Pick<Storage, "getItem" | "setItem" | "removeItem">

/**
 * Covers `window.localStorage` with the given methods over the real storage, until the mocks are
 * restored. A spy on `Storage.prototype` is not enough: Happy DOM copies each method to the storage
 * on its first use, and from then on the spy sees nothing.
 */
export const coverStorage = (methods: Partial<Methods>) => {
  const real = window.localStorage
  const cover: Storage = {
    get length() {
      return real.length
    },
    key: (index) => real.key(index),
    clear: () => real.clear(),
    getItem: (key) => real.getItem(key),
    setItem: (key, value) => real.setItem(key, value),
    removeItem: (key) => real.removeItem(key),
    ...methods,
  }
  return vi.spyOn(window, "localStorage", "get").mockReturnValue(cover)
}

/** What a browser does when the person blocks the storage of the site. */
export const refuseStorage = (): never => {
  throw new DOMException("blocked", "SecurityError")
}
