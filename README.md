# huya-danmu-bot

## 项目介绍

这是一个面向虎牙直播间的弹幕机器人，可自动欢迎符合条件的贵族用户进场，并在礼物达到设定价值后发送感谢弹幕。机器人支持按 UID 去重、欢迎黑名单、礼物连击合并和重复事件过滤，减少重复弹幕与刷屏。

项目通过 Docker Compose 以单容器方式运行，并提供 Cookie 登录状态监控与 Telegram 异常提醒，方便长期部署和维护。

## 使用

以下命令按 root 用户执行；普通用户请在 Docker 命令前加 `sudo`。

### 启动

```bash
cd ~
git clone https://github.com/patr1ck-shaw/huya-danmu-bot.git
cd huya-danmu-bot
cp .env.example .env
nano .env

docker compose pull
docker compose up -d
docker compose ps
```

### 配置 `.env`

至少填写：

```dotenv
HUYA_ROOM_ID=19021165
HUYA_COOKIES="yyuid=...; udb_passport=...; udb_biztoken=...; ..."
HUYA_NICKNAME=你的昵称
TELEGRAM_BOT_TOKEN=123456789:AAExampleTokenReplaceMe
TELEGRAM_CHAT_ID=123456789
```

`HUYA_COOKIES` 是浏览器导出的完整 Cookie 字符串，必须包含 `yyuid=...`，整行放在一个环境变量里。Telegram 配置用于接收 Cookie 失效告警。

### 修改欢迎黑名单

`WELCOME_BLACKLIST` 用英文或中文逗号分隔关键词，昵称包含任意一个就跳过欢迎；设为空字符串表示不启用黑名单。修改后不需要重新构建镜像，重新创建容器即可：

```bash
nano .env
docker compose up -d --force-recreate
docker compose logs -f --tail=100
```

### 查看实时日志

```bash
docker compose logs -f --tail=100
```

或直接看容器：

```bash
docker logs -f --tail=100 huya-bot
```

`docker logs` / `docker compose logs` 收集到的机器人和 Cookie 看门狗 stdout、stderr 会实时保留在 Docker 控制台，同时合并镜像到独立的 `/app/logs/docker.log`（不会覆盖原有日期应用日志）；文件按 `.1`、`.2` 轮转，每份最大 10 MiB，日志随 `huya-bot-logs` 命名卷持久化。查看镜像文件：

```bash
docker exec huya-bot sh -c 'ls -lh /app/logs/docker.log*'
docker exec huya-bot sh -c 'tail -n 100 /app/logs/docker.log'
```

## 常用指令

```bash
docker compose ps
docker compose restart
docker compose down
docker compose logs --tail=200
docker compose up -d --force-recreate
```

登录校验：

```bash
docker compose run --rm huya-bot node cookie-check.js
```

Telegram 通知测试：

```bash
docker compose run --rm huya-bot node notify.js --test
```

更新镜像：

```bash
cd ~/huya-danmu-bot
git pull
docker compose pull
docker compose up -d
```

修改 Cookie 后需要重新创建容器：

```bash
nano .env
docker compose up -d --force-recreate
```

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `HUYA_ROOM_ID` | `19021165` | 直播间房间号 |
| `HUYA_COOKIES` | 无 | 完整虎牙 Cookie，必须包含 `yyuid` |
| `HUYA_NICKNAME` | `测试账号` | 显示昵称 |
| `TELEGRAM_BOT_TOKEN` | 无 | Telegram Bot token |
| `TELEGRAM_CHAT_ID` | 无 | Telegram chat id |
| `COOKIE_CHECK_INTERVAL_MS` | `1800000` | Cookie 检查间隔，30 分钟 |
| `COOKIE_NOTIFY_COOLDOWN_MS` | `21600000` | Telegram 告警冷却，6 小时 |
| `COOKIE_CHECK_TIMEOUT_MS` | `30000` | 单次登录校验超时 |
| `WELCOME_MIN_NOBLE_LEVEL` | `4` | 欢迎的最低贵族等级，4=公爵 |
| `WELCOME_BLACKLIST` | `爵,贵族,九戒,退网,对味` | 欢迎黑名单关键词，逗号分隔；留空为不启用 |
| `WELCOME_DEDUPE_WINDOW_MS` | `10000` | 同一用户进场欢迎去重，10 秒 |
| `WELCOME_MAX_QUEUE` | `20` | 发送队列上限 |
| `GIFT_THANK_ENABLED` | `1` | 礼物感谢开关；设为 `0` 时仅欢迎进场，不感谢礼物 |
| `GIFT_THANK_MIN_TOTAL` | `52` | 礼物感谢最低总价值（元） |
| `GIFT_COMBO_WINDOW_MS` | `5000` | 同用户同礼物的静默合并窗口，默认 5 秒 |
| `GIFT_THANK_COOLDOWN_MS` | `15000` | 感谢冷却，有支付单时区分支付单；设 `0` 关闭 |
| `GIFT_DEDUPE_WINDOW_MS` | `5000` | 事件 ID 去重窗口，不短于连击合并窗口 |
| `WELCOME_MIN_SEND_INTERVAL_MS` | `3000` | 全局消息最小发送间隔 |
| `WELCOME_LOGIN_TIMEOUT_MS` | `30000` | 发送端登录超时 |
| `TZ` | `.env` 中设置 `Asia/Shanghai` | 容器时区；需写入实际 `.env`（`.env.example` 不会自动生效） |

## 仓库结构

```text
.
├─ client/                          虎牙客户端
├─ lib/                             进场与礼物判定、房间信息等逻辑
├─ util/                            协议与工具
├─ start.js                         容器入口：启动机器人和看门狗
├─ welcome-bot.js                   贵族欢迎 + 礼物感谢
├─ cookie-check.js                  单次 Cookie 登录校验
├─ cookie-watchdog.js               Cookie 定时检查 + Telegram 告警
├─ notify.js                        Telegram 发送工具
├─ Dockerfile
├─ docker-compose.yml
├─ .env.example
└─ .github/workflows/docker-publish.yml
```
