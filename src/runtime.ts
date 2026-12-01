import type { Bot } from '#root/bot/index.js'
import type { Config, PollingConfig, WebhookConfig } from '#root/config.js'
import type { Logger } from '#root/logger.js'
import { aborted } from 'node:util'
import { run } from '@grammyjs/runner'
import { describeError } from '#root/logger.js'
import { createWebhookApp, listenWebhook } from '#root/server/index.js'

// grammY types the standard abort API against its EventTarget polyfill on Node.
type BotSignal = AbortSignal & NonNullable<Parameters<Bot['init']>[0]>

// grammY may wrap cancellation as an HttpError or interrupt a retry delay.
async function completeApiStep(signal: AbortSignal, call: () => Promise<unknown>) {
  if (signal.aborted)
    return false
  try {
    await call()
  }
  catch (error) {
    if (!signal.aborted)
      throw error
  }
  return !signal.aborted
}

export async function runBot(bot: Bot, config: Config, logger: Logger, shutdown: AbortSignal) {
  const signal = shutdown as BotSignal
  if (!await completeApiStep(signal, () => bot.init(signal)))
    return
  if (config.botMode === 'polling')
    await runPolling(bot, config, logger, signal)
  else
    await runWebhook(bot, config, logger, signal)
}

function track<T>(inFlight: Set<Promise<unknown>>, task: Promise<T>) {
  inFlight.add(task)
  return task.finally(() => inFlight.delete(task))
}

async function stopAndDrain(stop: () => Promise<unknown>, inFlight: Set<Promise<unknown>>) {
  try {
    await stop()
  }
  finally {
    await Promise.allSettled(inFlight)
  }
}

function observedPollingApi(api: Bot['api'], logger: Logger, shutdown: AbortSignal): Pick<Bot['api'], 'getUpdates'> {
  const log = logger.child({ event: 'polling.fetch', botMode: 'polling' })
  let failing = false
  return {
    async getUpdates(options, signal) {
      try {
        const updates = await api.getUpdates(options, signal)
        if (failing && !shutdown.aborted && !signal?.aborted) {
          failing = false
          log.info({ state: 'recovered' }, 'Polling fetch recovered')
        }
        return updates
      }
      catch (error) {
        // The runner surfaces these immediately through its task and the lifecycle error log.
        const terminal = typeof error === 'object' && error !== null && 'error_code' in error
          && (error.error_code === 401 || error.error_code === 409)
        if (!failing && !terminal && !shutdown.aborted && !signal?.aborted) {
          failing = true
          log.warn({
            state: 'failed',
            ...describeError(error),
          }, 'Polling fetch failed')
        }
        throw error
      }
    },
  }
}

async function runPolling(bot: Bot, config: PollingConfig, logger: Logger, signal: BotSignal) {
  if (!await completeApiStep(signal, () => bot.api.deleteWebhook({}, signal)))
    return
  // The runner can finish fetching before its concurrent handlers have settled.
  const inFlight = new Set<Promise<unknown>>()
  const runner = run({
    api: observedPollingApi(bot.api, logger, signal),
    errorHandler: bot.errorHandler.bind(bot),
    handleUpdate(update) {
      return track(inFlight, bot.handleUpdate(update))
    },
  }, {
    runner: {
      // The runner's default console diagnostics can include raw Telegram errors.
      silent: true,
      fetch: { allowed_updates: config.botAllowedUpdates },
    },
  })
  try {
    logger.info({ event: 'bot.lifecycle', botMode: config.botMode, state: 'ready' }, 'Polling started')
    await Promise.race([
      runner.task(),
      aborted(signal, runner),
    ])
  }
  finally {
    await stopAndDrain(() => runner.stop(), inFlight)
  }
}

async function runWebhook(bot: Bot, config: WebhookConfig, logger: Logger, signal: BotSignal) {
  const app = createWebhookApp({ bot, config, logger })
  // A disconnected socket can close while the corresponding update is still running.
  const inFlight = new Set<Promise<unknown>>()
  const server = await listenWebhook({
    fetch: (...args) => track(inFlight, Promise.resolve(app.fetch(...args))),
  }, config.serverHost, config.serverPort)
  try {
    logger.info({
      event: 'http.listen',
      botMode: config.botMode,
      address: server.address(),
    }, 'HTTP server listening')
    const registered = await completeApiStep(signal, () => bot.api.setWebhook(config.botWebhook, {
      allowed_updates: config.botAllowedUpdates,
      secret_token: config.botWebhookSecret,
    }, signal))
    if (!registered)
      return
    logger.info({ event: 'bot.lifecycle', botMode: config.botMode, state: 'ready' }, 'Webhook registered')
    await aborted(signal, server)
  }
  finally {
    await stopAndDrain(() => server[Symbol.asyncDispose](), inFlight)
  }
}
