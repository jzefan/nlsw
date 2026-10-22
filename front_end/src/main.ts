import { createApp } from 'vue'

import App from './App.vue'
import { setupPlugins } from './plugins'

import '@/assets/index.css'
import '@/assets/scrollbar.css'
import '@/assets/themes.css'
import '@/assets/chart-theme.css'
import 'vue-sonner/style.css' // vue sonner style

import '@/utils/env'

function bootstrap() {
  const app = createApp(App)

  setupPlugins(app)

  app.mount('#app')
}

/**
 * 注册「添加到桌面」用的最小 service worker（public/sw.js，不做任何缓存）。
 *
 * 为什么需要它：Chrome 只有在「站点可安装」时才会抛 `beforeinstallprompt`，而这个条件包含
 * 「注册了带 fetch 处理器的 service worker」。有了它，Android/桌面 Chrome 上点顶栏那个
 * 「添加到桌面」按钮就是**一步到位的系统安装框**，不用再看图文步骤。
 *
 * 只有 HTTPS 或 localhost 才允许注册（线上现在是 http，注册会失败并被 catch 掉，不影响任何功能）；
 * 换成 HTTPS 之后这行代码自动生效，不用再改别处。
 */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(error => console.warn('service worker 注册失败：', error))
  })
}

bootstrap()
registerServiceWorker()
