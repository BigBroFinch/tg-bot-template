import type { I18n } from '@grammyjs/i18n'
import type { LanguageCode } from '@grammyjs/types'
import type { Context } from '#root/bot/context.js'
import { CommandGroup } from '@grammyjs/commands'
import ISO6391 from 'iso-639-1'

export function buildCommandMenu(translations: I18n<Context>, adminIds: readonly number[], languageEnabled: boolean, defaultLocale: string) {
  const menu = new CommandGroup<Context>()
  const adminChats = new Set(adminIds)

  function add(name: string) {
    const key = `${name}.description`
    const command = menu.command(name, translations.t(defaultLocale, key))
    for (const locale of translations.locales) {
      // Telegram command menus accept two-letter ISO 639-1 language codes.
      if (ISO6391.validate(locale))
        command.localize(locale as LanguageCode, name, translations.t(locale, key))
    }
    // Administrator-specific menus take precedence over the shared private menu.
    for (const chatId of adminChats)
      command.addToScope({ type: 'chat', chat_id: chatId })
    return command
  }

  add('start').addToScope({ type: 'all_private_chats' })
  if (languageEnabled)
    add('language').addToScope({ type: 'all_private_chats' })
  if (adminChats.size > 0)
    add('setcommands')

  return menu
}
