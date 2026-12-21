Google AI 个人订阅开通台（个人直用模式 · CDK 已禁用） — Docker 一键部署指南
====================================================
业务与运行环境：首次启动后直接访问 /admin 通过前端界面配置
使用模式：个人登录直用（CDK 功能已禁用，未登录访问 / 或 /gemini 自动跳转 /admin）
默认监听端口：10007
登录方式：仅需密码登录（无需账号），首次打开 /admin 通过前端初始化向导自行设置登录密码
打包时间：2026-12-21T04:07:57.326Z

部署步骤：
1. 将本压缩包上传至服务器并解压。
2. 进入解压目录，直接执行：
     docker compose up -d --build
3. 如需查看运行日志，可执行：
     docker compose logs -f cdk-portal
4. 访问地址：
   - 个人直用工作台（登录后直接选套餐开通）：http://你的域名或IP:10007/gemini
   - 登录与管理后台（首次访问自动进入初始化向导）：http://你的域名或IP:10007/admin
5. 在后台「环境与 2FA」页面配置上游主站地址、API Key、风控与网络策略，并开启 2FA 双因素认证即可开始个人使用。

从 Git 仓库一键部署 / 更新
---------------------------
项目根目录提供 `deploy.sh`：会校验分支、拉取最新源码、保留 `.env` 与 `data/`、构建并启动 Docker，并轮询 `/health`。它不会在代码层写入业务环境配置。首次启动后直接打开 `/admin` 通过前端初始化向导创建管理员，并在前端配置上游 API、GPT、Telegram、站点、风控阈值与网络安全策略。

```bash
curl -fsSL https://raw.githubusercontent.com/yukaijun2001/gemini-recharge/main/deploy.sh -o deploy.sh
chmod +x deploy.sh
sudo ./deploy.sh --dir /opt/gemini-recharge
```

已有 checkout 可直接执行 `/opt/gemini-recharge/deploy.sh`。可选参数：`--repo URL`、`--branch main`、`--dir PATH`、`--keep-backup`、`--no-backup`。
