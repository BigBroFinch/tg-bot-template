import type { Context } from '#root/bot/context.js'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { I18n } from '@grammyjs/i18n'

export function createI18n(defaultLocale: string, directory = fileURLToPath(new URL('../../locales', import.meta.url))) {
  const i18n = new I18n<Context>({
    defaultLocale,
    directory: resolve(directory),
    useSession: true,
    fluentBundleOptions: { useIsolating: false },
  })
  if (!i18n.locales.includes(defaultLocale))
    throw new Error('Configured default language has no translations')
  return i18n
}
