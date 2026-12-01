import type { Middleware } from 'grammy'
import type { Context } from '#root/bot/context.js'
import { API_CONSTANTS } from 'grammy'

export function updateLogFields(ctx: Context) {
  return {
    event: 'bot.update',
    updateType: API_CONSTANTS.ALL_UPDATE_TYPES.find(type => Object.hasOwn(ctx.update, type)) ?? 'unknown',
    handler: ctx.updateLog.handler,
    durationMs: Math.round(performance.now() - ctx.updateLog.startedAt),
  }
}

export function logHandle(handler: string): Middleware<Context> {
  return (ctx, next) => {
    ctx.updateLog.handler = handler
    return next()
  }
}
