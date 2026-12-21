# Gemini AI 订阅 CDK 自助兑换系统 (`cdk-portal`)

面向本项目的独立 CDK 自助兑换与运营后台源码，支持 **Docker 一键部署**，采用 **极简金融科技风格（Minimalist Fintech）** 设计语言、企业级三层 Design Token 架构与完整品牌识别（CIP）资产，提供三步式自助兑换体验，完整对接本项目的上游订阅接口。

## 最新更新（v1.2.4）

- **仅允许浏览器插件一键授权开关（默认开启）**：后台系统设置新增 `extensionOnlyAuth`（默认开启），自动隐藏前台手动粘贴 Cookie 入口并在接口层返回 `403 EXTENSION_AUTH_REQUIRED`，引导用户统一通过配套浏览器插件一键授权；管理员可按需在后台随时开启或关闭。
- **账号支付锁区卡单审批机制（`AWAITING_REGION_CONFIRM`）**：当用户兑换 CDK 时若检测到 Google 账号支付资料锁定在其他国家（与下单地区不一致），系统不再直接盲扣或直接失败，而是**先卡单挂起**并立即通过 Telegram（`orderRegionLock`）与后台通知管理员。管理员在后台「兑换订单」点击 **「锁区审批」** 可查看真实锁定地区，选择 **「按锁定地区继续执行付款」**（仅允许锁定地区）或 **「拒绝并取消订单（退回 CDK）」**；客户前台同步清晰回显锁区国家与审核状态。
- **全面适配 Plus / 年付 AI 套餐目录**：默认内置并支持同步上游 `GEMINI_PLUS`、`GEMINI_PLUS_ANNUAL`、`GEMINI_PRO`、`GEMINI_PRO_ANNUAL`、`GEMINI_ULTRA_5X`、`GEMINI_ULTRA_20X`（排除纯空间套餐，Ultra 仅支持月付）。
- **管理后台一键在线更新**：仪表盘点击「检测更新」→「一键在线更新」即可凭已配置的上游 API Key 自动拉取主站更新包，逐文件 SHA-256 校验、自动备份旧文件至 `data/update-backups/`、原子覆写并平滑触发 Docker/进程守护自动重启生效，全程不触碰 `data/`、`.env` 与 `default-config.json`。

- **管理员后台人工 3DS 安全验证**：订单触发发卡行 3DS 安全验证（`AWAITING_3DS`）时，后台「兑换订单」与「仪表盘总览」自动高亮 `等待 3DS 验证` 并提供 **「人工 3DS 验证」** 交互弹窗，支持每 2 秒实时同步画面与倒计时、点击截图坐标、点击验证打开银行页、页面快捷按钮、提交 OTP 验证码、继续订阅与取消验证。
- **客户前台 3DS 引导提示**：当订单进入 3DS 验证或因 3DS 未完成失败时，前台自动展示醒目提示，引导客户一键复制订单号并联系客服进行人工验证订阅付款；客服在后台完成后前台实时自动更新为开通成功。
- **Telegram 3DS 实时告警**：新增 `orderThreeDs` 通知事件（默认开启），发卡行触发 3DS 时第一时间推送给管理员介入处理。
- **后台登录会话安全加固**：管理员登录有效期由 7 天缩短为 12 小时（可通过 `ADMIN_SESSION_TTL_HOURS` 调整），修改密码后立即作废全部历史登录态并强制重新登录，变更 2FA 时自动踢出其他设备，后台新增「强制全部设备下线」按钮。
- **防假订单 / 防假号 / 防刷单风控**：严格校验 Google 登录态 Cookie 长度、字符结构与配套字段，拦截假 Cookie 与临时/伪造邮箱；强制会话槽位与 CDK 一一绑定并加并发提交锁；单账号累计失败 5 次自动熔断、单 CDK 自动退回上限 5 次（防止 1 个 CDK 无限循环刷单）；全部公开接口增加 IP 滑动窗口限流与 CDK/订单爆破 15 分钟封禁。

## UI 风格与品牌设计体系（v1.2.1）

- **极简金融科技视觉**：采用浅色纸岩（`#F6F7F9` / `#FFFFFF`）与深色终端石墨（`#090C10` / `#0E141E`）双主题画布、机构钴蓝主强调色（`#0052FF`）、结算翠绿状态色（`#059669`），全站账单/卡密/KPI 强制 `tabular-nums` 等宽数字对齐。
- **企业级 Design Token 架构**：内置 `public/assets/tokens.css`（三层语义令牌）与 W3C DTCG 规范 `public/assets/tokens.json`，搭配 `docs/DESIGN-SYSTEM.md`，支持团队快速白标换肤与多渠道部署。
- **品牌识别（CIP）与定制图标**：内建矢量主标 `brand-logo.svg`、横版组合锁标 `brand-lockup.svg`、矢量站点图标 `favicon.svg` 及统一 `24×24 / 1.75px` 描边金融科技 SVG 图标体系。
- **AI 生成真实视觉素材**：集成前台磨砂建筑玻璃精算 Hero 横幅（`hero-fintech-banner.jpg`）与后台双栏安全金库视觉（`auth-vault-visual.jpg`），告别廉价占位图。

## 核心功能

- **前台自助兑换页（`/` 与 `/gemini`）**
  - 三步式引导：`验证 CDK` → `授权 Google 账号` → `自动开通与实时进度`
  - **双授权模式**：原生对接本项目浏览器扩展 `KC-GPAY-HH`（`GP_EXT_PING` / `GP_EXT_SCAN` / `GP_EXT_SYNC_SLOT` 一键同步），同时支持手动粘贴 Cookie JSON / Header 导入
  - 支持前台订单/CDK 实时进度查询、明暗主题切换、公告条、套餐展示与使用指南
- **后台管理中心（`/admin`）**
  - **2FA 双因素认证**：纯内建 RFC 6238 TOTP（离线 SVG 二维码，兼容 Google Authenticator / 1Password / Authy）+ 8 个一次性恢复码 + 登录限流
  - **CDK 管理**：按套餐/国家覆盖/前缀/批次/有效期批量生成、一键复制与 TXT 导出、禁用/释放/批量删除
  - **套餐管理**：映射上游 `GEMINI_PLUS` / `GEMINI_PLUS_ANNUAL` / `GEMINI_PRO` / `GEMINI_PRO_ANNUAL` / `GEMINI_ULTRA_5X` / `GEMINI_ULTRA_20X`，支持一键同步上游套餐、设置默认地区、是否允许用户自选国家、绑定专属卡池分组
  - **使用国家地区管理**：内置 11 国预设（JP/US/HK/TW/TR/ID/IN/PH/BD/EG/BO），支持自定义新增、每国家专属出口代理（`proxy`），实时统计该国可用卡库存；账单街道/城市/邮编/电话自动按目标国家配套生成
  - **卡池管理**：卡号与 CVV 使用 **AES-256-GCM** 加密落盘，前端永不回传明文；支持单张添加与批量导入（自动 Luhn + 卡组织 BIN + 有效期校验 + 去重）；支持最少使用/轮询/单卡优先耗尽三种调度策略、单卡最大次数、冷却时间、按国家与分组精准匹配、上游拒付自动停卡
  - **兑换订单管理**：完整时间线、所用 CDK/国家/卡尾号/上游订单号追踪、手动同步、取消、手动释放 CDK 与**管理员人工 3DS 验证弹窗**
  - **Telegram 通知**：支持 Bot Token 加密存盘、多 Chat ID、群组 Topic Thread ID、自定义反代 API 地址、7 类精细事件开关（新单/成功/失败拒付/触发 3DS 人工验证/卡池低余量/CDK 低库存/管理员登录）、一键测试与推送日志

## 上游主站 API 对接

直接对接主站（默认自动预置 `https://gemini.vpss.eu.cc`）的 `/api/v1/*` 接口：
- 鉴权：`Authorization: Bearer gp_live_xxx`（在主站个人中心「API 对接」生成）
- 流程：`POST /api/v1/sessions/slot` → 扩展一键授权或手动推送 Cookie → `POST /api/v1/orders`（传入 `plan`, `region`, `regionLockPolicy: "confirm"`, `sessionId`, `sessionToken`, `proxy`, `card`）→ 轮询 `GET /api/v1/orders/:id`；若遇账号支付锁区（`AWAITING_REGION_CONFIRM`），自动卡单通知管理员并通过 `GET/POST /api/v1/orders/:id/region-confirm` 审批放行或取消；若遇发卡行 3DS（`AWAITING_3DS`），管理后台自动代理调用 `GET /api/v1/orders/:id/3ds`、`GET /api/v1/orders/:id/3ds/screenshot?format=base64` 与 `POST /api/v1/orders/:id/3ds/action` 完成人工验证。

## Docker 快速部署

```bash
cd cdk-portal
cp .env.example .env

# 建议先生成固定 32 字节加密主密钥并写入 .env 的 MASTER_KEY
openssl rand -hex 32

# 编辑 .env，配置 ADMIN_PASS、UPSTREAM_URL、UPSTREAM_API_KEY
docker compose up -d --build
```

查看首次初始化生成的管理员账号密码（若未在 `.env` 指定 `ADMIN_PASS`）：

```bash
docker compose logs -f cdk-portal
```

部署完成后访问：
- 前台兑换页：`http://你的域名或IP:3800/gemini`
- 管理后台：`http://你的域名或IP:3800/admin`（强烈建议登录后立即开启 2FA）

## 本地开发与测试

```bash
cd cdk-portal
npm install
npm test
npm start
```
