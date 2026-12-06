import { defineContentScript } from 'wxt/sandbox'
import { MSG, handleContentMessages, sendMessage } from '../core/bus'
import type { EffectiveBlacklistPolicy } from '../core/blacklist'
import { isExtensionContextValid } from '../core/extension-context'
import { isPluginEmbedCandidate } from '../core/plugin-embed'
import type { FloatPosition } from '../core/storage-contracts'
import type { WebEmbedFeaturesConfig } from '../core/web-embed-features'
import { initCaptchaAutoFill } from '../content/captcha-auto-fill'
import { initMpBridge, tryEarlyMpEmbedGlass } from '../content/mp-bridge'
import { initPageFilePicker } from '../content/page-file-picker'
import { initPtCreds } from '../content/pt-creds'
import { initPtFloat } from '../content/pt-float'

interface BootstrapSnapshot {
  allowedInScope: boolean
  config: WebEmbedFeaturesConfig
  blacklistPolicy: EffectiveBlacklistPolicy
  theme: string
  ptFloatSupported: boolean
  floatPosition: FloatPosition | null
  totpMatch: {
    matched: boolean
    siteName?: string
  }
}

const inTopFrame = (() => {
  try {
    return window.self === window.top
  } catch {
    return false
  }
})()

async function bootTopFrameSiteFeatures(): Promise<void> {
  if (!/^https?:$/i.test(location.protocol)) return
  if (!isExtensionContextValid()) return

  let snapshot: BootstrapSnapshot | null = null
  try {
    snapshot = await sendMessage<BootstrapSnapshot>(MSG.CONTENT_BOOTSTRAP, {
      url: location.href,
    })
  } catch {
    return
  }
  if (!snapshot || !snapshot.allowedInScope || !isExtensionContextValid()) return

  const { config, blacklistPolicy, theme, ptFloatSupported, floatPosition, totpMatch } = snapshot

  if (config.torrentDetailDownloadEnabled && ptFloatSupported) {
    initPtFloat({ supported: ptFloatSupported, initialPosition: floatPosition })
  }
  if (
    (config.totpAutoFillEnabled && !blacklistPolicy.blockTotpFill) ||
    (config.captchaAutoFillEnabled && !blacklistPolicy.blockCaptchaFill)
  ) {
    initCaptchaAutoFill({
      config,
      blacklistPolicy,
      theme,
      totpMatch,
    })
  }
  if (!blacklistPolicy.blockLoginFill || !blacklistPolicy.blockCredentialSavePrompt) {
    initPtCreds({ blacklistPolicy, theme })
  }
}

export default defineContentScript({
  matches: ['<all_urls>'],
  // 仅受信任的 MoviePilot 插件内嵌子框架继续运行，普通网站子框架在入口即刻退出。
  allFrames: true,
  runAt: 'document_start',
  main() {
    if (!isExtensionContextValid()) return

    if (!inTopFrame) {
      if (!isPluginEmbedCandidate(location.href, true)) return
      tryEarlyMpEmbedGlass()
      const bootEmbed = () => {
        if (!isExtensionContextValid()) return
        initMpBridge()
      }
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootEmbed, { once: true })
      } else {
        bootEmbed()
      }
      return
    }

    const bootTop = () => {
      if (!isExtensionContextValid()) return
      handleContentMessages(undefined)
      initPageFilePicker()
      initMpBridge()
      void bootTopFrameSiteFeatures()
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootTop, { once: true })
    } else {
      bootTop()
    }
  },
})
