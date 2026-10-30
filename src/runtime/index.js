import { createDesktopRuntime, hasDesktopRuntime } from './desktop.js'
import { createWebRuntime } from './web.js'
import { createRendererBridge } from './renderer.js'
import { createRuntimeStorage } from './storage.js'

export const getRuntimeApi = () => hasDesktopRuntime()
  ? createDesktopRuntime()
  : createWebRuntime()

export const runtimeApi = getRuntimeApi()
export const runtimeStorage = createRuntimeStorage()
export const { ipcRenderer, bookDetailApi, electronFunction } = createRendererBridge({ runtime: runtimeApi })

export { createDesktopRuntime, createWebRuntime, createRuntimeStorage }

