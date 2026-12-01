import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { pino } from 'pino'
import { createBot } from '../src/bot/index.js'
import { loadConfig } from '../src/config.js'
import { createWebhookApp } from '../src/server/index.js'

const privateText = 'private test message'
const botToken = '1:offline'
const webhookSecret = 'offline_test_secret'
const untrustedSecret = 'untrusted_test_header'

interface LogRecord {
  event: string
  level: number
  requestId?: string
  updateId?: number
  updateType?: string
  handler?: string
  durationMs?: number
  outcome?: string
  redeliveryRequested?: boolean
  duplicateState?: string
  telegram?: { method?: string, errorCode?: number, retryAfterSec?: number }
  http?: { method: string, route: string, statusCode: number }
}

type SendReply = (chatId: number) => Response | void | Promise<Response | void>

function webhookFixture(sendReply: SendReply = () => {}, level: 'info' | 'debug' = 'info') {
  const config = loadConfig({
    BOT_MODE: 'webhook',
    BOT_TOKEN: botToken,
    BOT_WEBHOOK: 'https://bot.example.org/telegram/test',
    BOT_WEBHOOK_SECRET: webhookSecret,
    LOG_LEVEL: level,
  })
  assert.equal(config.botMode, 'webhook')
  const { webhookPath } = config
  const logs: LogRecord[] = []
  const logger = pino({ level: config.logLevel }, {
    write: line => logs.push(JSON.parse(line)),
  })
  let replies = 0
  const bot = createBot({ config, logger }, {
    client: {
      fetch: async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').pop()
        if (method === 'getMe') {
          return Response.json({
            ok: true,
            result: {
              id: 1,
              is_bot: true,
              first_name: 'Offline',
              username: 'test_bot',
            },
          })
        }
        assert.equal(method, 'sendMessage')
        replies++
        const response = await sendReply(JSON.parse(String(init?.body)).chat_id)
        return response ?? Response.json({ ok: true, result: true })
      },
    },
  })
  const app = createWebhookApp({ config, bot, logger })
  function deliver(id: number, secret = webhookSecret) {
    return app.request(webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': secret,
      },
      body: JSON.stringify({
        update_id: id,
        message: {
          message_id: id,
          date: 1,
          chat: { id, type: 'private' },
          from: { id, is_bot: false, first_name: 'Offline' },
          text: `/start ${privateText}`,
          entities: [
            { type: 'bot_command', offset: 0, length: 6 },
          ],
        },
      }),
    })
  }
  return {
    deliver,
    logs,
    replies: () => replies,
  }
}

function assertLogPrivacy(logs: LogRecord[]) {
  const output = JSON.stringify(logs)
  for (const secret of [
    privateText,
    botToken,
    webhookSecret,
    untrustedSecret,
  ])
    assert.ok(!output.includes(secret))
}

function assertRequestId(record: LogRecord) {
  assert.equal(typeof record.requestId, 'string')
  assert.ok(record.requestId?.length)
}

test('one handled webhook produces a single structured completion at info', async () => {
  const { deliver, logs } = webhookFixture()
  assert.equal((await deliver(1)).status, 200)
  assert.equal(logs.length, 1)
  const [record] = logs
  assert.equal(record.event, 'bot.update')
  assert.equal(record.level, 30)
  assert.equal(record.outcome, 'success')
  assert.equal(record.updateType, 'message')
  assert.equal(record.updateId, 1)
  assert.equal(record.handler, 'command-start')
  assert.ok(typeof record.durationMs === 'number' && record.durationMs >= 0)
  assertRequestId(record)
  assertLogPrivacy(logs)
})

test('webhook retries transport failures and acknowledges a completed update only once', async () => {
  let failing = true
  const fixture = webhookFixture(() => {
    if (failing)
      throw new Error(privateText)
  })
  assert.equal((await fixture.deliver(1)).status, 500)
  failing = false
  assert.equal((await fixture.deliver(1)).status, 200)
  assert.equal((await fixture.deliver(1)).status, 200)
  assert.equal(fixture.replies(), 2)
  assert.equal(fixture.logs.length, 2)
  assert.equal(fixture.logs[0].redeliveryRequested, true)
  assertLogPrivacy(fixture.logs)
})

test('permanent Telegram rejection is acknowledged without recording the payload', async () => {
  const fixture = webhookFixture(() => Response.json({
    ok: false,
    error_code: 403,
    description: privateText,
  }))
  assert.equal((await fixture.deliver(2)).status, 200)
  assert.equal((await fixture.deliver(2)).status, 200)
  assert.equal(fixture.replies(), 1)
  assert.equal(fixture.logs.length, 1)
  const [failure] = fixture.logs
  assert.equal(failure.outcome, 'failed')
  assert.equal(failure.redeliveryRequested, false)
  assert.equal(failure.telegram?.errorCode, 403)
  assertLogPrivacy(fixture.logs)
})

test('Telegram rate limits log one warning and a new request ID on successful redelivery', async () => {
  let failing = true
  const { deliver, logs, replies } = webhookFixture(() => {
    if (failing) {
      return Response.json({
        ok: false,
        error_code: 429,
        description: privateText,
        parameters: { retry_after: 12 },
      }, { status: 429 })
    }
  })
  assert.equal((await deliver(7)).status, 500)
  assert.equal(logs.length, 1)
  const [failure] = logs
  assert.equal(failure.event, 'bot.update')
  assert.equal(failure.outcome, 'failed')
  assert.equal(failure.level, 40)
  assert.equal(failure.handler, 'command-start')
  assert.equal(failure.redeliveryRequested, true)
  assert.equal(failure.telegram?.method, 'sendMessage')
  assert.equal(failure.telegram?.errorCode, 429)
  assert.equal(failure.telegram?.retryAfterSec, 12)
  assertRequestId(failure)

  failing = false
  assert.equal((await deliver(7)).status, 200)
  assert.equal(replies(), 2)
  assert.equal(logs.length, 2)
  const success = logs[1]
  assert.equal(success.outcome, 'success')
  assert.equal(success.updateId, 7)
  assert.equal(failure.updateId, 7)
  assertRequestId(success)
  assert.notEqual(failure.requestId, success.requestId)
  assertLogPrivacy(logs)
})

test('Telegram service failures keep the update eligible for redelivery', async () => {
  let failing = true
  const fixture = webhookFixture(() => {
    if (failing)
      return Response.json({ ok: false, error_code: 503, description: privateText }, { status: 503 })
  })
  assert.equal((await fixture.deliver(3)).status, 500)
  failing = false
  assert.equal((await fixture.deliver(3)).status, 200)
  assert.equal(fixture.replies(), 2)
  assertLogPrivacy(fixture.logs)
})

test('an incorrect webhook secret produces one safe HTTP warning at info', async () => {
  const { deliver, logs, replies } = webhookFixture()
  assert.equal((await deliver(4, untrustedSecret)).status, 401)
  assert.equal(replies(), 0)
  assert.equal(logs.length, 1)
  const [rejection] = logs
  assert.equal(rejection.event, 'http.request')
  assert.equal(rejection.level, 40)
  assert.deepEqual(rejection.http, { method: 'POST', route: 'webhook', statusCode: 401 })
  assertRequestId(rejection)
  assertLogPrivacy(logs)
})

test('concurrent updates retain their own request IDs in HTTP, API and handler records', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { deliver, logs } = webhookFixture(async (chatId) => {
    if (chatId === 21) {
      entered.resolve()
      await release.promise
    }
  }, 'debug')
  const first = deliver(21)
  await entered.promise
  try {
    assert.equal((await deliver(22)).status, 200)
  }
  finally {
    release.resolve()
  }
  assert.equal((await first).status, 200)

  const requestIds = new Set<string>()
  for (const id of [21, 22]) {
    const associated = logs.filter(record => record.updateId === id)
    for (const event of ['http.request', 'bot.update', 'telegram.api'])
      assert.equal(associated.filter(record => record.event === event).length, 1)
    assertRequestId(associated[0])
    const requestId = associated[0].requestId!
    assert.ok(associated.every(record => record.requestId === requestId))
    requestIds.add(requestId)
  }
  assert.equal(requestIds.size, 2)
  assertLogPrivacy(logs)
})

test('duplicate webhook requests report whether the original is running or complete at debug', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { deliver, logs, replies } = webhookFixture(async () => {
    started.resolve()
    await release.promise
  }, 'debug')
  const first = deliver(8)
  await started.promise
  const duplicate = deliver(8)
  await setImmediate()
  assert.equal(replies(), 1)
  release.resolve()
  const responses = await Promise.all([first, duplicate])
  assert.deepEqual(responses.map(res => res.status), [200, 200])
  assert.equal((await deliver(8)).status, 200)
  assert.equal(replies(), 1)
  const duplicates = logs.filter(record => record.event === 'bot.update.duplicate')
  assert.deepEqual(duplicates.map(record => record.duplicateState).sort(), ['completed', 'inFlight'])
  assert.ok(duplicates.every(record => record.level === 20 && record.updateId === 8))
  const completions = logs.filter(record => record.event === 'bot.update')
  assert.equal(completions.length, 1)
  const requests = [
    ...duplicates,
    ...completions,
  ]
  requests.forEach(assertRequestId)
  assert.equal(new Set(requests.map(record => record.requestId)).size, 3)
  assertLogPrivacy(logs)
})

test('two requests sharing a failed update log a single failure at info', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { deliver, logs, replies } = webhookFixture(async () => {
    started.resolve()
    await release.promise
    return Response.json({ ok: false, error_code: 503, description: privateText }, { status: 503 })
  })
  const first = deliver(13)
  await started.promise
  const duplicate = deliver(13)
  await setImmediate()
  release.resolve()
  const responses = await Promise.all([first, duplicate])
  assert.deepEqual(responses.map(res => res.status), [500, 500])
  assert.equal(replies(), 1)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].event, 'bot.update')
  assert.equal(logs[0].outcome, 'failed')
  assert.equal(logs[0].redeliveryRequested, true)
  assertLogPrivacy(logs)
})
