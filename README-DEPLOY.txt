Google AI 订阅开通平台 · CDK 自助兑换中心 — Docker 一键部署指南
====================================================
自动预置上游主站：https://gemini.vpss.eu.cc
默认监听端口：3800
初始管理员账号：admin
初始管理员密码：首次启动自动生成（请查看 docker compose logs）
打包时间：2026-12-21T04:07:57.326Z

部署步骤：
1. 将本压缩包上传至服务器并解压。
2. 进入解压目录，直接执行：
     docker compose up -d --build
3. 查看启动日志（若未预置密码，此处会打印初始管理员密码）：
     docker compose logs -f cdk-portal
4. 访问地址：
   - 前台 CDK 自助兑换页：http://你的域名或IP:3800/gemini
   - 后台管理中心：http://你的域名或IP:3800/admin
5. 登录后台 →「系统与 2FA」：填入主站分配的 API Key（gp_live_...）并开启 2FA 双因素认证即可正式运营。
