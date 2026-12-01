import type { Middleware } from 'grammy'
import type { Context } from '#root/bot/context.js'
import { getRequestLogContext } from '#root/logger.js'

// Per-process protection for concurrent redeliveries and recently completed updates.
export function deduplicateUpdates(): Middleware<Context> {
  const running = new Map<number, { task: Promise<void>, request: ReturnType<typeof getRequestLogContext> }>()
  const completed = new Set<number>()
  const maxCompleted = 10_000

  return async (ctx, next) => {
    const id = ctx.update.update_id
    if (completed.has(id)) {
      ctx.logger.debug({ event: 'bot.update.duplicate', duplicateState: 'completed' }, 'Duplicate update')
      return
    }

    const request = getRequestLogContext()
    const existing = running.get(id)
    if (existing) {
      ctx.logger.debug({ event: 'bot.update.duplicate', duplicateState: 'inFlight' }, 'Duplicate update')
      try {
        await existing.task
      }
      catch (error) {
        if (request && existing.request?.updateFailureLogged)
          request.updateFailureLogged = true
        throw error
      }
      return
    }

    const task = next()
    running.set(id, { task, request })
    try {
      await task
      completed.add(id)
      if (completed.size > maxCompleted)
        completed.delete(completed.values().next().value!)
    }
    finally {
      running.delete(id)
    }
  }
}
