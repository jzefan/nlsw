<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Download, Share } from 'lucide-vue-next'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useDevice } from '@/composables/use-device'

/**
 * 把系统「添加到手机桌面」的入口（只出现在移动端顶栏）。
 *
 * - Android/Chrome 在**可安装**时会抛 `beforeinstallprompt`，拦下来存着，点按钮再弹系统安装框；
 * - iOS 与 http 站点（现在的线上是 http，截图里浏览器还标着「不安全」）拿不到这个事件，也没有任何
 *   JS 接口能直接添加，只能给图文步骤。iOS 认的是 index.html 里的 `apple-mobile-web-app-*` 与
 *   `apple-touch-icon`，Android 认 `public/manifest.json`。
 * - 已经是从桌面图标打开（standalone）时不再显示这个按钮。
 */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const { isMobile } = useDevice()
const guideOpen = ref(false)
const installed = ref(false)
const installPrompt = ref<BeforeInstallPromptEvent | null>(null)
const isIos = ref(false)
const isWechat = ref(false)

const visible = computed(() => isMobile.value && !installed.value)

/** 从桌面图标打开：`display-mode: standalone`（Android/Chrome）或 iOS 的 `navigator.standalone`。 */
function detectInstalled() {
  return window.matchMedia('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true
}

function onBeforeInstallPrompt(event: Event) {
  // 先拦住，等用户点我们自己的按钮时再 prompt（否则浏览器会自己弹一条横条）
  event.preventDefault()
  installPrompt.value = event as BeforeInstallPromptEvent
}

function onInstalled() {
  installed.value = true
  installPrompt.value = null
  guideOpen.value = false
}

async function handleClick() {
  const prompt = installPrompt.value
  if (!prompt) {
    guideOpen.value = true
    return
  }
  try {
    await prompt.prompt()
    const choice = await prompt.userChoice
    if (choice.outcome === 'accepted') installed.value = true
  }
  catch {
    // 部分浏览器的实现差异会让 prompt() 抛错，退回图文说明，别让用户点了没反应
    guideOpen.value = true
  }
  finally {
    installPrompt.value = null
  }
}

onMounted(() => {
  installed.value = detectInstalled()
  isIos.value = /iphone|ipad|ipod/i.test(navigator.userAgent)
  isWechat.value = /micromessenger/i.test(navigator.userAgent)
  window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt)
  window.addEventListener('appinstalled', onInstalled)
})

onUnmounted(() => {
  window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt)
  window.removeEventListener('appinstalled', onInstalled)
})
</script>

<template>
  <template v-if="visible">
    <Button variant="outline" size="icon" aria-label="添加到桌面" title="添加到桌面" @click="handleClick">
      <Download />
      <span class="sr-only">添加到桌面</span>
    </Button>

    <Dialog v-model:open="guideOpen">
      <DialogContent class="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>添加到手机桌面</DialogTitle>
          <DialogDescription>装到桌面后，下次点图标直接进来，不用再输网址。</DialogDescription>
        </DialogHeader>
        <div class="space-y-3 text-sm">
          <p v-if="isWechat" class="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            现在是在微信里打开的：先点右上角「…」→「在浏览器打开」，再按下面的步骤添加。
          </p>
          <!-- 步骤压到两步：iPhone 上加桌面只能由用户手动完成（苹果没有给网页开放任何接口），
               所以把「点哪儿、选哪个」写到最短，并画出那个分享图标，免得用户在自己手机上找不着。 -->
          <ol v-if="isIos" class="space-y-1.5">
            <li><span class="text-muted-foreground">1 ·</span> 点 Safari <span class="font-medium">底部</span>的 <Share class="mx-0.5 inline size-3.5 align-[-2px]" />（分享）按钮</li>
            <li><span class="text-muted-foreground">2 ·</span> 选「添加到主屏幕」→ 右上角「添加」</li>
          </ol>
          <ol v-else class="space-y-1.5">
            <li><span class="text-muted-foreground">1 ·</span> 点浏览器 <span class="font-medium">右上角</span>的「⋮」</li>
            <li><span class="text-muted-foreground">2 ·</span> 选「添加到主屏幕」（有的叫「安装应用」）</li>
          </ol>
          <p class="text-xs text-muted-foreground">桌面上会多一个「物流管理」图标；第一次从图标打开可能还要登录一次。</p>
        </div>
      </DialogContent>
    </Dialog>
  </template>
</template>
