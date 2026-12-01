import type { BotCommand, BotCommandScope, InlineKeyboardMarkup, MessageEntity, User } from '@grammyjs/types'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { after, test } from 'node:test'
import { pino } from 'pino'
import { logHandle } from '../src/bot/helpers/logging.js'
import { createI18n } from '../src/bot/i18n.js'
import { createBot } from '../src/bot/index.js'
import { loadConfig } from '../src/config.js'

interface ApiCall {
  method: string
  chat_id?: number
  text?: string
  commands?: BotCommand[]
  scope?: BotCommandScope
  language_code?: string
  entities?: MessageEntity[]
  reply_markup?: InlineKeyboardMarkup
}

interface LogRecord {
  event: string
  level: number
  outcome?: string
  handler?: string
  updateId?: number
  durationMs?: number
  botMode?: string
  telegram?: { method: string, errorCode?: number, retryAfterSec?: number }
  total?: number
  updated?: number
  failed?: number
  redeliveryRequested?: boolean
  failedTargets?: {
    scope: string
    chatId?: number
    language: string
    error: { type: string, code?: string }
    telegram?: LogRecord['telegram']
  }[]
}

const english = readFileSync(new URL('../locales/en.ftl', import.meta.url), 'utf8')
const translationsDir = mkdtempSync(join(tmpdir(), 'tg-bot-locales-'))
after(() => rmSync(translationsDir, { recursive: true, force: true }))
writeFileSync(join(translationsDir, 'en.ftl'), english)
writeFileSync(join(translationsDir, 'de.ftl'), english
  .replace('Set bot commands', 'Befehle setzen')
  .replace('Language successfully changed!', 'Sprache geändert.')
  .replace('Welcome!', '<Hallo> & willkommen!'))
const adminId = 42
const user: User = {
  id: 21,
  first_name: 'User',
  is_bot: false,
  language_code: 'en',
}

async function setup(multilingual = false, mode: 'polling' | 'webhook' = 'polling', respond?: (call: ApiCall) => Response | undefined, defaultLocale = 'en') {
  const calls: ApiCall[] = []
  const logs: LogRecord[] = []
  const config = loadConfig({
    BOT_MODE: mode,
    BOT_TOKEN: '1:offline',
    BOT_ADMINS: JSON.stringify([adminId, adminId]),
    BOT_WEBHOOK: 'https://example.test/updates',
    BOT_WEBHOOK_SECRET: 'offline_test_secret',
  })
  const bot = createBot({
    config,
    locales: multilingual
      ? { directory: translationsDir, defaultLocale }
      : undefined,
    logger: pino({ level: 'debug' }, {
      write: line => logs.push(JSON.parse(line)),
    }),
  }, {
    client: {
      fetch: async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').pop()!
        const params = JSON.parse(String(init?.body))
        const call = { method, ...params }
        calls.push(call)
        const override = respond?.(call)
        if (override)
          return override
        if (method === 'getMe') {
          const result = {
            id: 1,
            is_bot: true,
            first_name: 'Test',
            username: 'test_bot',
          }
          return Response.json({ ok: true, result })
        }
        if (method === 'sendMessage' || method === 'editMessageText') {
          const result = {
            message_id: params.message_id ?? 1,
            date: 1,
            chat: { id: params.chat_id, type: 'private', first_name: 'User' },
            text: params.text,
            entities: params.entities,
            reply_markup: params.reply_markup,
          }
          return Response.json({ ok: true, result })
        }
        return Response.json({ ok: true, result: true })
      },
    },
  })
  await bot.init()

  let updateId = 0
  async function message(text: string, from = user, inGroup = false, id = ++updateId) {
    const chat = inGroup
      ? { id: -10, type: 'group' as const, title: 'Group' }
      : { id: from.id, type: 'private' as const, first_name: from.first_name }
    await bot.handleUpdate({
      update_id: id,
      message: {
        chat,
        from,
        text,
        date: 1,
        message_id: id,
        entities: text.startsWith('/')
          ? [
              { type: 'bot_command', offset: 0, length: text.length },
            ]
          : [],
      },
    })
  }
  async function click(data: string, displayed: ApiCall, id = ++updateId) {
    await bot.handleUpdate({
      update_id: id,
      callback_query: {
        id: String(id),
        from: user,
        chat_instance: 'private',
        data,
        message: {
          date: 1,
          message_id: 1,
          chat: { id: user.id, type: 'private', first_name: user.first_name },
          text: displayed.text ?? '',
          reply_markup: displayed.reply_markup,
        },
      },
    })
  }
  return { bot, calls, logs, message, click }
}

test('webhook ignores inline queries without chats and group messages', async () => {
  const { bot, calls, logs, message } = await setup(false, 'webhook')
  const before = calls.length
  await bot.handleUpdate({
    update_id: 50,
    inline_query: {
      id: 'query',
      from: user,
      query: '',
      offset: '',
    },
  })
  await message('/start', user, true)
  assert.equal(calls.length, before)
  assert.deepEqual(logs.map(({ event, outcome, level }) => [event, outcome, level]), [
    ['bot.update', 'ignored', 20],
    ['bot.update', 'ignored', 20],
  ])
})

test('publicly registered middleware and commands run inside the session before the private fallback', async () => {
  const { bot, calls, logs, message } = await setup(true)
  let visits = 0
  bot.use(async (_ctx, next) => {
    visits++
    await next()
  })
  bot.command('ping', async (ctx) => {
    await ctx.i18n.setLocale('de')
    return ctx.reply('Pong!')
  })
  await message('/ping')
  assert.equal(calls.at(-1)?.text, 'Pong!')
  const records = logs.filter(record => record.event === 'bot.update' && record.updateId === 1)
  assert.equal(records.length, 1)
  assert.equal(records[0].level, 30)
  assert.equal(records[0].outcome, 'success')
  await message('/start')
  assert.equal(calls.at(-1)?.text, '<Hallo> & willkommen!')
  await message('/missing')
  assert.equal(calls.at(-1)?.text, 'Unrecognized command. Try /start')
  await message('/missing', user, true)
  assert.equal(logs.at(-1)?.outcome, 'ignored')
  assert.equal(visits, 3)
})

test('public group commands receive hydrated messages and a persistent chat session', async () => {
  const { bot, calls, message } = await setup(true, 'webhook')
  const greetings: string[] = []
  bot.command('ping', async (ctx) => {
    assert.equal(typeof ctx.msg.pin, 'function')
    assert.equal(ctx.chatAction, null)
    greetings.push(ctx.t('welcome'))
    await ctx.i18n.setLocale('de')
    assert.equal(ctx.session.__language_code, 'de')
    return ctx.reply(ctx.t('welcome'))
  })

  await message('/ping', user, true, 71)
  await message('/ping', user, true, 71)
  await message('/ping', { ...user, id: adminId }, true, 72)
  await message('/start', user, false, 73)
  assert.deepEqual(greetings, ['Welcome!', '<Hallo> & willkommen!'])
  assert.deepEqual(calls.filter(call => call.method === 'sendMessage').map(call => [call.chat_id, call.text]), [
    [-10, '<Hallo> & willkommen!'],
    [-10, '<Hallo> & willkommen!'],
    [user.id, 'Welcome!'],
  ])
})

test('public inline handlers can translate and use an update-local session without a chat', async () => {
  const { bot, calls, message } = await setup(true, 'webhook')
  bot.on('inline_query', async (ctx) => {
    assert.deepEqual(ctx.session, {})
    assert.equal(ctx.t('welcome'), 'Welcome!')
    await ctx.i18n.setLocale('de')
    assert.equal(ctx.session.__language_code, 'de')
    assert.equal(ctx.t('welcome'), '<Hallo> & willkommen!')
    return ctx.inlineQuery.answer([])
  })
  for (const id of [75, 76]) {
    await bot.handleUpdate({
      update_id: id,
      inline_query: {
        id: String(id),
        from: user,
        query: '',
        offset: '',
      },
    })
  }
  await message('/start', user, false, 77)
  assert.equal(calls.filter(call => call.method === 'answerInlineQuery').length, 2)
  assert.equal(calls.at(-1)?.text, 'Welcome!')
})

test('continuing the middleware chain records replies and named handlers, and preserves failures', async () => {
  const { bot, logs, message } = await setup()
  bot.command('before', async (ctx, next) => {
    await ctx.reply('Before next')
    await next()
  })
  bot.command('after', async (ctx, next) => {
    await next()
    await ctx.reply('After next')
  })
  bot.command('marked', logHandle('custom-work'), (_ctx, next) => next())
  bot.command('pass', (_ctx, next) => next())
  bot.command('read', async (ctx, next) => {
    await ctx.api.getMe()
    await next()
  })
  bot.command('fail', logHandle('custom-failure'), async (ctx, next) => {
    await ctx.reply('Before failure')
    await next()
    throw new Error('Failure after reply')
  })

  const commands = [
    'before',
    'after',
    'marked',
    'pass',
    'read',
    'fail',
  ]
  for (const command of commands)
    await message(`/${command}`, user, true)
  const updates = logs.filter(record => record.event === 'bot.update')
  assert.deepEqual(updates.map(({ updateId, outcome, level, handler }) => [updateId, outcome, level, handler]), [
    [1, 'success', 30, undefined],
    [2, 'success', 30, undefined],
    [3, 'success', 30, 'custom-work'],
    [4, 'ignored', 20, undefined],
    [5, 'ignored', 20, undefined],
    [6, 'failed', 50, 'custom-failure'],
  ])
})

test('a public on handler shares the webhook error boundary and deduplication', async () => {
  const { bot, calls, logs } = await setup(false, 'webhook')
  let attempts = 0
  bot.on('edited_message', (ctx) => {
    if (++attempts === 1)
      throw new Error('test failure')
    return ctx.reply('Edited!')
  })
  const deliver = () => bot.handleUpdate({
    update_id: 81,
    edited_message: {
      date: 1,
      edit_date: 2,
      message_id: 1,
      chat: { id: -10, type: 'group', title: 'Group' },
      from: user,
      text: 'edited',
    },
  })
  await assert.rejects(deliver())
  await deliver()
  await deliver()
  assert.equal(attempts, 2)
  assert.deepEqual(calls.filter(call => call.method === 'sendMessage').map(call => call.text), ['Edited!'])
  const results = logs.filter(record => record.event === 'bot.update')
  assert.deepEqual(results.map(record => [record.outcome, record.level]), [
    ['failed', 50],
    ['success', 30],
  ])
  assert.equal(results[0].redeliveryRequested, true)
})

test('locale resources use the same configured default for replies and default command menus', async () => {
  const { calls, message } = await setup(true, 'polling', undefined, 'de')
  await message('/start', { ...user, language_code: undefined })
  assert.equal(calls.at(-1)?.text, '<Hallo> & willkommen!')
  await message('/setcommands', { ...user, id: adminId })
  const defaultMenu = calls.find(call => call.method === 'setMyCommands' && call.scope?.type === 'chat' && !call.language_code)
  assert.equal(defaultMenu?.commands?.find(command => command.command === 'setcommands')?.description, 'Befehle setzen')
  await assert.rejects(setup(true, 'webhook', undefined, 'it'), /default language/)
})

test('locale directories accept relative paths and trailing separators', () => {
  const absolute = join(import.meta.dirname, '..', 'locales')
  const fromCwd = relative('.', absolute)
  for (const directory of [`./${fromCwd}`, `${fromCwd}/`, `${absolute}/`]) {
    const i18n = createI18n('en', directory)
    assert.equal(i18n.t('en', 'welcome'), 'Welcome!', directory)
  }
})

test('polling logs a rate-limited update once at error without promising redelivery', async () => {
  const { calls, logs, message } = await setup(false, 'polling', ({ method }) => {
    if (method === 'sendMessage') {
      return Response.json({
        ok: false,
        error_code: 429,
        parameters: { retry_after: 12 },
        description: 'private error text',
      })
    }
  })

  await message('/start')
  assert.equal(calls.filter(call => call.method === 'sendMessage').length, 1)
  const results = logs.filter(record => record.event === 'bot.update')
  assert.equal(results.length, 1)
  const [failure] = results
  assert.equal(failure.level, 50)
  assert.equal(failure.outcome, 'failed')
  assert.equal(failure.handler, 'command-start')
  assert.equal(failure.botMode, 'polling')
  assert.equal(failure.updateId, 1)
  assert.ok(typeof failure.durationMs === 'number' && failure.durationMs >= 0)
  assert.deepEqual(failure.telegram, { method: 'sendMessage', errorCode: 429, retryAfterSec: 12 })
  assert.ok(!Object.hasOwn(failure, 'redeliveryRequested'))
  assert.ok(!Object.hasOwn(failure, 'requestId'))
  const apiCalls = logs.filter(record => record.event === 'telegram.api')
  assert.equal(apiCalls.length, 1)
  assert.equal(apiCalls[0].level, 20)
  assert.equal(apiCalls[0].outcome, 'failed')
  assert.deepEqual(apiCalls[0].telegram, { method: 'sendMessage' })
  assert.doesNotMatch(JSON.stringify(logs), /private error text|Welcome!|\/start|chat_id|payload/)
})

test('one locale hides the language command and only private admins can publish menus', async () => {
  const { calls, message } = await setup()
  await message('/start')
  assert.equal(calls.at(-1)?.text, 'Welcome!')
  await message('/language')
  assert.equal(calls.at(-1)?.text, 'Unrecognized command. Try /start')
  await message('/setcommands')
  const admin = { ...user, id: adminId }
  await message('/setcommands', admin, true)
  assert.ok(!calls.some(call => call.method === 'setMyCommands'))
  await message('/setcommands', admin)
  const menus = calls.filter(call => call.method === 'setMyCommands' && !call.language_code)
  assert.deepEqual(menus.find(call => call.scope?.type === 'all_private_chats')?.commands?.map(c => c.command), ['start'])
  assert.deepEqual(menus.find(call => call.scope?.type === 'chat')?.commands?.map(c => c.command), ['start', 'setcommands'])
  assert.equal(calls.at(-1)?.text, 'Commands updated.')
})

test('menu publication reports one failed chat and language alongside five successful menus', async () => {
  const { calls, logs, message } = await setup(true, 'polling', (call) => {
    if (call.method === 'setMyCommands' && call.scope?.type === 'chat' && call.scope.chat_id === adminId && call.language_code === 'de')
      return Response.json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' })
  })

  await message('/setcommands', { ...user, id: adminId })
  const published = calls.filter(call => call.method === 'setMyCommands')
  assert.equal(published.length, 6)
  assert.deepEqual(new Set(published.map(call => call.language_code ?? 'default')), new Set(['default', 'en', 'de']))
  const replies = calls.filter(call => call.method === 'sendMessage')
  assert.equal(replies.length, 1)
  assert.equal(replies[0].chat_id, adminId)
  const summary = replies[0].text!
  assert.match(summary, /\b5\b\D+\b6\b/)
  assert.match(summary, /fail[^\d\n]+1\b/i)
  assert.match(summary, /\b42\b/)
  assert.match(summary, /\bde\b|\bgerman\b/i)
  const reports = logs.filter(record => record.event === 'bot.commands.publish')
  assert.equal(reports.length, 1)
  const [report] = reports
  assert.equal(report.level, 40)
  assert.deepEqual([report.updated, report.total, report.failed], [5, 6, 1])
  assert.deepEqual(report.failedTargets, [
    {
      scope: 'chat',
      chatId: adminId,
      language: 'de',
      error: { type: 'GrammyError' },
      telegram: { method: 'setMyCommands', errorCode: 400 },
    },
  ])
  assert.doesNotMatch(JSON.stringify(report), /chat not found|chat_id/)
})

test('polling reports rate limits and transport errors per menu target in one sanitized warning', async () => {
  const { logs, message } = await setup(true, 'polling', ({ method, scope, language_code: language }) => {
    if (method !== 'setMyCommands' || scope?.type !== 'chat')
      return
    if (language === 'de') {
      return Response.json({
        ok: false,
        error_code: 429,
        description: 'private Telegram description',
        parameters: { retry_after: 17 },
      })
    }
    if (language === 'en')
      throw Object.assign(new Error('private transport message'), { code: 'ECONNRESET' })
  })
  await message('/setcommands', { ...user, id: adminId })
  const reports = logs.filter(record => record.event === 'bot.commands.publish')
  assert.equal(reports.length, 1)
  const [report] = reports
  assert.equal(report.level, 40)
  assert.deepEqual([report.updated, report.total, report.failed], [4, 6, 2])
  const limited = report.failedTargets?.find(target => target.language === 'de')
  assert.deepEqual(limited?.telegram, { method: 'setMyCommands', errorCode: 429, retryAfterSec: 17 })
  assert.equal(limited?.error.type, 'GrammyError')
  const transport = report.failedTargets?.find(target => target.language === 'en')
  assert.equal(transport?.error.type, 'HttpError')
  assert.equal(transport?.error.code, 'ECONNRESET')
  assert.doesNotMatch(JSON.stringify(report), /private Telegram description|private transport message|chat_id|offline/)
})

test('zero successful menus still produce one failure summary for the requesting admin', async () => {
  const { calls, logs, message } = await setup(false, 'webhook', ({ method }) => {
    if (method === 'setMyCommands')
      return Response.json({ ok: false, error_code: 400, description: 'Bad Request: invalid command' })
  })

  await message('/setcommands', { ...user, id: adminId }, false, 101)
  await message('/setcommands', { ...user, id: adminId }, false, 101)
  assert.equal(calls.filter(call => call.method === 'setMyCommands').length, 4)
  const replies = calls.filter(call => call.method === 'sendMessage')
  assert.equal(replies.length, 1)
  assert.equal(replies[0].chat_id, adminId)
  assert.match(replies[0].text!, /\b0\b\D+\b4\b/)
  assert.match(replies[0].text!, /fail[^\d\n]+4\b/i)
  const reports = logs.filter(record => record.event === 'bot.commands.publish')
  assert.equal(reports.length, 1)
  assert.deepEqual([reports[0].updated, reports[0].total, reports[0].failed], [0, 4, 4])
  assert.equal(reports[0].failedTargets?.length, 4)
})

test('a mixed menu publication retries temporary failures before issuing a single permanent-failure report', async () => {
  let errorCode = 429
  const { calls, logs, message } = await setup(true, 'webhook', ({ method, scope, language_code: language }) => {
    if (method !== 'setMyCommands')
      return
    if (scope?.type === 'chat' && scope.chat_id === adminId && language === 'de')
      return Response.json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' })
    if (scope?.type === 'all_private_chats' && language === 'en' && errorCode)
      return Response.json({ ok: false, error_code: errorCode, description: 'Temporarily unavailable' })
  })
  const publish = () => message('/setcommands', { ...user, id: adminId }, false, 102)

  await assert.rejects(publish())
  errorCode = 503
  await assert.rejects(publish())
  assert.ok(!calls.some(call => call.method === 'sendMessage'))
  assert.ok(!logs.some(record => record.event === 'bot.commands.publish'))
  errorCode = 0
  await publish()
  await publish()
  const replies = calls.filter(call => call.method === 'sendMessage')
  assert.equal(replies.length, 1)
  assert.equal(replies[0].chat_id, adminId)
  const summary = replies[0].text!
  assert.match(summary, /\b5\b\D+\b6\b/)
  assert.match(summary, /fail[^\d\n]+1\b/i)
  assert.match(summary, /\b42\b/)
  assert.match(summary, /\bde\b|\bgerman\b/i)
  assert.doesNotMatch(summary, /all_private_chats|\ben\b/i)
  assert.equal(logs.filter(record => record.event === 'bot.commands.publish').length, 1)
})

function callbackFor(message: ApiCall, label: string) {
  const button = message.reply_markup?.inline_keyboard.flat().find(button => button.text === label)
  assert.ok(button && 'callback_data' in button)
  return button.callback_data
}

test('localized menus and language callbacks preserve user preferences and acknowledge repeated selections', async () => {
  const { calls, message, click } = await setup(true)
  await message('/setcommands', { ...user, id: adminId })
  const menu = calls.find(call => call.method === 'setMyCommands' && call.scope?.type === 'chat' && call.language_code === 'de')
  assert.deepEqual(menu?.commands?.map(c => c.command), ['start', 'language', 'setcommands'])
  assert.equal(menu?.commands?.find(c => c.command === 'setcommands')?.description, 'Befehle setzen')

  await message('/language')
  const prompt = calls.at(-1)!
  const keyboard = prompt.reply_markup?.inline_keyboard
  assert.ok(keyboard)
  assert.equal(keyboard.length, 1)
  assert.deepEqual(new Set(keyboard[0].map(button => button.text)), new Set(['✅ English', 'Deutsch']))
  const german = callbackFor(prompt, 'Deutsch')
  await click(german, prompt)
  assert.deepEqual(calls.slice(-2).map(call => call.method), ['answerCallbackQuery', 'editMessageText'])
  assert.equal(calls.at(-1)?.text, 'Sprache geändert.')
  // A second, older /language message still needs to update its own keyboard.
  await click(german, prompt)
  assert.deepEqual(calls.slice(-2).map(call => call.method), ['answerCallbackQuery', 'editMessageText'])
  const changed = calls.at(-1)!
  const before = calls.length
  await click(german, changed)
  assert.deepEqual(calls.slice(before).map(call => call.method), ['answerCallbackQuery'])
  await message('/start')
  assert.equal(calls.at(-1)?.text, '<Hallo> & willkommen!')
  assert.deepEqual(calls.at(-1)?.entities, [])
  assert.ok(!Object.hasOwn(calls.at(-1)!, 'parse_mode'))
})

test('redelivering a failed language edit repairs the keyboard before saving the locale', async () => {
  let edits = 0
  const { calls, logs, message, click } = await setup(true, 'webhook', ({ method }) => {
    if (method === 'editMessageText' && ++edits === 1)
      throw new Error('Temporary service outage')
    return undefined
  })
  await message('/language')
  const prompt = calls.at(-1)!
  const german = callbackFor(prompt, 'Deutsch')

  await assert.rejects(click(german, prompt, 99))
  const failures = logs.filter(record => record.event === 'bot.update' && record.outcome === 'failed')
  assert.equal(failures.length, 1)
  assert.equal(failures[0].telegram?.method, 'editMessageText')
  assert.doesNotMatch(JSON.stringify(logs), /Temporary service outage/)
  await message('/start')
  assert.equal(calls.at(-1)?.text, 'Welcome!')
  await click(german, prompt, 99)
  assert.equal(edits, 2)
  assert.equal(calls.at(-1)?.text, 'Sprache geändert.')
  assert.equal(callbackFor(calls.at(-1)!, '✅ Deutsch'), german)
  await message('/start')
  assert.equal(calls.at(-1)?.text, '<Hallo> & willkommen!')
})

test('an expired callback and an already-applied edit still save the locale, while unrelated edit errors do not', async () => {
  let editError = 'Bad Request: message to edit not found'
  const { calls, message, click } = await setup(true, 'webhook', ({ method }) => {
    if (method === 'answerCallbackQuery')
      return Response.json({ ok: false, error_code: 400, description: 'Bad Request: query is too old and response timeout expired or query ID is invalid' })
    if (method === 'editMessageText')
      return Response.json({ ok: false, error_code: 400, description: editError })
    return undefined
  })
  await message('/language')
  const prompt = calls.at(-1)!
  const german = callbackFor(prompt, 'Deutsch')
  await click(german, prompt)
  const alreadyChanged = calls.at(-1)!
  await message('/start')
  assert.equal(calls.at(-1)?.text, 'Welcome!')

  editError = 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message'
  // The keyboard snapshot can reflect a successful edit while the session is still English.
  await click(german, alreadyChanged)
  assert.deepEqual(calls.slice(-2).map(call => call.method), ['answerCallbackQuery', 'editMessageText'])
  await message('/start')
  assert.equal(calls.at(-1)?.text, '<Hallo> & willkommen!')
})
