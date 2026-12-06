// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import {
  detectCaptchaCandidate,
  findLoginCredentialFields,
  findTotpTarget,
} from '../content/auto-fill-matcher'

function mockRect(
  el: Element,
  rect: { left: number; top: number; width: number; height: number },
): void {
  const full: DOMRect = {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  }
  el.getBoundingClientRect = () => full
}

describe('两步验证与图片验证码 DOM 精准匹配与防误填', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    document.title = '测试站点'
  })

  it('页面正文含“动态/令牌/两步验证”说明且仅有单个普通输入框时，绝不盲填 TOTP', () => {
    document.body.innerHTML = `
      <div class="nav">首页 | 用户动态 | API 令牌说明 | 本站支持两步验证安全保护</div>
      <main>
        <div class="post-editor">
          <input id="postTitle" type="text" placeholder="请输入帖子标题" />
        </div>
      </main>
    `
    mockRect(document.getElementById('postTitle')!, { left: 100, top: 120, width: 260, height: 36 })

    expect(findTotpTarget()).toBeNull()
  })

  it('密码框下方紧跟邀请码、端口或普通安全提问框时，绝不误判为 TOTP', () => {
    document.body.innerHTML = `
      <form>
        <input id="user" type="text" name="username" placeholder="用户名" />
        <input id="pass" type="password" name="password" placeholder="密码" />
        <input id="invite" type="text" name="invite_code" placeholder="请输入邀请码" />
        <input id="answer" type="text" name="secanswer" placeholder="安全提问答案" />
      </form>
    `
    mockRect(document.getElementById('user')!, { left: 100, top: 60, width: 220, height: 34 })
    mockRect(document.getElementById('pass')!, { left: 100, top: 110, width: 220, height: 34 })
    mockRect(document.getElementById('invite')!, { left: 100, top: 160, width: 220, height: 34 })
    mockRect(document.getElementById('answer')!, { left: 100, top: 210, width: 220, height: 34 })

    expect(findTotpTarget()).toBeNull()
  })

  it('同行 6 个 Cron 窄框或短信 6 格框不误判为 TOTP，真实 6 格 2FA 框精准命中', () => {
    document.body.innerHTML = `
      <div class="cron-row">
        <input class="c" type="text" value="*" />
        <input class="c" type="text" value="*/5" />
        <input class="c" type="text" value="*" />
        <input class="c" type="text" value="*" />
        <input class="c" type="text" value="*" />
        <input class="c" type="text" value="*" />
      </div>
      <div class="sms-card">
        <p>短信验证码已发送至手机，58s 后重发</p>
        <div class="pin-box">
          <input class="s" type="text" maxlength="1" />
          <input class="s" type="text" maxlength="1" />
          <input class="s" type="text" maxlength="1" />
          <input class="s" type="text" maxlength="1" />
          <input class="s" type="text" maxlength="1" />
          <input class="s" type="text" maxlength="1" />
        </div>
      </div>
    `
    document.querySelectorAll('.c').forEach((el, i) => {
      mockRect(el, { left: 40 + i * 50, top: 40, width: 42, height: 32 })
    })
    document.querySelectorAll('.s').forEach((el, i) => {
      mockRect(el, { left: 40 + i * 46, top: 140, width: 38, height: 42 })
    })

    expect(findTotpTarget()).toBeNull()

    // 挂载真实 6 格 Google Authenticator 面板
    const mfaWrap = document.createElement('div')
    mfaWrap.innerHTML = `
      <div class="mfa-panel">
        <h3>双重验证 (Google Authenticator)</h3>
        <div class="otp-grid">
          <input class="m" type="text" maxlength="1" inputmode="numeric" />
          <input class="m" type="text" maxlength="1" inputmode="numeric" />
          <input class="m" type="text" maxlength="1" inputmode="numeric" />
          <input class="m" type="text" maxlength="1" inputmode="numeric" />
          <input class="m" type="text" maxlength="1" inputmode="numeric" />
          <input class="m" type="text" maxlength="1" inputmode="numeric" />
        </div>
      </div>
    `
    document.body.appendChild(mfaWrap)
    const mfaInputs = Array.from(mfaWrap.querySelectorAll('.m')) as HTMLInputElement[]
    mfaInputs.forEach((el, i) => {
      mockRect(el, { left: 40 + i * 46, top: 260, width: 38, height: 42 })
    })

    expect(findTotpTarget()).toEqual(mfaInputs)
  })

  it('短信验证码框（含“获取验证码”按钮）即使同页存在普通图片也绝不触发图形验证码填充', () => {
    document.body.innerHTML = `
      <div class="banner">
        <img id="brandImg" src="https://site.test/static/brand-badge.png" width="120" height="40" />
      </div>
      <form class="login-form">
        <div class="ant-form-item">
          <input id="smsInput" type="text" name="verify_code" placeholder="请输入验证码" />
          <button type="button">获取验证码</button>
        </div>
      </form>
    `
    mockRect(document.getElementById('brandImg')!, { left: 20, top: 20, width: 120, height: 40 })
    mockRect(document.getElementById('smsInput')!, { left: 100, top: 220, width: 180, height: 36 })

    expect(findTotpTarget()).toBeNull()
    expect(detectCaptchaCandidate()).toBeNull()
  })

  it('图形验证码旁边的下拉选择框、数值步进器或带异义业务标签的输入框绝不被误关联', () => {
    document.body.innerHTML = `
      <div class="plugin-config">
        <img id="capPreview" src="https://site.test/docs/captcha-sample.png" width="110" height="38" />
        <div class="el-select">
          <input id="selectInput" type="text" placeholder="请选择识别引擎" />
        </div>
        <div class="el-form-item">
          <label class="el-form-item__label">超时时间</label>
          <input id="timeoutInput" type="text" placeholder="请输入秒数" />
        </div>
        <div class="el-input-number">
          <input id="retryInput" type="number" />
        </div>
      </div>
    `
    mockRect(document.getElementById('capPreview')!, { left: 100, top: 100, width: 110, height: 38 })
    mockRect(document.getElementById('selectInput')!, { left: 100, top: 148, width: 180, height: 34 })
    mockRect(document.getElementById('timeoutInput')!, { left: 220, top: 100, width: 140, height: 34 })
    mockRect(document.getElementById('retryInput')!, { left: 100, top: 190, width: 120, height: 34 })

    expect(detectCaptchaCandidate()).toBeNull()
  })

  it('NexusPHP 登录页同时包含图片验证码与两步验证时各自精准命中、互不串台', () => {
    document.body.innerHTML = `
      <div class="top-bar">
        <input id="topSearch" type="text" name="search" placeholder="搜索种子" />
      </div>
      <form action="takelogin.php" method="post">
        <table>
          <tr>
            <td class="rowhead">用户名</td>
            <td><input id="loginUser" type="text" name="username" /></td>
          </tr>
          <tr>
            <td class="rowhead">密码</td>
            <td><input id="loginPass" type="password" name="password" /></td>
          </tr>
          <tr>
            <td class="rowhead">图片验证码</td>
            <td>
              <input id="capInput" type="text" name="imagestring" />
              <img id="capImg" src="https://pt.test/image.php?action=regimage&hash=1" width="130" height="40" />
            </td>
          </tr>
          <tr>
            <td class="rowhead">两步验证(2FA)</td>
            <td><input id="totpInput" type="text" name="code" placeholder="未开启请留空" /></td>
          </tr>
        </table>
      </form>
    `
    mockRect(document.getElementById('topSearch')!, { left: 400, top: 12, width: 200, height: 30 })
    mockRect(document.getElementById('loginUser')!, { left: 160, top: 100, width: 200, height: 32 })
    mockRect(document.getElementById('loginPass')!, { left: 160, top: 144, width: 200, height: 32 })
    mockRect(document.getElementById('capInput')!, { left: 160, top: 188, width: 120, height: 32 })
    mockRect(document.getElementById('capImg')!, { left: 290, top: 184, width: 130, height: 40 })
    mockRect(document.getElementById('totpInput')!, { left: 160, top: 236, width: 200, height: 32 })

    const totp = findTotpTarget()
    expect(totp).toBe(document.getElementById('totpInput'))

    const captcha = detectCaptchaCandidate()
    expect(captcha).not.toBeNull()
    expect(captcha?.input).toBe(document.getElementById('capInput'))
    expect(captcha?.image).toBe(document.getElementById('capImg'))

    const creds = findLoginCredentialFields()
    expect(creds.userInput).toBe(document.getElementById('loginUser'))
    expect(creds.pwInput).toBe(document.getElementById('loginPass'))

    // 当图形验证码框已有内容时，不再重复自动覆盖
    ;(document.getElementById('capInput') as HTMLInputElement).value = 'ABCD'
    expect(detectCaptchaCandidate({ requireEmptyInput: true })).toBeNull()
  })

  it('独立两步验证步骤面板（如 MoviePilot V3 LoginMfaStep 或专用 2FA 卡片）精准识别', () => {
    document.body.innerHTML = `
      <div class="mfa-step">
        <h2>双重验证</h2>
        <p>请输入身份验证器应用中的 6 位数字验证码</p>
        <input id="stepCode" type="text" inputmode="numeric" maxlength="6" />
      </div>
    `
    mockRect(document.getElementById('stepCode')!, { left: 120, top: 160, width: 220, height: 40 })

    expect(findTotpTarget()).toBe(document.getElementById('stepCode'))
  })
})
