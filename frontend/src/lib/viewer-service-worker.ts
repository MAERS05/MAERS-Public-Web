/** 在浏览器支持时注册观看端 Service Worker，供 PWA 和加密媒体使用。 */

let registration: Promise<ServiceWorkerRegistration> | undefined

export function viewerServiceWorkerUrl() {
  return new URL(import.meta.env.BASE_URL + 'category-media-sw.js', location.href).href
}

export function registerViewerServiceWorker() {
  registration ??= (async () => navigator.serviceWorker.register(viewerServiceWorkerUrl(), { updateViaCache: 'none' }))()
    .catch((error: unknown) => {
      registration = undefined
      throw error
    })
  return registration
}
