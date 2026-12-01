import type { Bot } from '#root/bot/index.js'
import type { WebhookConfig } from '#root/config.js'
import type { Logger } from '#root/logger.js'
import type { Env } from '#root/server/environment.js'
import { once } from 'node:events'
import { createAdaptorServer } from '@hono/node-server'
import { webhookCallback } from 'grammy'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { methodNotAllowed } from 'hono/method-not-allowed'
import { requestId } from 'hono/request-id'
import { requestLogger } from '#root/server/middlewares/request-logger.js'

interface Dependencies {
  bot: Bot
  config: WebhookConfig
  logger: Logger
}

export function createWebhookApp({ bot, config, logger }: Dependencies) {
  const app = new Hono<Env>()
  app.use(requestId({ headerName: '' }))
  app.use(requestLogger(logger.child({ botMode: 'webhook' }), config.webhookPath))
  app.use(methodNotAllowed({ app }))

  app.onError((error, c) => {
    const status = error instanceof HTTPException
      ? error.status
      : 500
    if (error instanceof HTTPException && status < 500)
      return error.getResponse()
    return c.json({ error: 'Internal server error' }, status)
  })

  app.get('/', c => c.json({ status: true }))
  app.post(config.webhookPath, webhookCallback(bot, 'hono', {
    secretToken: config.botWebhookSecret,
    // Await the handler's result. Overlapping deliveries share the same update_id task.
    timeoutMilliseconds: Infinity,
  }))

  return app
}

export async function listenWebhook(app: Pick<ReturnType<typeof createWebhookApp>, 'fetch'>, host: string, port: number) {
  const server = createAdaptorServer({ fetch: app.fetch })
  server.listen(port, host)
  // Node emits bind failures (such as EADDRINUSE) asynchronously on the server.
  await once(server, 'listening')
  return server
}
