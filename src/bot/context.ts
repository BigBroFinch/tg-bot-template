import type { AutoChatActionFlavor } from '@grammyjs/auto-chat-action'
import type { HydrateFlavor } from '@grammyjs/hydrate'
import type { I18nFlavor } from '@grammyjs/i18n'
import type { Context as DefaultContext, HttpError, SessionFlavor } from 'grammy'
import type { Logger } from '#root/logger.js'

export interface SessionData {
  __language_code?: string
}

interface ExtendedContextFlavor {
  logger: Logger
  updateLog: {
    startedAt: number
    handler?: string
    reachedEnd?: boolean
    failedApiMethods?: WeakMap<HttpError, string>
  }
}

export type Context = HydrateFlavor<
  DefaultContext
  & ExtendedContextFlavor
  & SessionFlavor<SessionData>
  & I18nFlavor
  & AutoChatActionFlavor
>
