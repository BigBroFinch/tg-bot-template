# tg-bot-template

基于 [grammY](https://grammy.dev/) 的 TypeScript Telegram Bot 模板。默认用长轮询在本地接收消息，也可以用 Hono 部署 Webhook。入口在 [src/main.ts](src/main.ts)，内置中间件和命令在 [src/bot/index.ts](src/bot/index.ts) 注册。

## 本地启动

使用 Node.js 22.22.2 或更高的 22.x 版本，或 Node.js 24.15.0 及以上版本。使用 `package.json` 固定的 pnpm 12.25.1，可参考 [pnpm 安装说明](https://pnpm.io/installation)。

```sh
pnpm install --frozen-lockfile
cp .env.example .env
```

在刚创建的 `.env` 中填入 [BotFather](https://t.me/BotFather) 签发的 `BOT_TOKEN`，保留 `BOT_MODE=polling`。运行 `pnpm dev` 后，在 Telegram 私聊中向 Bot 发送 `/start`。开发进程直接运行 `src/main.ts`，修改代码会自动重启。

## 添加第一个命令

以 `/ping` 为例，现有的 [welcome.ts](src/bot/features/welcome.ts) 展示了 `/start` 的完整处理流程。

1. 在 `src/bot/features/ping.ts` 创建处理器。用 `logHandle` 给处理器一个固定名称，完成日志会在 `handler` 字段显示它。

   ```ts
   import type { Context } from '#root/bot/context.js'
   import { Composer } from 'grammy'
   import { logHandle } from '#root/bot/helpers/logging.js'

   export const pingFeature = new Composer<Context>()
   pingFeature.command('ping', logHandle('command-ping'), ctx => ctx.reply(ctx.t('ping-reply')))
   ```

2. 在 [locales/en.ftl](locales/en.ftl) 添加回复和菜单描述。如果有其他语言，在对应的 `.ftl` 中添加同名条目。

   ```fluent
   ping-reply = Pong!
   ping =
       .description = Check whether the bot is responding
   ```

3. 在 [src/main.ts](src/main.ts) 引入 `pingFeature`，在 `createBot()` 返回后、`runBot()` 启动前调用 `bot.chatType('private').use(pingFeature)`。在私聊中发送 `/ping` 就能收到回复。要让该命令也响应群聊，使用 `bot.use(pingFeature)`。自定义处理器可以使用 `ctx.t()` 和 `ctx.session`，与内置命令共用完成日志和错误处理。
4. 如需在 Telegram 的斜杠菜单显示此命令，在 [buildCommandMenu](src/bot/command-menu.ts) 中按 `start` 的方式添加 `ping`。将自己的 Telegram 用户 ID 加入 `BOT_ADMINS`，重启后在私聊中发送 `/setcommands` 发布菜单。

更新已有 Bot 时，重新执行 `/setcommands` 可同步当前语言和管理员的菜单。若移除了某个语言或管理员，使用 Telegram 的 `deleteMyCommands` 清理此前发布到该语言和范围的菜单。命令授权以服务端当前配置为准。

## 检查和构建

| 命令 | 用途 |
| --- | --- |
| `pnpm lint` | 检查代码风格 |
| `pnpm format` | 自动修复可修正的 lint 问题 |
| `pnpm typecheck` | 检查源码和测试的类型 |
| `pnpm test` | 使用 Node 的测试运行器执行 `tests/*.test.ts` |
| `pnpm build` | 重新生成 `build/src/main.js`，复制语言文件到 `build/locales/` |
| `pnpm start` | 运行已构建的 JavaScript |

类型检查和构建使用 TypeScript 7。ESLint 的 TypeScript 解析器使用微软提供的 TypeScript 6 兼容包。`pnpm build` 会等同一目录里的前一次构建结束，再编译并复制语言文件的实际内容。成功后才替换 `build/`，编译或复制失败时仍可启动上一版。首次构建的目录权限遵循 `umask`，后续构建继承已有 `build/` 的权限。

## 生产部署

在构建环境安装完整依赖并生成产物。

```sh
pnpm install --frozen-lockfile
pnpm build
```

将 `build/`、`package.json`、`pnpm-lock.yaml` 和 `pnpm-workspace.yaml` 一起部署到应用目录。注入环境变量或准备生产用的 `.env`，然后在该目录安装生产依赖并启动。

```sh
pnpm install --prod --frozen-lockfile
pnpm start
```

长轮询模式只需让一个实例接收同一 Bot 的更新。使用 Webhook 时，设置 `BOT_MODE=webhook`、`BOT_WEBHOOK` 和 `BOT_WEBHOOK_SECRET`。例如，公网地址为 `https://bot.example.com/telegram/updates` 时，应用注册 `POST /telegram/updates`。将反向代理的该路径转发到 `SERVER_HOST` 和 `SERVER_PORT` 对应的监听地址，保留请求路径和 Telegram 的密钥头。如果代理执行路径重写，转发到应用的路径仍须与注册地址的 pathname 一致。

### Webhook 重试与去重

更新处理成功时返回 `200`。Telegram API 返回 `400`、`403` 或 `404` 时，应用记录错误并结束该次投递。网络故障、限流和其他未处理异常返回 `500`，让 Telegram 重投。

同一进程会合并并发到达的相同 `update_id`，并记住最近完成的 10,000 次更新。多实例部署、进程重启或一个处理器中途失败时，已经完成的外部操作可能再次执行。订单或任务类命令应在业务存储中用更新 ID 和操作名称记录幂等键。

收到 `SIGTERM` 或 `SIGINT` 后，Webhook 服务停止接收新连接，等已经开始的请求处理完成后才记录 `state=stopped`。即使投递方提前断开连接，这次处理也会等到结束。

有聊天 ID 的更新按聊天保存会话，语言偏好默认保存在进程内存中。没有聊天 ID 的更新（如内联查询）使用仅在本次更新有效的会话。需要让聊天会话在重启后保留或跨实例共享时，可以向 `createBot` 传入 grammY 的 `StorageAdapter`。自定义翻译可传入 `locales: { directory, defaultLocale }`，目录支持绝对路径和相对于工作目录的路径。启动时会检查默认语言是否已加载。

## 日志与排查

默认输出逐行 JSON，级别为 `info`。本地示例使用 `LOG_LEVEL=debug` 和 `LOG_FORMAT=pretty`，便于在终端跟踪一次更新。生产排查时可临时切换到 `debug`，同时保留 `json` 以便按字段检索。调整配置后重启进程。

| 要排查的问题 | 日志字段 |
| --- | --- |
| Bot 是否已启动？ | 查找 `bot.lifecycle` 的 `state` 和运行模式 `botMode`。Webhook 监听事件是 `http.listen`，注册成功后才会出现 `state=ready`。 |
| 长轮询是否还能收到更新？ | 查看 `polling.fetch`。遇到可重试的拉取错误时记录 `warn` 和 `state=failed`，连续重试期间只告警一次。下次拉取成功时记录 `info` 和 `state=recovered`。 |
| 哪个处理器接了这条更新，花了多久？ | 在 `bot.update` 事件查看 `handler`、`updateType`、`outcome` 和 `durationMs`。成功处理的更新在 `info` 记录一次。 |
| Telegram API 为什么失败，会不会重投？ | 查看失败事件的 `telegram.method`、`telegram.errorCode`。遇到限流时，`telegram.retryAfterSec` 是 Telegram 返回的等待秒数。Webhook 的 `redeliveryRequested` 表示本次响应是否请求重投。 |
| 哪些菜单发布失败，原因是什么？ | 查看 `bot.commands.publish` 的 `failed` 总数和 `failedTargets`。每条告警最多列出 20 个目标，目标中的 `telegram.errorCode`、`telegram.retryAfterSec` 和 `error.code` 分别用于排查 Telegram 错误、限流和网络错误。 |
| 两次请求是不是同一次更新？ | 按 `updateId` 查一次更新的多次投递，再用 `requestId` 区分每次 HTTP 请求。调到 `debug` 可看到 `telegram.api` 调用和 `bot.update.duplicate` 的 `inFlight`、`completed` 状态。 |
| 请求是否到达、路由如何响应？ | 在 `http.request` 中看 `http.method`、`http.route` 和 `http.statusCode`。成功请求的 HTTP 明细在 `debug`，Webhook 鉴权失败在 `warn`。 |

程序异常先看 `error.type`、可用的系统错误码 `error.code` 和项目内位置 `error.location`。升级旧的 `.env` 时，删除应用原有的 `DEBUG` 项。终端排查使用 `LOG_LEVEL=debug` 和 `LOG_FORMAT=pretty`，生产默认使用 `LOG_LEVEL=info` 和 `LOG_FORMAT=json`。

## 环境变量

| 变量 | 含义 |
| --- | --- |
| `BOT_TOKEN` | 必填，BotFather 签发的 Bot token。 |
| `BOT_MODE` | 必填，`polling` 或 `webhook`。 |
| `BOT_ADMINS` | 管理员用户 ID 的 JSON 数组，例如 `[123456789]`。默认 `[]`。 |
| `BOT_ALLOWED_UPDATES` | 允许接收的更新类型 JSON 数组，例如 `["message","callback_query"]`。默认 `[]`，采用 Telegram 的默认更新类型。 |
| `LOG_LEVEL` | Pino 日志级别，默认 `info`。 |
| `LOG_FORMAT` | `json` 或 `pretty`，默认 `json`。格式与日志级别可独立选择。 |
| `BOT_WEBHOOK` | Webhook 模式必填。Telegram 可访问的 HTTPS URL，使用固定路径。 |
| `BOT_WEBHOOK_SECRET` | Webhook 模式必填。12 至 256 个字母、数字、下划线或连字符。 |
| `SERVER_HOST` | Webhook 的本地监听地址，默认 `0.0.0.0`。 |
| `SERVER_PORT` | Webhook 的本地监听端口，范围 1–65535，默认 `80`。 |
