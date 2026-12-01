import type { Context } from '#root/bot/context.js'
import { fmt } from '@grammyjs/parse-mode'
import { Composer } from 'grammy'
import { logHandle } from '#root/bot/helpers/logging.js'

export const unhandledFeature = new Composer<Context>()
unhandledFeature.on('message', logHandle('unhandled-message'), (ctx) => {
  const { text, entities } = fmt`${ctx.t('unhandled')}`
  return ctx.reply(text, { entities })
})

unhandledFeature.on('callback_query', logHandle('unhandled-callback-query'), (ctx) => {
  return ctx.answerCallbackQuery()
})
