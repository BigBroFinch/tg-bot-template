import type { MiddlewareHandler } from 'hono'
import type { Logger } from '#root/logger.js'
import type { Env } from '#root/server/environment.js'
import { BotError } from 'grammy'
import { describeError, getRequestLogContext, withRequestLogContext } from '#root/logger.js'

function routeName(method: string, path: string, webhookPath: string) {
  if (path === webhookPath && (path !== '/' || method === 'POST'))
    return 'webhook'
  return path === '/'
    ? 'health'
    : 'unmatched'
}

export function requestLogger(logger: Logger, webhookPath: string): MiddlewareHandler<Env> {
  return (c, next) => {
    const requestId = c.var.requestId
    return withRequestLogContext({ requestId }, async () => {
      const started = performance.now()
      await next()

      const { method, path } = c.req
      const route = routeName(method, path, webhookPath)
      const statusCode = c.res.status
      const context = getRequestLogContext()
      const botError = c.error instanceof BotError
        ? c.error
        : undefined
      const reported = botError !== undefined && context?.updateFailureLogged === true
      const updateId = context?.updateId ?? botError?.ctx.update.update_id
      const failure = botError ? botError.error : c.error
      const fields = {
        event: 'http.request',
        requestId,
        updateId: Number.isSafeInteger(updateId)
          ? updateId
          : undefined,
        durationMs: performance.now() - started,
        http: { method, route, statusCode },
        ...(!reported && c.error && describeError(failure)),
      }
      if (statusCode >= 500 && !reported)
        logger.error(fields, 'HTTP request failed')
      else if (statusCode === 401 && route === 'webhook')
        logger.warn(fields, 'Webhook authentication failed')
      else
        logger.debug(fields, 'HTTP request completed')
    })
  }
}
