# 更新日志 (Changelog)

本项目遵循 [Semantic Versioning 2.0.0](https://semver.org/lang/zh-CN/) 语义化版本规范。

---

## [v2.3.0] - 2026-12-06

### ✨ 新增功能 (Features)
- **MoviePilot V3 全量适配**：兼容 V3 接口信封、用户信息、站点 Cookie 写入、未识别下载直推、插件内嵌页与智能助手交互流。
- **网页增强作用范围**：设置页新增作用范围切换，支持「全部网页生效（排除黑名单）」与「仅关联站点生效」模式。
- **黑名单四维控制**：新增独立的两步验证拦截开关，支持 `*.example.com` 通配符、内网端口隔离与备份增量合并。
- **PT 详情页老种检索推送 (#10)**：支持按标题关键词搜索、有限翻页及详情页直链兜底推送。

### 🐛 问题修复 (Bug Fixes)
- 修复自动获取每日壁纸失效问题。
- 修复图片验证码与两步验证误识别填充到普通输入框的问题。
- 修复部分站点 CK / UA 差异误报及覆盖后仍提示更新的问题。
- 修复论坛登录验证码加载异常、黑名单不生效、回帖刷新受阻及 qBittorrent 弹窗背景变白问题 (#9, #6, #2)。
- 修复 WebDAV 含中文或特殊字符账号密码时连接失败的问题。

### ⚡ 性能与安全优化 (Performance & Security)
- 收紧扩展存储访问权限，剥离内容脚本敏感数据直连并核验消息来源，移除网页 `sessionStorage` 明文密码暂存。
- 升级 PIN 为 PBKDF2 慢哈希并加入错误退避锁定，接入跨上下文存储互斥锁防止并发写覆盖。
- 补齐网络请求超时、401 单飞续期与长备份后台保活；低频视图与重型依赖按需分包，Popup 首屏体积缩减约 40%，站点列表支持渐进渲染。

---

## [v2.1.1] - 2026-10-06

### 🐛 修复与容灾增强 (Bug Fixes & Resilience)

#### 1. 修复扩展更新包下载镜像 403 黑名单拦截
- **剔除失效黑名单节点**：彻底从内置镜像列表中移除针对目标仓库实施黑名单拦截的节点（`ghfast.top`），避免一键下载更新包时报 `403 Forbidden (Forbidden by black list)` 错误。
- **重组高可用镜像源**：默认镜像重组为经过验证的高可用列表（优先选用 `https://ghproxy.net/`、`https://gh-proxy.com/`、`https://mirror.ghproxy.com/` 等）。

#### 2. 下载镜像健康嗅探与自适应降级寻址
- **轻量前置健康探测**：新增 `probeDownloadUrl` 机制，在发起扩展更新下载前通过轻量级 HEAD 请求嗅探节点可用性，遇 403 黑名单、502 网关错误或超时在毫秒级自动跳过异常节点。
- **多镜像自动轮换寻址**：新增 `resolveOptimalDownloadUrl` 寻址策略，按顺序对候选镜像节点进行探测与轮换，自动匹配首个可用的高速加速链接。
- **官方直连平滑兜底**：当全部第三方镜像节点均探测失败或网络阻断时，平滑降级回退至 GitHub Release 官方原始下载地址，确保更新流程不因代理失效而中断。

#### 3. 浏览器下载中断监听与发布页容灾兜底
- **下载生命周期监听**：在 `downloadExtensionUpdate` 中接入 `chrome.downloads.onChanged` 实时监听。
- **中断自动回退发布页**：若下载因网络异常、拦截或权限错误中断（`interrupted`），自动降级打开 GitHub Releases 官方发布页，彻底消除用户界面无响应或静默失败问题。

### 🧪 自动化测试 (Tests)
- 补充扩展更新镜像健康嗅探、降级寻址、直连回退及下载中断监听等单元测试；
- 54 个测试套件、244 项单元测试全部保持 100% 通过。

---

## [v2.1.0] - 2026-10-05

### 🚀 新增与优化 (Features & Improvements)

#### 1. MoviePilot V3 全面适配
- **API 响应信封兼容**：重构 API 数据解析层，全面适配 MoviePilot V3 的 `{ success: true, data: ... }` / `{ items: ... }` 标准响应包装，同时向后兼容 V2 扁平结构。
- **用户信息获取兼容**：`fetchCurrentUser` 智能解包 V3 用户数据对象，避免用户信息解析失败导致状态异常。
- **站点管理与支持列表解包**：
  - `fetchSites` 增加多形态解包器（`unwrapSites`），保证站点列表正确解析与持久化存储；
  - `fetchSupportingSites` 适配 V3 适配站点字典，自动剥离包装层与保留控制字段。
- **站点数据视图容错**：`SiteDataView` 强化站点列表空值容错与去重映射，防止异步加载时前端渲染崩溃。

#### 2. Cookie (CK) 检测与同步链路重构
- **双路并行抓取容灾**：`getDomainCookies` 改为按 `url` 与 `domain`（Host 维度）并行获取并去重合并，彻底解决二级域名、跨路径及通配域名 Cookie 漏读问题。
- **智能 Cookie 差异判定 (Diff)**：
  - **噪声清单扩展**：大幅扩展过滤正则，智能忽略百度统计（`hm_lvt_` / `hm_lpvt_`）、微软 Clarity（`_clck` / `_clsk`）、站点偏好设置（`theme` / `skin` / `lang` / `language` / `locale` / `sidebar_`）等无害 Cookie；
  - **核心鉴权精准比对**：重构 `hasCookieDiff` 算法，仅当关键凭证（`isAuthCookieName`）发生增删改时才触发差异预警，彻底消除虚假的“CK 发生变化”误报。
- **服务端同步安全加固**：
  - `syncSiteToServer` 优先复用页面捕获的 `browserCookies`，并加入空值兜底保护，防止网络异常时原有 Cookie 被意外覆盖；
  - 修复多运行环境下 `self.navigator.userAgent` 兼容性，统一采用 `globalThis.navigator.userAgent`。

#### 3. 扩展在线更新基础能力与关于页面交互
- **GitHub Token 自动注入鉴权**：检查更新时自动从 MoviePilot 系统安全读取 `GITHUB_TOKEN`，认证请求配额由 60 次/小时提升至 5000 次/小时，有效解决公用出口 IP 配额耗尽导致的 403 Rate Limit 问题。
- **403 Rate Limit 防击穿与智能冷却**：解析 GitHub API `x-ratelimit-reset` 响应头，自动开启限流冷却窗口，避免向已限流的 API 反复发起无效网络请求。
- **静态 CDN 全球免限流降级兜底**：遇到 GitHub 403 限流或网络异常时，自动无缝降级至 jsDelivr CDN 静态源读取最新版本，国内网络免代理直连秒开。
- **关于页面版本交互增强**：
  - 发现新版本时在版本标签上直观展示更新徽章（Badge）与呼吸动画；
  - 悬停浮层展示新版本号与更新说明；
  - 支持直接一键下载安装包与一键直达 Releases 发布页；
  - 全面适配浅色与深色模式。

### 🧪 自动化测试 (Tests)
- 新增 `tests/cookie-diff-sync.test.ts`：覆盖 Cookie 抓取去重、噪声过滤与有效差异比对；
- 新增 `tests/user-service.test.ts`：覆盖 V2 原生格式与 V3 信封包装的用户数据解包；
- 新增 `tests/extension-update.test.ts`：覆盖版本号比较、Release 资产解析、Token 注入、CDN 兜底及 403 冷却防击穿。

---

## [v2.0.0] - 2026-09-03

### 🚀 重大重构 (Initial Release 2.0)
- 使用 WXT、Vue 3、Element Plus 和 TypeScript 全面重构为 Chrome Manifest V3 扩展。
- 完成站点管理、站点数据、下载管理、TOTP 两步验证、加密凭据、插件管理、智能助手、用户信息和设置九大核心功能模块。
- 建立 Public、Private、Device、Assets、Cache 五类存储边界及 IndexedDB 资产仓。
- 敏感数据统一使用 Web Crypto（AES-GCM / PBKDF2）加密信封保存。
- 支持恢复密钥、本地加密 JSON 导出导入、MoviePilot 服务端快照及 WebDAV 远端快照备份与还原。
- 实现本地 ONNX Runtime Web、MoviePilot OCR 与 AI 视觉三级验证码识别容灾链。
- 凭据管理支持 Bitwarden 登录凭据与 TOTP 导入，支持按 PT站点、内网服务、自定义标签分组。
