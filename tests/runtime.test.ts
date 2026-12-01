import type { AddressInfo } from 'node:net'
import type { Context } from '#root/bot/context.js'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Bot, GrammyError } from 'grammy'
import { HTTPException } from 'hono/http-exception'
import { pino } from 'pino'
import { loadConfig } from '#root/config.js'
import { runBot } from '#root/runtime.js'
import { createWebhookApp, listenWebhook } from '#root/server/index.js'

const token = '12345:offline'
const polling = loadConfig({ BOT_MODE: 'polling', BOT_TOKEN: token })

function webhookConfig() {
  const config = loadConfig({
    BOT_MODE: 'webhook',
    BOT_TOKEN: token,
    BOT_WEBHOOK: 'https://example.test/telegram/events',
    BOT_WEBHOOK_SECRET: 'test-secret-local',
    SERVER_HOST: '127.0.0.1',
  })
  assert.equal(config.botMode, 'webhook')
  // Only for tests: let the OS choose an available port.
  return { ...config, serverPort: 0 }
}

it('shutdown during initialization does not start polling', async (t) => {
  const shutdown = new AbortController()
  const bot = new Bot<Context>(token)
  const init = t.mock.method(bot, 'init', async (signal: AbortSignal) => {
    assert.equal(signal, shutdown.signal)
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    signal.throwIfAborted()
  })
  const remove = t.mock.method(bot.api, 'deleteWebhook', async () => true)
  const running = runBot(bot, polling, pino({ level: 'silent' }), shutdown.signal)
  assert.equal(init.mock.callCount(), 1)
  shutdown.abort()
  await running
  assert.equal(remove.mock.callCount(), 0)
})

it('polling propagates the runner task failure', async (t) => {
  const bot = new Bot<Context>(token)
  t.mock.method(bot, 'init', async () => {})
  t.mock.getter(bot, 'botInfo', () => ({ username: 'test_bot' }))
  t.mock.method(bot.api, 'deleteWebhook', async () => true)
  const conflict = Object.assign(new Error('Polling conflict'), { error_code: 409 })
  t.mock.method(bot.api, 'getUpdates', async () => {
    throw conflict
  })

  let output = ''
  const logger = pino({ level: 'info' }, {
    write(chunk) {
      output += chunk
    },
  })
  await assert.rejects(runBot(bot, polling, logger, new AbortController().signal), conflict)
  assert.ok(!output.includes('polling.fetch'))
})

it('the configured webhook path handles updates, reports 405, and logs errors without their payload', async (t) => {
  const config = webhookConfig()
  const bot = new Bot<Context>(token)
  t.mock.method(bot, 'init', async () => {})
  const handle = t.mock.method(bot, 'handleUpdate', async () => {})
  let logs = ''
  const logger = pino({ level: 'debug' }, {
    write(chunk) {
      logs += chunk
    },
  })
  const app = createWebhookApp({
    bot,
    config,
    logger,
  })
  const post = () => app.request(config.webhookPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': config.botWebhookSecret,
    },
    body: JSON.stringify({ update_id: 7 }),
  })

  assert.deepEqual(await (await app.request('/')).json(), { status: true })
  for (const headers of [
    new Headers(),
    new Headers({ 'x-telegram-bot-api-secret-token': 'wrong' }),
  ]) {
    const response = await app.request(config.webhookPath, { method: 'POST', headers })
    assert.equal(response.status, 401)
  }
  assert.equal(handle.mock.callCount(), 0)
  assert.equal((await post()).status, 200)
  assert.equal(handle.mock.callCount(), 1)
  assert.equal((await app.request('/private-path?secret-query=1')).status, 404)
  const wrongMethod = await app.request(config.webhookPath)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'POST')

  const privateText = 'private message content'
  handle.mock.mockImplementation(async () => {
    throw new Error(privateText)
  })
  assert.equal((await post()).status, 500)

  handle.mock.mockImplementation(async () => {
    throw new HTTPException(503, { message: privateText })
  })
  const unavailable = await post()
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: 'Internal server error' })
  const requests = logs.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(requests.map(({ level, http }) => [level, http.route, http.statusCode]), [
    [20, 'health', 200],
    [40, 'webhook', 401],
    [40, 'webhook', 401],
    [20, 'webhook', 200],
    [20, 'unmatched', 404],
    [20, 'webhook', 405],
    [50, 'webhook', 500],
    [50, 'webhook', 503],
  ])
  assert.ok(requests.every(record => record.event === 'http.request' && record.botMode === 'webhook'))
  assert.ok(requests.every(record => record.requestId && record.durationMs >= 0))
  assert.equal(new Set(requests.map(record => record.requestId)).size, requests.length)
  for (const secret of [
    privateText,
    config.webhookPath,
    'private-path',
    'secret-query',
    config.botWebhookSecret,
  ])
    assert.ok(!logs.includes(secret))
})

it('distinguishes GET and POST on a root webhook and alerts on an unreported bot error', async () => {
  const config = {
    ...webhookConfig(),
    webhookPath: '/',
  }
  const bot = new Bot<Context>(token, {
    client: {
      fetch: async () => Response.json({
        ok: true,
        result: {
          id: 1,
          is_bot: true,
          username: 'test_bot',
          first_name: 'Offline',
        },
      }),
    },
  })
  bot.use(() => {
    throw new Error('Unlogged middleware error')
  })
  let logs = ''
  const logger = pino({ level: 'debug' }, {
    write(chunk) {
      logs += chunk
    },
  })
  const app = createWebhookApp({ config, bot, logger })
  assert.equal((await app.request('/')).status, 200)
  const response = await app.request('/', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': config.botWebhookSecret,
    },
    body: JSON.stringify({ update_id: 19 }),
  })
  assert.equal(response.status, 500)
  const [health, failed] = logs.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(health.http.route, 'health')
  assert.deepEqual(failed.http, { method: 'POST', route: 'webhook', statusCode: 500 })
  assert.equal(failed.updateId, 19)
  assert.equal(failed.level, 50)
  assert.ok(!logs.includes('Unlogged middleware error'))
})

it('address in use rejects the listen promise', async () => {
  const config = webhookConfig()
  const app = createWebhookApp({
    config,
    bot: new Bot<Context>(token),
    logger: pino({ level: 'silent' }),
  })
  const first = await listenWebhook(app, config.serverHost, 0)
  try {
    const { port } = first.address() as AddressInfo
    await assert.rejects(listenWebhook(app, config.serverHost, port), { code: 'EADDRINUSE' })
  }
  finally {
    await first[Symbol.asyncDispose]()
  }
})

it('registration failure closes the listening socket', async (t) => {
  const bot = new Bot<Context>(token)
  const config = webhookConfig()
  let port: number | undefined
  const logger = pino({ level: 'info' }, {
    write(chunk) {
      const record = JSON.parse(chunk)
      if (record.address)
        port = record.address.port
    },
  })
  t.mock.method(bot, 'init', async () => {})
  const failure = new Error('registration failed')
  t.mock.method(bot.api, 'setWebhook', async () => {
    throw failure
  })

  await assert.rejects(runBot(bot, config, logger, new AbortController().signal), failure)
  assert.ok(port)
  const app = createWebhookApp({ bot, config, logger })
  const replacement = await listenWebhook(app, config.serverHost, port)
  await replacement[Symbol.asyncDispose]()
})

it('webhook shutdown drains a handler after its HTTP client disconnects', async (t) => {
  const bot = new Bot<Context>(token)
  const config = webhookConfig()
  const shutdown = new AbortController()
  let address: AddressInfo
  const registered = new Promise<AddressInfo>((resolve) => {
    t.mock.method(bot.api, 'setWebhook', async (url: string, options: { secret_token: string }) => {
      assert.equal(url, config.botWebhook)
      assert.equal(options.secret_token, config.botWebhookSecret)
      resolve(address)
      return true
    })
  })
  const logger = pino({ level: 'info' }, {
    write(chunk) {
      const record = JSON.parse(chunk)
      if (record.address)
        address = record.address
    },
  })
  t.mock.method(bot, 'init', async () => {})
  const handling = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  t.mock.method(bot, 'handleUpdate', async () => {
    handling.resolve()
    await release.promise
  })
  let stopped = false
  const running = runBot(bot, config, logger, shutdown.signal).then(() => {
    stopped = true
  })
  try {
    const { port } = await registered
    const base = `http://127.0.0.1:${port}`
    const response = await fetch(base)
    assert.deepEqual(await response.json(), { status: true })

    const client = new AbortController()
    const request = fetch(base + config.webhookPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': config.botWebhookSecret,
      },
      body: JSON.stringify({ update_id: 7 }),
      signal: client.signal,
    })
    await handling.promise
    client.abort()
    await assert.rejects(request, { name: 'AbortError' })
    shutdown.abort()
    await setImmediate()

    // The listener has already released its port; only the handler is still running.
    const replacement = await listenWebhook(createWebhookApp({ bot, config, logger }), config.serverHost, port)
    await replacement[Symbol.asyncDispose]()
    await setImmediate()
    assert.equal(stopped, false)
  }
  finally {
    release.resolve()
    shutdown.abort()
    await running
  }
  assert.equal(stopped, true)
})

it('shutdown stops polling and waits for an update already in progress', async (t) => {
  const bot = new Bot<Context>(token)
  const shutdown = new AbortController()
  const events = new EventEmitter()
  const handling = once(events, 'handling')
  const pollingAgain = once(events, 'polling-again')
  const fetchStopped = once(events, 'fetch-stopped')
  t.mock.method(bot, 'init', async () => {})
  t.mock.getter(bot, 'botInfo', () => ({ username: 'test_bot' }))
  t.mock.method(bot.api, 'deleteWebhook', async () => true)
  t.mock.method(bot.api, 'getUpdates', async ({ offset }: { offset: number }, signal: AbortSignal) => {
    if (!offset) {
      return [
        { update_id: 7 },
      ]
    }
    events.emit('polling-again')
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    events.emit('fetch-stopped')
    return []
  })
  t.mock.method(bot, 'handleUpdate', async () => {
    events.emit('handling')
    await once(events, 'finish-update')
  })
  let stopped = false
  const running = runBot(bot, polling, pino({ level: 'silent' }), shutdown.signal).then(() => {
    stopped = true
  })
  await Promise.all([handling, pollingAgain])
  shutdown.abort()
  try {
    await fetchStopped
    await setImmediate()
    assert.equal(stopped, false)
  }
  finally {
    events.emit('finish-update')
    await running
  }
  assert.equal(stopped, true)
})

it('waits for a webhook handler that fails after the default 10-second timeout', async (t) => {
  t.mock.timers.enable({
    apis: ['setTimeout'],
  })
  const config = webhookConfig()
  const bot = new Bot<Context>(token)
  t.mock.method(bot, 'init', async () => {})
  const handle = t.mock.method(bot, 'handleUpdate', async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 11_000))
    throw new Error('Temporary failure')
  })
  const app = createWebhookApp({
    bot,
    config,
    logger: pino({ level: 'silent' }),
  })
  const response = Promise.resolve(app.request(config.webhookPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': config.botWebhookSecret,
    },
    body: JSON.stringify({ update_id: 8 }),
  }))

  await setImmediate()
  assert.equal(handle.mock.callCount(), 1)
  t.mock.timers.tick(10_001)
  const state = await Promise.race([
    response.then(() => 'responded'),
    setImmediate().then(() => 'pending'),
  ])
  t.mock.timers.tick(999)
  assert.equal((await response).status, 500)
  assert.equal(state, 'pending')
})

it('logs the first polling fetch failure and recovery without exposing Telegram data', async (t) => {
  const bot = new Bot<Context>(token)
  const shutdown = new AbortController()
  const pendingFetch = Promise.withResolvers<void>()
  const privateText = 'private server response'
  const outage = new GrammyError(privateText, {
    ok: false,
    error_code: 503,
    description: privateText,
  }, 'getUpdates', { secret: token })
  t.mock.method(bot, 'init', async () => {})
  t.mock.method(bot.api, 'deleteWebhook', async () => true)
  let attempts = 0
  t.mock.method(bot.api, 'getUpdates', async (_options: unknown, signal: AbortSignal) => {
    attempts++
    if (attempts === 1 || attempts === 2 || attempts === 4)
      throw outage
    if (attempts === 3 || attempts === 5)
      return []
    pendingFetch.resolve()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    throw new Error('Fetch cancelled')
  })
  let output = ''
  const logger = pino({ level: 'info' }, {
    write(chunk) {
      output += chunk
    },
  })
  const running = runBot(bot, polling, logger, shutdown.signal)
  await pendingFetch.promise
  shutdown.abort()
  await running

  const records = output.trim().split('\n').map(line => JSON.parse(line))
  const fetchLogs = records.filter(record => record.event === 'polling.fetch')
  assert.deepEqual(fetchLogs.map(({ level, state }) => [level, state]), [
    [40, 'failed'],
    [30, 'recovered'],
    [40, 'failed'],
    [30, 'recovered'],
  ])
  assert.equal(fetchLogs[0].telegram.method, 'getUpdates')
  assert.equal(fetchLogs[0].telegram.errorCode, 503)
  assert.ok(fetchLogs.every(record => record.botMode === 'polling'))
  assert.ok(!output.includes(privateText))
  assert.ok(!output.includes(token))
})
