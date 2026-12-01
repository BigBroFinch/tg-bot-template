import process from 'node:process'
import { createBot } from '#root/bot/index.js'
import { ConfigError, loadConfig, loadEnvFileIfPresent } from '#root/config.js'
import { createLogger, describeError } from '#root/logger.js'
import { runBot } from '#root/runtime.js'

async function main() {
  loadEnvFileIfPresent()
  const config = loadConfig(process.env)
  const logger = createLogger(config)
  const lifecycle = logger.child({ event: 'bot.lifecycle', botMode: config.botMode })
  const shutdown = new AbortController()
  const stop = (signal: NodeJS.Signals) => {
    if (!shutdown.signal.aborted) {
      lifecycle.info({ state: 'stopping', signal }, 'Shutdown requested')
      shutdown.abort()
    }
  }

  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const bot = createBot({ config, logger })
    await runBot(bot, config, logger, shutdown.signal)
    lifecycle.info({ state: 'stopped' }, 'Bot stopped')
  }
  catch (error) {
    lifecycle.error({
      state: 'failed',
      ...describeError(error),
    }, 'Bot stopped unexpectedly')
    process.exitCode = 1
  }
  finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

main().catch((error: unknown) => {
  // The logging settings themselves may be invalid at this point.
  const logger = createLogger({ logLevel: 'error', logFormat: 'json' })
  const message = error instanceof ConfigError
    ? error.message
    : 'Startup failed'
  logger.error({
    event: 'bot.lifecycle',
    state: 'failed',
    ...describeError(error),
  }, message)
  process.exitCode = 1
})
