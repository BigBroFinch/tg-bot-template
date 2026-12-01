import type { BotConfig, Middleware, StorageAdapter } from 'grammy'
import type { Context, SessionData } from '#root/bot/context.js'
import type { Config } from '#root/config.js'
import type { Logger } from '#root/logger.js'
import { autoChatAction } from '@grammyjs/auto-chat-action'
import { hydrate } from '@grammyjs/hydrate'
import { sequentialize } from '@grammyjs/runner'
import { Composer, session, Bot as TelegramBot } from 'grammy'
import { buildCommandMenu } from '#root/bot/command-menu.js'
import { createAdminFeature } from '#root/bot/features/admin.js'
import { createLanguageFeature } from '#root/bot/features/language.js'
import { unhandledFeature } from '#root/bot/features/unhandled.js'
import { welcomeFeature } from '#root/bot/features/welcome.js'
import { createErrorHandler } from '#root/bot/handlers/error.js'
import { createI18n } from '#root/bot/i18n.js'
import { deduplicateUpdates } from '#root/bot/middlewares/deduplicate-updates.js'
import { updateLogger } from '#root/bot/middlewares/update-logger.js'
import { getRequestLogContext } from '#root/logger.js'

interface Dependencies {
  config: Config
  logger: Logger
  locales?: { directory: string, defaultLocale?: string }
  storage?: StorageAdapter<SessionData>
}

function getSessionKey(ctx: Omit<Context, 'session'>) {
  return ctx.chat?.id.toString()
}

// grammY's command, on and other registration methods all delegate to use.
class TemplateBot extends TelegramBot<Context> {
  constructor(token: string, config: BotConfig<Context> | undefined, pipeline: Composer<Context>, private readonly extensions: Composer<Context>) {
    super(token, config)
    super.use(pipeline)
  }

  override use(...middleware: Middleware<Context>[]) {
    return this.extensions.use(...middleware)
  }
}

export function createBot({ config, logger, locales, storage }: Dependencies, botConfig?: BotConfig<Context>): TelegramBot<Context> {
  const defaultLocale = locales?.defaultLocale ?? 'en'
  const i18n = createI18n(defaultLocale, locales?.directory)
  const pipeline = new Composer<Context>()
  const extensions = new Composer<Context>()

  pipeline.use((ctx, next) => {
    const request = getRequestLogContext()
    const updateId = Number.isSafeInteger(ctx.update.update_id)
      ? ctx.update.update_id
      : undefined
    if (request)
      request.updateId = updateId
    ctx.updateLog = {
      startedAt: performance.now(),
    }
    ctx.logger = logger.child({
      requestId: request?.requestId,
      updateId,
      botMode: config.botMode,
    })
    return next()
  })

  if (config.botMode === 'webhook')
    pipeline.use(deduplicateUpdates())
  const protectedBot = pipeline.errorBoundary(createErrorHandler(config.botMode))

  // Middlewares
  protectedBot.use(updateLogger())

  if (config.botMode === 'polling')
    protectedBot.use(sequentialize(getSessionKey))
  protectedBot.use(autoChatAction())
  protectedBot.use(hydrate())
  const chatSession = session<SessionData, Context>({
    initial: () => ({}),
    getSessionKey,
    storage,
  })
  protectedBot.branch(ctx => ctx.chat !== undefined, chatSession, (ctx, next) => {
    // Updates without a chat have no storage key. Their session lasts for this update.
    ctx.session = {}
    return next()
  })
  protectedBot.use(i18n)

  const privateChats = protectedBot.chatType('private')
  const languageEnabled = i18n.locales.length > 1
  privateChats.use(welcomeFeature)
  if (config.botAdmins.length > 0) {
    const menu = buildCommandMenu(i18n, config.botAdmins, languageEnabled, defaultLocale)
    privateChats.use(createAdminFeature(config, menu))
  }
  if (languageEnabled)
    privateChats.use(createLanguageFeature(i18n.locales))
  protectedBot.use(extensions)
  protectedBot.chatType('private').use(unhandledFeature)
  protectedBot.use((ctx, next) => {
    ctx.updateLog.reachedEnd = true
    return next()
  })

  return new TemplateBot(config.botToken, botConfig, pipeline, extensions)
}

export type Bot = ReturnType<typeof createBot>
