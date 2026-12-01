import type { Context } from '#root/bot/context.js'
import { isDeepStrictEqual } from 'node:util'
import { fmt } from '@grammyjs/parse-mode'
import { createCallbackData } from 'callback-data'
import { Composer, GrammyError, InlineKeyboard } from 'grammy'
import ISO6391 from 'iso-639-1'
import { logHandle } from '#root/bot/helpers/logging.js'

const changeLanguage = createCallbackData('language', { code: String })

function isBadRequest(error: unknown, method: string, description: RegExp) {
  return error instanceof GrammyError
    && error.method === method
    && error.error_code === 400
    && description.test(error.description)
}

function languageKeyboard(locales: readonly string[], active: string) {
  const keyboard = new InlineKeyboard()
  for (const code of locales) {
    const name = ISO6391.getNativeName(code) || code
    keyboard.text(code === active
      ? `✅ ${name}`
      : name, changeLanguage.pack({ code }))
  }
  return keyboard.toFlowed(2)
}

export function createLanguageFeature(locales: readonly string[]) {
  const feature = new Composer<Context>()
  feature.command('language', logHandle('command-language'), async (ctx) => {
    const { text, entities } = fmt`${ctx.t('language-select')}`
    return ctx.reply(text, {
      entities,
      reply_markup: languageKeyboard(locales, await ctx.i18n.getLocale()),
    })
  })

  feature.callbackQuery(changeLanguage.filter(), logHandle('keyboard-language-select'), async (ctx) => {
    try {
      await ctx.answerCallbackQuery()
    }
    catch (error) {
      // On redelivery Telegram may have already expired the callback's notification.
      if (!isBadRequest(error, 'answerCallbackQuery', /^Bad Request: (?:query is too old and response timeout expired or query ID is invalid|QUERY_ID_INVALID)$/i))
        throw error
    }
    const { code } = changeLanguage.unpack(ctx.callbackQuery.data)
    if (!locales.includes(code))
      return

    const currentLocale = await ctx.i18n.getLocale()
    ctx.i18n.useLocale(code)
    const { text, entities } = fmt`${ctx.t('language-changed')}`
    const keyboard = languageKeyboard(locales, code)
    const message = ctx.callbackQuery.message
    const alreadyRendered = message?.text === text
      && isDeepStrictEqual(message.reply_markup?.inline_keyboard, keyboard.inline_keyboard)
    if (currentLocale !== code || !alreadyRendered) {
      try {
        await ctx.editMessageText(text, { entities, reply_markup: keyboard })
      }
      catch (error) {
        // The previous edit may have reached Telegram before its response was lost.
        if (!isBadRequest(error, 'editMessageText', /^Bad Request: message is not modified(?:$|:)/i))
          throw error
      }
    }
    await ctx.i18n.setLocale(code)
  })
  return feature
}
