# 每日总结效果预览

开启后，Telegram 会在每个本地日期 00:05 推送上一自然日的统计，例如：

```text
📊 虎牙直播间每日弹幕总结
房间: 158243
日期: 2027-01-01
欢迎弹幕: 12 条
感谢弹幕: 7 条
合计提交: 19 条
统计口径：程序提交到发送连接，不代表虎牙公屏确认展示。
```

通过环境变量开启或关闭（默认关闭）：

```dotenv
DAILY_SUMMARY_ENABLED=1  # 开启
DAILY_SUMMARY_ENABLED=0  # 关闭；未设置也按关闭处理
TZ=Asia/Shanghai        # 日切与 00:05 推送使用的时区
```

将 `DAILY_SUMMARY_ENABLED=1` 写入项目 `.env` 后重启机器人即可启用。报告按直播间分别统计；感谢数包含普通礼物感谢和守护感谢。统计的是 `sendMsg` 成功提交的次数，不是虎牙确认展示次数。

## 部署后立即测试

不必等到 00:05。确保 `.env` 里配置了 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID` 和 `DAILY_SUMMARY_ENABLED=1`，执行一次性命令：

```sh
node summary-now.js
```

它会读取当前房间的持久化统计快照，向 Telegram 立即发送测试报告；**不会清零统计，也不会影响零点自动报告**。如当前 `HUYA_ROOM_ID` 未设置，则默认房间为 `19021165`；也可以显式指定：

```sh
node summary-now.js --room 158243
```

Docker 中若镜像已包含此命令，可在运行中的容器执行：

```sh
docker exec huya-bot node summary-now.js
# 或指定房间
docker exec huya-bot node summary-now.js --room 158243
```

容器需启用日报并有 Telegram 环境变量。命令返回成功表示 Telegram API 接受了消息；若当前镜像还没有此脚本，先拉取包含新命令的镜像并重建/重启服务。
