# Google AI 个人订阅开通台 (`cdk-portal`)

个人专用的 Google AI / ChatGPT 自动开通工作台与管理后台源码，支持 **Docker 一键部署**。**CDK 功能已全面禁用**，所有前台页面、业务接口与云端登录 WebSocket 均要求个人账号登录后方可使用；登录后无需兑换码，直接选择套餐与地区即可开通。

## 个人直用模式（已禁用 CDK）

- **全站登录鉴权**：未登录访问 `/`、`/gemini`、`/redeem` 会自动重定向至 `/admin?next=/gemini`；`/api/public/*` 全部接口与云端登录 WebSocket 升级均校验个人登录 Cookie（仅保留 `/health` 供容器健康检查）。
- **禁用 CDK 链路**：`/api/public/cdk/verify` 与 `/api/admin/cdks*`、`/api/admin/orders/:id/refund-cdk` 均返回 `410 CDK_DISABLED`，管理后台已移除 CDK 管理菜单、生成/导出/退 CDK 按钮及相关配置项。
- **登录后直接开通**：登录后进入 `/gemini`（或在后台点击「直接开通工作台」），第一步直接点击套餐卡片并选定地区，第二步完成扩展推送 / 云端直登 / Cookie / ChatGPT Session 授权后即可一键提交，并可在「订单记录」查看最近个人订单。

## 历史更新（v1.2.4）

- **仅允许浏览器插件一键授权开关（默认开启）**：后台系统设置新增 `extensionOnlyAuth`（默认开启），自动隐藏前台手动粘贴 Cookie 入口并在接口层返回 `403 EXTENSION_AUTH_REQUIRED`，引导用户统一通过配套浏览器插件一键授权；管理员可按需在后台随时开启或关闭。
- **已有账单资料账号保护**：卡池绑卡订单在填卡/扣款前固定使用 `regionLockPolicy: "reject"`。一旦上游检测到账号本身已有账单/支付资料，订单立即终止并提示 **“当前账号与系统账单地址不符，请手动关闭账单资料”**，不会绑定卡池卡片、不会发起扣款，也不会进入管理员锁区审批继续付款。仅明确选择「复用账号已有卡」的升级订单保留原锁区审批流程。
- **全面适配 Plus / 年付 AI 套餐目录**：默认内置并支持同步上游 `GEMINI_PLUS`、`GEMINI_PLUS_ANNUAL`、`GEMINI_PRO`、`GEMINI_PRO_ANNUAL`、`GEMINI_ULTRA_5X`、`GEMINI_ULTRA_20X`（排除纯空间套餐，Ultra 仅支持月付）。
- **管理后台一键在线更新**：仪表盘点击「检测更新」→「一键在线更新」即可凭已配置的上游 API Key 自动拉取主站更新包，逐文件 SHA-256 校验、自动备份旧文件至 `data/update-backups/`、原子覆写并平滑触发 Docker/进程守护自动重启生效，全程不触碰 `data/`、`.env` 与 `default-config.json`。

- **全用户人工 3DS 安全验证**：订单触发发卡行 3DS 安全验证（`AWAITING_3DS`）时，订单所属用户可直接在前台打开人工验证工作台完成操作，管理员也可在后台「兑换订单」与「仪表盘总览」协助处理。工作台支持实时同步验证画面与倒计时、点击截图坐标、点击验证打开银行页、页面快捷按钮、提交 OTP 验证码、继续订阅与取消验证。
- **客户前台 3DS 引导提示**：当订单进入 3DS 验证或因 3DS 未完成失败时，前台自动展示醒目提示并提供 **「打开人工验证工作台」** 按钮；用户完成操作后，前台实时自动更新为开通成功。
- **Telegram 3DS 实时告警**：新增 `orderThreeDs` 通知事件（默认开启），发卡行触发 3DS 时第一时间推送给管理员介入处理。
- **后台登录会话安全加固**：管理员登录有效期由 7 天缩短为 12 小时（可通过 `ADMIN_SESSION_TTL_HOURS` 调整），修改密码后立即作废全部历史登录态并强制重新登录，变更 2FA 时自动踢出其他设备，后台新增「强制全部设备下线」按钮。
- **防假订单 / 防假号 / 防刷单风控**：严格校验 Google 登录态 Cookie 长度、字符结构与配套字段，拦截假 Cookie 与临时/伪造邮箱；强制会话槽位与 CDK 一一绑定并加并发提交锁；单账号累计失败 5 次自动熔断、单 CDK 自动退回上限 5 次（防止 1 个 CDK 无限循环刷单）；全部公开接口增加 IP 滑动窗口限流与 CDK/订单爆破 15 分钟封禁。

## UI 风格与品牌设计体系（v1.2.1）

- **极简金融科技视觉**：采用浅色纸岩（`#F6F7F9` / `#FFFFFF`）与深色终端石墨（`#090C10` / `#0E141E`）双主题画布、机构钴蓝主强调色（`#0052FF`）、结算翠绿状态色（`#059669`），全站账单/卡密/KPI 强制 `tabular-nums` 等宽数字对齐。
- **企业级 Design Token 架构**：内置 `public/assets/tokens.css`（三层语义令牌）与 W3C DTCG 规范 `public/assets/tokens.json`，搭配 `docs/DESIGN-SYSTEM.md`，支持团队快速白标换肤与多渠道部署。
- **品牌识别（CIP）与定制图标**：内建矢量主标 `brand-logo.svg`、横版组合锁标 `brand-lockup.svg`、矢量站点图标 `favicon.svg` 及统一 `24×24 / 1.75px` 描边金融科技 SVG 图标体系。
- **AI 生成真实视觉素材**：集成前台磨砂建筑玻璃精算 Hero 横幅（`hero-fintech-banner.jpg`）与后台双栏安全金库视觉（`auth-vault-visual.jpg`），告别廉价占位图。

## 核心功能

- **个人直用开通工作台（`/` 与 `/gemini`，需登录）**
  - 三步式引导：`选择套餐与地区` → `授权账号` → `自动开通与实时进度`
  - **双授权模式**：原生对接本项目浏览器扩展 `KC-GPAY-HH`（`GP_EXT_PING` / `GP_EXT_SCAN` / `GP_EXT_SYNC_SLOT` 一键同步），同时支持手动粘贴 Cookie JSON / Header 导入
  - **会话位保护**：上游授权会话位（session slot）有效期为 30 分钟，页面实时显示剩余时间；会话位映射使用主密钥加密持久化并在 TTL 内清理，部署或进程重启后不会把已授权会话直接判为过期；页面会忽略旧会话位迟到响应，提交时遇到真实过期才自动换新会话位
  - 支持最近个人订单列表、按订单号实时进度查询、明暗主题切换、公告条、套餐切换与使用指南
- **后台管理中心（`/admin`）**
  - **数据实时同步**：管理后台通过 `GET /api/admin/events`（SSE）订阅数据库变更，卡池、订单、套餐、地区、成员配额、Telegram 日志与系统设置变更后自动刷新当前面板；保留当前菜单、筛选条件、搜索词与滚动位置，弹窗打开或设置表单有未保存内容时暂缓覆盖，页面隐藏时暂停并在切回后立即同步，断线后自动重连并启用定时轮询兜底。
  - **2FA 双因素认证**：纯内建 RFC 6238 TOTP（离线 SVG 二维码，兼容 Google Authenticator / 1Password / Authy）+ 8 个一次性恢复码 + 登录限流
  - **套餐管理**：映射上游 `GEMINI_PLUS` / `GEMINI_PLUS_ANNUAL` / `GEMINI_PRO` / `GEMINI_PRO_ANNUAL` / `GEMINI_ULTRA_5X` / `GEMINI_ULTRA_20X`，支持一键同步上游套餐、设置默认地区、是否允许用户自选国家、绑定专属卡池分组
  - **使用国家地区管理**：内置 11 国预设（JP/US/HK/TW/TR/ID/IN/PH/BD/EG/BO），支持自定义新增、每国家专属出口代理（`proxy`），实时统计该国可用卡库存；账单街道/城市/邮编/电话自动按目标国家配套生成
  - **卡池管理**：卡号与 CVV 使用 **AES-256-GCM** 加密落盘，前端永不回传明文；支持单张添加与批量导入（空格分隔 `卡号 MM/YY CVV`、竖线/逗号/制表符分隔及表格上传，自动 Luhn + 卡组织 BIN + 有效期校验 + 去重）；支持最少使用/轮询/单卡优先耗尽三种调度策略、单卡最大次数、冷却时间、按国家与分组精准匹配、上游拒付自动停卡；每张卡固定绑定 Dover, Delaware 免税账单地址（`696 South West Street, 19904` 或 `824 Maryland Avenue, 19901`），空值及非白名单地址会自动换绑，卡池列表逐行展示绑定地址
  - **开通订单管理**：完整时间线、国家/卡尾号/上游订单号追踪、手动同步、取消、锁区审批与**管理员人工 3DS 验证弹窗**
  - **Telegram 通知**：支持 Bot Token 加密存盘、多 Chat ID、群组 Topic Thread ID、自定义反代 API 地址、事件开关（新单/成功/失败拒付/触发 3DS 人工验证/锁区审批/卡池低余量/管理员登录）、一键测试与推送日志

## 上游主站 API 对接

直接对接管理员在后台配置的上游主站 `/api/v1/*` 接口：
- 鉴权：`Authorization: Bearer gp_live_xxx`（在主站个人中心「API 对接」生成）
- 流程：`POST /api/v1/sessions/slot` → 扩展一键授权或手动推送 Cookie → `POST /api/v1/orders`（卡池绑卡订单固定传入 `regionLockPolicy: "reject"`，并传入 `plan`, `region`, `sessionId`, `sessionToken`, `proxy`, `card`）→ 轮询 `GET /api/v1/orders/:id`；若上游检测到账号已有账单/支付资料，订单在绑卡前终止并显示“当前账号与系统账单地址不符，请手动关闭账单资料”；仅明确复用账号已有卡的升级订单保留 `AWAITING_REGION_CONFIRM` 锁区审批；若遇发卡行 3DS（`AWAITING_3DS`），订单所属用户与管理员均可通过前台或管理后台代理调用 `GET /api/v1/orders/:id/3ds`、`GET /api/v1/orders/:id/3ds/screenshot?format=base64` 与 `POST /api/v1/orders/:id/3ds/action` 完成人工验证。

## 低风控节奏（后台可配置）

为降低 Google 充值过程中触发风控与拒付的概率，所有开通单在提交上游建单前统一经过「安全节奏队列」。以下配置均在后台「环境与 2FA → 调度、风控与会话策略」中修改，保存后热生效，无需改代码或重启容器：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| 订单同时执行数 `orderMaxConcurrent` | 1 | 全局同时向上游建单的订单数上限（1–4，越大越快也越容易触发风控） |
| 订单排队随机间隔 `orderQueueGapMinSec` / `orderQueueGapMaxSec` | 8 / 20 秒 | 相邻两次建单之间随机等待的秒数区间（0 表示不等待） |

- **统一队列**：插件授权、云端免插件直登、ChatGPT Session 三种下单入口共享同一个全局队列，按 FIFO 放行并同时受并发上限与随机间隔约束；排队期间授权会话过期会直接提示重新授权，且不会占用卡片。
- 门户侧控制的是建单排队与并发；上游 Worker 内部的页面点击 / 输入节奏属于上游服务能力，需在上游侧调整。

## Docker 快速部署

```bash
cd cdk-portal
cp .env.example .env

# .env 只保留 HOST / PORT / TZ / DATA_DIR 等容器启动级配置。
# MASTER_KEY 留空即可，程序会自动生成并保存到 data/.master.key。
# 管理员与业务/运行环境配置均在前端界面完成，无需修改代码或 .env。
docker compose up -d --build
```

首次启动后直接打开 `/admin`，通过**前端首次初始化向导**设置登录密码（无需账号）并预设基础环境；后续仅需输入密码登录即可直接进入使用，并在「环境与 2FA」页面统一配置且热生效全部环境参数：
- 上游通道与凭据：接入模式、Gemini 上游地址 / API Key、GPT 上游地址 / 卡密
- 调度、风控与会话：全局默认出口代理、允许切区白名单、卡池调度策略、轮询与超时、同邮箱最大失败熔断、管理员会话有效期
- 站点品牌与前台展示：站点名称、副标题、公告、客服链接、公网访问地址、插件下载地址、维护模式
- 运行环境与网络安全：Express 反向代理信任规则 (`trust proxy`)、向主站心跳上报开关、本地回环上游放行开关、Gemini / GPT / Telegram API 域名白名单
- Telegram 通知：独立「TG 通知」页面配置 Bot Token、Chat ID、反代地址与事件开关

所有前端环境配置持久化写入 `data/portal-db.json`，敏感密钥采用 AES-256-GCM 加密保存。

部署完成后访问：
- 个人直用工作台（未登录自动跳 `/admin`）：`http://你的域名或IP:10007/gemini`
- 管理后台：`http://你的域名或IP:10007/admin`（强烈建议登录后立即开启 2FA）

管理后台工具栏会显示实时同步状态：`实时同步中`表示 SSE 通道正常；`实时重连中`表示连接中断后正在恢复；`同步已暂停`表示页面处于后台；`网络已断开`表示浏览器离线；不支持 SSE 时自动降级为每 15 秒定时同步。事件流只广播“数据已变更”信号，不传输卡号、CVV、密钥或 Cookie 等业务数据。

### 人工验证工作台（3DS 实时画面 + noVNC 独立浏览器）

当充值流程遇到发卡行 3DS / 人机验证需要人工操作时，可打开站点内置的「人工验证工作台」（默认地址 `http://你的域名或IP:10007/novnc`）：

- 3DS 实时画面：订单处于 `AWAITING_3DS` 时自动切换为上游 3DS 验证页面的实时画面（不是空白页），订单所属用户与管理员均可直接点击画面坐标 / 页面按钮、提交短信验证码、点击验证、完成验证继续订阅或取消验证；普通成员仍只能操作自己的订单。
- 独立浏览器：工作台同时提供隔离 Chromium（noVNC）作为手动浏览器，启动后默认打开内置起始页（可输入网址或点 Google 账号 / One / Pay 等入口），另有「远程地址栏」可直接让远程浏览器打开任意 `http/https` 网址，不会停留在 `about:blank`。
- 卡片验证失败检查：订单因 `OR-CCSEH-24` / 卡片验证未通过而失败时，用户订单页与管理员订单详情页都会显示 **「打开 noVNC 浏览器检查」**。入口自动创建该订单归属校验的独立浏览器并打开 `https://pay.google.com/`，用于手动登录同一 Google 账号检查付款资料、银行卡与活动记录。
- 切换：工具栏「切换到独立浏览器 / 切换到 3DS 实时画面」在两个画面间切换；3DS 模式下不会自动创建空的 noVNC 会话。
- 隔离：每个成员、每个订单独立 Chromium profile / Cookie / 显示器 / VNC 密码；会话接口、3DS 接口与 WebSocket 升级均校验登录态与归属，成员互相不可见、不可输入。
- 端口：宿主机只开放 `10007`，noVNC 容器的 `6080` 仅在 Docker 内网暴露，全部经 `cdk-portal` 反向代理并鉴权。
- 资源回收：空闲 30 分钟、最长 4 小时自动销毁；默认全站并发 4、单成员最多 2 个（可用 `NOVNC_MAX_SESSIONS` / `NOVNC_MAX_SESSIONS_PER_OWNER` / `NOVNC_IDLE_SECONDS` 覆盖）。
- 说明：3DS 实时画面来自上游订单的 3DS 接口，操作会直接作用于该订单；独立浏览器是另一个隔离会话，其登录态不会自动同步回上游 API 任务，也不会连接失败订单当时的上游浏览器画面。

### Git 一键部署 / 更新

项目根目录的 `deploy.sh` 会拉取仓库最新源码，保留已有 `.env`、`data/` 和 Compose 覆盖配置，执行 `docker compose up -d --build`，并等待 `/health` 通过。它不会写入业务环境配置；首次部署后直接访问 `/admin` 通过前端初始化向导创建管理员并完成全部环境配置。

```bash
curl -fsSL https://raw.githubusercontent.com/yukaijun2001/gemini-recharge/main/deploy.sh -o deploy.sh
chmod +x deploy.sh
sudo ./deploy.sh --dir /opt/gemini-recharge
```

已有安装目录可以重复执行脚本更新：

```bash
sudo /opt/gemini-recharge/deploy.sh
```

参数：`--repo URL`、`--branch main`、`--dir PATH`、`--keep-backup`、`--no-backup`。默认仓库为 `https://github.com/yukaijun2001/gemini-recharge.git`。

## 本地开发与测试

```bash
cd cdk-portal
npm install
npm test
npm start
```
