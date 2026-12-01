import type { Context } from '#root/bot/context.js'
import { fmt } from '@grammyjs/parse-mode'
import { Composer } from 'grammy'
import { logHandle } from '#root/bot/helpers/logging.js'

export const welcomeFeature = new Composer<Context>()
welcomeFeature.command('start', logHandle('command-start'), (ctx) => {
  const { text, entities } = fmt`${ctx.t('welcome')}`
  return ctx.reply(text, { entities })
})
