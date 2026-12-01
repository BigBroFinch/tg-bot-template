import type { Middleware } from 'grammy'
import type { Context } from '#root/bot/context.js'
import { HttpError } from 'grammy'
import { updateLogFields } from '#root/bot/helpers/logging.js'

export function updateLogger(): Middleware<Context> {
  return async (ctx, next) => {
    const debug = ctx.logger.isLevelEnabled('debug')
    let hasApiEffect = false
    ctx.api.config.use(async (previous, method, payload, signal) => {
      const start = debug
        ? performance.now()
        : 0
      let success = false
      try {
        const response = await previous(method, payload, signal)
        success = response.ok
        if (success && !method.startsWith('get'))
          hasApiEffect = true
        return response
      }
      catch (error) {
        // HttpError does not expose the failing method as a structured field.
        if (error instanceof HttpError) {
          ctx.updateLog.failedApiMethods ??= new WeakMap()
          ctx.updateLog.failedApiMethods.set(error, method)
        }
        throw error
      }
      finally {
        if (debug) {
          ctx.logger.debug({
            event: 'telegram.api',
            telegram: { method },
            outcome: success ? 'success' : 'failed',
            durationMs: Math.round(performance.now() - start),
          }, 'Telegram API call finished')
        }
      }
    })

    // Failures leave through the error boundary, which records their delivery policy.
    await next()
    if (ctx.updateLog.reachedEnd && ctx.updateLog.handler === undefined && !hasApiEffect) {
      ctx.logger.debug({
        ...updateLogFields(ctx),
        outcome: 'ignored',
      }, 'Update ignored')
    }
    else {
      ctx.logger.info({
        ...updateLogFields(ctx),
        outcome: 'success',
      }, 'Update handled')
    }
  }
}
