# Gemini CDK Portal — Enterprise Design System & Brand Identity (v2.0)

本设计系统采用 **极简金融科技（Minimalist Institutional Fintech）** 视觉语言，构建了面向多团队可扩展部署的三层设计令牌（Design Token）体系、企业识别系统（CIP）矢量标识、定制线性图标规范与 AI 实景视觉资产。

## 1. 三层企业级设计令牌架构（Design Tokens）

令牌文件：
- CSS 运行时令牌：`public/assets/tokens.css`（前台 `index.html` 与后台 `admin.html` 共享单一数据源）
- W3C DTCG 格式 JSON：`public/assets/tokens.json`（可直接同步至 Figma Tokens Studio / Style Dictionary 或多品牌子站）

| 层级 | 作用 | 示例令牌 |
| :--- | :--- | :--- |
| **Tier 1 · Primitive** | 原始色阶、字号、4px 栅格间距、圆角、动效曲线与层级 | `--p-slate-900`, `--p-cobalt-600`, `--p-emerald-600`, `--space-4`, `--radius-md` |
| **Tier 2 · Semantic** | 语义表面、文本对比度、细线边框、状态色与明暗主题映射 | `--surface-canvas`, `--surface-primary`, `--ink-primary`, `--brand-primary`, `--status-ok` |
| **Tier 3 · Component** | 组件级交互焦点、阴影与排版约束 | `--focus-ring`, `--shadow-card`, `--shadow-elevated`, `.tabular-nums` |

### 色彩规范（WCAG AA+）
- **浅色画布**：Alabaster `#F6F7F9` + 纯白表面 `#FFFFFF` + 深岩主墨 `#0E141E`
- **深色画布**：Terminal Graphite `#090C10` + 面板 `#0E141E` + 冰白主墨 `#F3F6FA`
- **品牌主强调色**：Institutional Cobalt `#0052FF`（深色态 `#1A66FF`）
- **结算/验证成功色**：Settlement Emerald `#059669`（深色态 `#34D399`）
- **等宽数字规范**：所有 CDK 码、订单号、KPI 统计、卡号尾号、耗时与时间戳均强制启用 `font-variant-numeric: tabular-nums`

## 2. 企业识别系统（CIP）与品牌标识资产

- `public/assets/brand-logo.svg` — 40×40 几何金库菱形主标（Obsidian 底座 + Cobalt 棱面 + Emerald 结算信标）
- `public/assets/brand-lockup.svg` — 280×56 横版品牌组合徽标（适用于演示文稿、横幅与对外物料）
- `public/assets/favicon.svg` — 32×32 浏览器矢量站点图标
- **定制线性图标规范**：全站移除原生 Emoji，统一采用 `24×24` viewBox、`1.75px` 描边、`currentColor` 继承色值的金融科技几何 SVG 图标

## 3. AI 生成真实视觉资产

- `public/assets/images/hero-fintech-banner.jpg` — 前台主视觉横幅（16:9 磨砂玻璃棱柱与精算网格光影，左侧预留高对比排版留白区）
- `public/assets/images/auth-vault-visual.jpg` — 管理后台分栏登录页金库视觉（1:1 哑光黑曜石加密金库与钴蓝/翠绿微光折射）

## 4. 品牌白标 / 多团队覆写方式

如需为不同渠道部署独立品牌主题，只需在 `tokens.css` 之后加载自定义覆写文件并替换语义令牌即可，无需修改业务样式或 HTML 结构：

```css
:root {
  --brand-primary: #0f766e;
  --brand-primary-hover: #0d625c;
  --brand-primary-soft: rgba(15, 118, 110, 0.08);
  --brand-primary-border: rgba(15, 118, 110, 0.24);
  --brand-ink: #0f766e;
}
```
