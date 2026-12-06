import { describe, expect, it } from 'vitest'
import {
  isImageCaptchaSemanticText,
  isTotpSemanticText,
  SEARCH_LIKE_KEYWORDS_REGEX,
} from '../content/captcha-auto-fill'

describe('两步验证输入框语义分类', () => {
  it('示例站“请输入二步验证码”识别为 TOTP，不识别为图片验证码', () => {
    const text = 'form_item__2fa ant-input 请输入二步验证码'

    expect(isTotpSemanticText(text)).toBe(true)
    expect(isImageCaptchaSemanticText(text)).toBe(false)
  })

  it('简繁两步验证语义均优先于通用验证码词', () => {
    for (const text of [
      '请输入两步验证码',
      '請輸入兩步驗證碼',
      '双因素验证码',
      '雙因素驗證碼',
      '动态验证码',
      '動態驗證碼',
      'otpCode 一次性密码',
      'mfa-step__input Google Authenticator',
    ]) {
      expect(isTotpSemanticText(text)).toBe(true)
      expect(isImageCaptchaSemanticText(text)).toBe(false)
    }
  })

  it('拒绝将 CSS 随机哈希、单词子串、API 令牌及社区动态误判为 TOTP', () => {
    for (const text of [
      'ant-input css-12fa9k sc-9otp2a prc-mfa8x',
      'hotspot blogspot author authority',
      'api_token 请输入 API 令牌',
      'access_token 个人访问令牌',
      'plugin_token 插件令牌',
      '发布动态 搜索动态 动态壁纸',
    ]) {
      expect(isTotpSemanticText(text)).toBe(false)
    }
  })

  it('普通图形验证码仍归类为图片验证码，排除短信/邮箱/邀请码等非图形码', () => {
    for (const text of [
      '请输入验证码',
      '請輸入驗證碼',
      '图形验证码',
      '圖片驗證碼',
      'captcha verify_code',
      'imagestring 校验码',
    ]) {
      expect(isImageCaptchaSemanticText(text)).toBe(true)
    }

    for (const text of [
      '短信验证码 sms_code',
      '邮箱验证码 email_code',
      '邀请码 invite_code',
      '激活码 activation',
      '优惠码 promo',
      '提取码',
      '邮政编码 postcode',
      'API 令牌 api_token',
    ]) {
      expect(isImageCaptchaSemanticText(text)).toBe(false)
    }
  })
})

describe('搜索/快捷定位输入框识别', () => {
  it('GitHub 顶部「转到文件」快捷搜索框被识别为搜索框（避免 TOTP 误识别）', () => {
    for (const text of [
      'prc-components-FileResultsList-ivWkTK FormControl-input 转到文件',
      'FormControl-input FormControl-placeholder-trigger Go to file',
      'command_palette_search text',
    ]) {
      expect(SEARCH_LIKE_KEYWORDS_REGEX.test(text)).toBe(true)
    }
  })

  it('一般搜索/查询/筛选关键字仍命中', () => {
    for (const text of ['q', 'query', 'search', '搜索', '关键词', '筛选']) {
      expect(SEARCH_LIKE_KEYWORDS_REGEX.test(text)).toBe(true)
    }
  })
})
