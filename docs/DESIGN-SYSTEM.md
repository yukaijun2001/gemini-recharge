# Google AI 个人订阅开通台 — LeiBox Liquid Glass 设计系统（v3.0）

本设计系统基于 [LeiBox Components](https://leibox.pantoria.cn/components) 的组件语言、悬浮圆角毛玻璃导航布局与 Liquid Glass 交互微动效重构，服务于个人直用开通工作台（`/gemini`）与管理后台（`/admin`）。

## 1. 色彩与排版令牌（Design Tokens）

令牌文件：
- CSS 运行时令牌与 Shell 样式：`public/assets/tokens.css`
- 结构化令牌定义：`public/assets/tokens.json`
- 零依赖微交互脚本：`public/assets/leibox-ui.js`

### 明暗双主题精确色板
| 语义令牌 | Light 浅色 | Dark 深色 | 用途 |
| :--- | :--- | :--- | :--- |
| `--background` | `#ffffff` | `#0a0a0a` | 主画布底色 |
| `--foreground` | `#0a0a0a` | `#fafafa` | 主文字与高对比前景色 |
| `--card` | `#ffffff` | `#141414` | 业务卡片与表单容器 |
| `--muted` | `#f5f5f5` | `#262626` | 激活导航底色、分段胶囊底轨、次级填充 |
| `--muted-foreground` | `#737373` | `#a1a1a1` | 次级描述、分组标题、表头文字 |
| `--border` | `#e5e5e5` | `rgba(255,255,255,0.10)` | 1px 细线边框 |
| `--primary` / `--primary-foreground` | `#171717` / `#fafafa` | `#fafafa` / `#171717` | 单色高对比按钮与开关激活态 |
| `--action-blue` | `#155dfc` | `#3080ff` | Liquid Glass 主操作动作按钮（`.btn-action`） |
| `--destructive` | `#e40014` | `#ff6568` | 危险操作与失败状态 |

### 排版与数字
- 无衬线栈：`"Geist", "GeistSans", "MiSans VF", "PingFang SC", system-ui`
- 等宽栈：`"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace`
- 页面主标题：`30px` / `600` / `-0.025em`（移动端 `<1024px` 自动收敛至 `24px`）
- 订单号、卡尾号、KPI 统计与时间戳默认启用 `font-variant-numeric: tabular-nums`

## 2. LeiBox 导航与页面布局体系

1. **悬浮圆角毛玻璃侧边栏（`.lb-sidebar`）**：桌面端 `fixed top/bottom/left: 16px`、宽 `240px`、圆角 `16px`、`backdrop-filter: blur(24px) saturate(1.5)`，内部采用分组导航（`12px` 弱化分组标签 + `34px` 圆角菜单项）与底部账号状态区。
2. **悬浮右上角快捷工具胶囊（`.lb-floating-bar`）**：桌面端 `fixed top: 16px right: 16px` 胶囊毛玻璃条，承载扩展连接状态、版本标识、前后台直达入口、明暗主题切换与退出图标按钮。
3. **移动端吸顶顶栏 + 滑出玻璃抽屉（`<1024px`）**：自动隐藏桌面悬浮胶囊并显示 `.lb-mobile-header`；点击汉堡菜单滑出 `.lb-sidebar.drawer-open` + 模糊遮罩 `.lb-drawer-backdrop`。
4. **主内容画布（`.lb-main > .lb-container`）**：桌面端左侧预留 `288px` 给悬浮侧栏，顶部预留 `72px`，内容居中（前台最大宽度 `1024px`，后台宽表格区 `1120px`）。

## 3. 选用的 LeiBox 组件清单

| 组件 | 对应选择器 / 实现 | 使用场景 |
| :--- | :--- | :--- |
| **Floating Glass Sidebar & Utility Pill** | `.lb-sidebar`, `.lb-floating-bar`, `.lb-mobile-header` | 前台 `/gemini` 与后台 `/admin` 统一全站导航 |
| **Liquid Glass Segmented Tabs** | `.lb-glass-tabs` + `.lb-glass-thumb`（由 `leibox-ui.js` 弹簧追踪定位） | 前台套餐分组切换（Gemini 新购 / 升级 / ChatGPT）与账号授权方式切换 |
| **Liquid Glass Action Button** | `.btn-action` + 指针高光追踪（`--mx`/`--my`） | 登录、进入下一步、提交开通订阅、后台直达工作台等关键主动作 |
| **Preview Showcase Grid Cards** | `.plans-strip`（3 列）+ `.plan-mini-stage` 网格预览台 + Shimmer 选中流光边 | 套餐选择展示卡片与后台 KPI 预览卡片（`.stat-box`） |
| **Liquid Glass Switch** | `.check-line input[type="checkbox"]` 定制胶囊弹性开关 | 后台环境配置、TG 通知事件开关与安全开关 |
| **Dot Work Status & Pills** | `.lb-dot-status`, `.lb-dot-pulse`, `.pill-*` | 个人在线状态呼吸点、订单状态与风控状态标签 |
| **Glass Accordion** | `<details class="precheck-card">` | 开通前必读说明折叠面板 |
| **Glass Modal & Glass Toast** | `.modal-dialog`, `.cloud-modal`, `.toast` | 后台增删改表单、3DS 远程验证、云端登录画布与即时通知 |
