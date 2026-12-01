import type { CommandGroup } from '@grammyjs/commands'
import type { Context } from '#root/bot/context.js'
import type { Config } from '#root/config.js'
import { chatAction } from '@grammyjs/auto-chat-action'
import { fmt } from '@grammyjs/parse-mode'
import { Composer } from 'grammy'
import { shouldRetryUpdate } from '#root/bot/handlers/error.js'
import { logHandle } from '#root/bot/helpers/logging.js'
import { describeError } from '#root/logger.js'

type FailedTarget = { scope: string, chatId?: number | string, language: string } & ReturnType<typeof describeError>

async function publishCommandMenu(ctx: Context, menu: CommandGroup<Context>, mode: Config['botMode']) {
  const { scopes, uncompliantCommands } = menu.toArgs()
  if (uncompliantCommands.length > 0)
    throw new Error(`Invalid menu command: ${uncompliantCommands[0].name}`)

  const results = await Promise.allSettled(scopes.map(params => ctx.api.raw.setMyCommands(params)))
  let failed = 0
  const failedTargets: FailedTarget[] = []
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled')
      continue
    // Let Telegram retry the update before sending a final report.
    if (shouldRetryUpdate(mode, result.reason))
      throw result.reason

    failed++
    if (failedTargets.length < 20) {
      const { scope, language_code: language } = scopes[index]
      failedTargets.push({
        scope: scope?.type ?? 'default',
        ...(scope?.type === 'chat' && { chatId: scope.chat_id }),
        language: language ?? 'default',
        ...describeError(result.reason),
      })
    }
  }

  if (failed === 0)
    return ctx.t('admin-commands-updated')

  const counts = {
    updated: scopes.length - failed,
    total: scopes.length,
    failed,
  }
  ctx.logger.warn({ event: 'bot.commands.publish', ...counts, failedTargets }, 'Command menu publication had failures')
  const summary = ctx.t('admin-commands-report', counts)
  // Keep the receipt within Telegram's message limit even for large admin lists.
  const lines = failedTargets.map(({ scope, chatId, language }) => {
    const target = chatId === undefined
      ? scope
      : `chat ${chatId}`
    return `• ${target} [${language}]`
  })
  if (lines.length < failed)
    lines.push(ctx.t('admin-commands-more', { count: failed - lines.length }))
  return [summary, ...lines].join('\n')
}

export function createAdminFeature({ botAdmins, botMode }: Pick<Config, 'botAdmins' | 'botMode'>, menu: CommandGroup<Context>) {
  const feature = new Composer<Context>()
  feature.filter(ctx => !!ctx.from && botAdmins.includes(ctx.from.id))
    .command('setcommands', logHandle('command-setcommands'), chatAction('typing'), async (ctx) => {
      const report = await publishCommandMenu(ctx, menu, botMode)
      const { text, entities } = fmt`${report}`
      return ctx.reply(text, { entities })
    })
  return feature
}
