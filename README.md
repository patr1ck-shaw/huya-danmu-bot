# huya-danmu-bot

基于 [ligb888/huya-danmu](https://github.com/ligb888/huya-danmu) 的虎牙直播间机器人：

- 贵族进场欢迎：默认 `nl >= 4`（公爵及以上）；昵称含 `爵`、`贵族`、`九戒`、`退` 时跳过。
- 礼物感谢：单次礼物总价值 `>= 66` 元时感谢；同一用户、同一礼物 60 秒冷却。
- Cookie 看门狗：每 30 分钟做一次发送端登录校验，失败时通过 Telegram Bot 告警。
- **一个镜像、一个容器**；机器人主程序和 Cookie 看门狗在同一个容器内运行。
- 所有敏感配置都通过环境变量读取：`HUYA_COOKIES`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`，不需要在服务器放 Cookie 文件。

## 镜像和容器结构

只有一个 `Dockerfile` 和一个容器：

```text
docker image: huya-danmu-bot
└─ container: huya-bot
   └─ node start.js
      ├─ welcome-bot.js      贵族欢迎 + 礼物感谢
      └─ cookie-watchdog.js  Cookie 定时检查 + Telegram 告警
```

`start.js` 是容器入口。机器人或看门狗子进程退出时，由 `start.js` 延迟重启；整个容器退出时由 Docker 的 `restart: unless-stopped` 重启。

## 1. 需要准备的环境变量

### 虎牙 Cookie

在 `.env` 里写完整 Cookie 字符串，必须包含 `yyuid=...`：

```dotenv
HUYA_COOKIES="yyuid=123456789; udb_passport=...; udb_biztoken=...; ..."
HUYA_NICKNAME=你的昵称
```

Cookie 来自浏览器导出的完整字符串，值和值之间用 `; ` 分隔。整行放在一个环境变量里即可。

### Telegram

```dotenv
TELEGRAM_BOT_TOKEN=123456789:AAExampleTokenReplaceMe
TELEGRAM_CHAT_ID=123456789
```

获取方式：

1. 在 Telegram 找 `@BotFather`，发送 `/newbot` 得到 bot token。
2. 把 bot 拉进群，或直接私聊 bot 后先发一条消息。
3. 访问 `https://api.telegram.org/bot<BOT_TOKEN>/getUpdates`，在返回 JSON 中找到 `chat.id`；群聊通常是负数。

`.env` 已被 `.gitignore` 和 `.dockerignore` 排除，不会进入 Git 仓库或镜像。

## 2. GitHub 仓库和 Actions

仓库已创建并推送到：

```text
https://github.com/patr1ck-shaw/huya-danmu-bot
```

推送 `main` 后，Actions 会自动运行 `Build and push Docker image`，镜像地址为：

```text
ghcr.io/patr1ck-shaw/huya-danmu-bot:latest
```

1. 打开仓库的 **Actions** 查看构建状态。
2. GitHub Actions 使用仓库的 `GITHUB_TOKEN` 登录 GHCR；工作流已有 `packages: write` 权限。
3. 如果 GHCR 包是私有的，Debian 拉镜像前先登录：

```bash
echo "<你的PAT>" | docker login ghcr.io -u patr1ck-shaw --password-stdin
```

也可以在 GitHub 的 Package 设置里把镜像设为 Public。

工作流支持 `linux/amd64` 和 `linux/arm64`；推送 `main`、`v*` 标签或手动运行都会构建，`main` 分支会生成 `latest` 标签。

## 3. Debian 安装 Docker

如果 Debian 上还没有 Docker / Compose，可执行：

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
newgrp docker
```

## 4. Debian 部署

```bash
sudo mkdir -p /opt/huya-danmu-bot
sudo chown "$USER":"$USER" /opt/huya-danmu-bot
git clone https://github.com/patr1ck-shaw/huya-danmu-bot.git /opt/huya-danmu-bot
cd /opt/huya-danmu-bot
cp .env.example .env
nano .env
```

在 `.env` 中至少修改：

```dotenv
HUYA_ROOM_ID=19021165
HUYA_COOKIES="yyuid=...; udb_passport=...; ..."
HUYA_NICKNAME=你的昵称
GHCR_IMAGE=ghcr.io/patr1ck-shaw/huya-danmu-bot:latest
TELEGRAM_BOT_TOKEN=你的bot token
TELEGRAM_CHAT_ID=你的chat id
```

`GHCR_IMAGE` 请使用小写路径，并与 Actions 实际推送的地址一致。

启动：

```bash
docker compose pull
docker compose up -d
docker compose ps
docker compose logs -f --tail=100
```

如果 GHCR 镜像暂时不可用，也可以在当前目录本地构建：

```bash
docker compose up -d --build
```

`docker compose ps` 应该只看到一个 `huya-bot` 服务/容器；看门狗已经包含在里面。

## 5. 验证和更新 Cookie

```bash
# 登录校验：输出登录成功即可
docker compose run --rm huya-bot node cookie-check.js

# Telegram 测试：应在 TG 收到测试消息
docker compose run --rm huya-bot node notify.js --test

# 查看机器人 + 看门狗日志
docker compose logs -f --tail=100
```

Cookie 失效时，看门狗会发类似消息：

```text
⚠️ 虎牙 Bot Cookie 登录校验失败
房间: 19021165
时间: 2026-12-29 15:30:00
原因: 发送端登录校验失败（Cookie 可能已过期）
请更新 .env 中的 HUYA_COOKIES 后重新创建容器。
```

直接修改 `.env` 里的 `HUYA_COOKIES` 即可。

```bash
nano .env
# 修改 HUYA_COOKIES
docker compose up -d --force-recreate
docker compose logs -f --tail=100
```

看门狗默认每 30 分钟检查一次，默认 6 小时内不重复发送告警。更新环境变量后必须重新创建容器，单纯 `docker compose restart` 不会重新读取 `.env` 中的新值。

## 6. 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `HUYA_ROOM_ID` | `19021165` | 机器人所在房间 |
| `HUYA_COOKIES` | 无 | 完整虎牙 Cookie 字符串，必须含 `yyuid` |
| `HUYA_NICKNAME` | `测试账号` | 显示昵称 |
| `GHCR_IMAGE` | `huya-danmu-bot:local` | Compose 使用的镜像地址 |
| `TELEGRAM_BOT_TOKEN` | 无 | Telegram Bot token |
| `TELEGRAM_CHAT_ID` | 无 | Telegram chat id |
| `COOKIE_CHECK_INTERVAL_MS` | `1800000` | Cookie 检测间隔（30 分钟） |
| `COOKIE_NOTIFY_COOLDOWN_MS` | `21600000` | Telegram 通知冷却（6 小时） |
| `COOKIE_CHECK_TIMEOUT_MS` | `30000` | 单次登录校验超时 |
| `WELCOME_MIN_NOBLE_LEVEL` | `4` | 欢迎的最低贵族等级（4=公爵） |
| `GIFT_THANK_MIN_TOTAL` | `66` | 礼物感谢最低总价值（元） |
| `GIFT_THANK_COOLDOWN_MS` | `60000` | 同用户同礼物感谢冷却（60 秒） |
| `WELCOME_MIN_SEND_INTERVAL_MS` | `3000` | 消息全局最小发送间隔 |
| `WELCOME_RUN_SECONDS` | `0` | `0` 长期运行；仅本地测试可设置秒数 |
| `WELCOME_SKIP_SELF` | `0` | 是否跳过自己账号进场 |
| `TZ` | `Asia/Shanghai` | 时区 |

## 7. 项目文件

```text
.
├─ client/                        虎牙客户端
├─ util/                          协议库
├─ start.js                       单容器入口：启动机器人和看门狗
├─ welcome-bot.js                 机器人主程序
├─ cookie-check.js                单次 Cookie 登录校验
├─ cookie-watchdog.js             Cookie 定时检测 + Telegram 告警
├─ notify.js                      Telegram Bot 发送工具
├─ welcome-bot.selftest.js        无网络自测
├─ Dockerfile
├─ docker-compose.yml
├─ .env.example
└─ .github/workflows/docker-publish.yml
```

## 8. 限制

- 当前机器人没有自动重连；子进程退出后由 `start.js` 重启，容器退出后由 Docker 重启。
- Cookie 不能自动刷新，失效后需要更新 `.env` 中的 `HUYA_COOKIES` 并重新创建容器。
- 活动礼物/特殊礼物如果不在虎牙礼物目录中，可能无法识别或不会触发感谢。
- 项目仅供学习参考，请遵守直播间和平台规则。

## 9. 本地自测

```bash
npm ci
npm test
```

自测会 mock 虎牙客户端，不联网，也不会发送真实消息。
