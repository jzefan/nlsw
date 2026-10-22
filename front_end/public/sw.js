/**
 * 只为「添加到桌面」而存在的最小 service worker：**一行缓存都不做**。
 *
 * Chrome 判断一个站点可安装（installable）的条件之一是「注册了带 fetch 处理器的 service worker」，
 * 满足后才会抛 `beforeinstallprompt`，我们那个按钮才能真正调到系统的安装框（点一下就装好）。
 * 所以这里只是一个空实现：install 直接接管、fetch 交给浏览器正常处理。
 *
 * 业务系统最怕「页面怎么还是旧的」，**不要往这个文件里加任何缓存策略**。
 * 只有在 HTTPS（或 localhost）下才会被注册，http 站点注册会失败 —— 见 src/main.ts。
 */
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

// 空的 fetch 处理器：不作任何 respondWith，请求按正常网络流程走
self.addEventListener('fetch', () => {})
