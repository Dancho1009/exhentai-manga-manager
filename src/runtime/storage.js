export const createRuntimeStorage = (storage = globalThis.localStorage) => ({
  get: key => storage?.getItem(key),
  set: (key, value) => storage?.setItem(key, String(value)),
  remove: key => storage?.removeItem(key)
})
