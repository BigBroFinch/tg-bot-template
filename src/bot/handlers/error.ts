import type { ErrorHandler } from 'grammy'
import type { Context } from '#root/bot/context.js'
import type { Config } from '#root/config.js'
import { GrammyError, HttpError } from 'grammy'
import { updateLogFields } from '#root/bot/helpers/logging.js'
import { describeError, getRequestLogContext } from '#root/logger.js'

function isPermanentTelegramError(error: unknown) {
  return error instanceof GrammyError && [400, 403, 404].includes(error.error_code)
}

export function shouldRetryUpdate(mode: Config['botMode'], error: unknown) {
  return mode === 'webhook' && !isPermanentTelegramError(error)
}

export function createErrorHandler(mode: Config['botMode']): ErrorHandler<Context> {
  return ({ ctx, error }) => {
    const retry = shouldRetryUpdate(mode, error)
    const rateLimited = error instanceof GrammyError && error.error_code === 429
    const level = isPermanentTelegramError(error) || (rateLimited && retry)
      ? 'warn'
      : 'error'
    const method = error instanceof HttpError
      ? ctx.updateLog.failedApiMethods?.get(error)
      : undefined
    ctx.logger[level]({
      ...updateLogFields(ctx),
      handler: ctx.updateLog.handler ?? 'middleware',
      outcome: 'failed',
      ...describeError(error),
      ...(method && {
        telegram: { method },
      }),
      ...(mode === 'webhook' && { redeliveryRequested: retry }),
    }, 'Update failed')
    const request = getRequestLogContext()
    if (request)
      request.updateFailureLogged = true
    if (retry)
      throw error
  }
}
