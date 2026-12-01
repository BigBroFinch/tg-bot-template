import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, loadConfig } from '../src/config.js'

const base = { BOT_MODE: 'polling', BOT_TOKEN: '1:offline' }
const webhook = {
  ...base,
  BOT_MODE: 'webhook',
  BOT_WEBHOOK: 'https://bot.example.org/telegram/updates',
  BOT_WEBHOOK_SECRET: 'offline_test_secret',
}

test('polling configuration reads only supported environment variables', () => {
  assert.deepEqual(loadConfig({ ...base, UNRELATED: 'unused', DEBUG: 'true' }), {
    botMode: 'polling',
    botToken: base.BOT_TOKEN,
    botAdmins: [],
    botAllowedUpdates: [],
    logFormat: 'json',
    logLevel: 'info',
  })
})

test('log format and minimum level can be configured independently', () => {
  assert.equal(loadConfig({ ...base, LOG_FORMAT: 'pretty' }).logLevel, 'info')
  assert.equal(loadConfig({ ...base, LOG_LEVEL: 'debug' }).logFormat, 'json')
})

test('webhook configuration validates settings and derives its route from the public URL', () => {
  const config = loadConfig({
    ...webhook,
    SERVER_PORT: '8080',
    LOG_FORMAT: 'pretty',
    LOG_LEVEL: 'debug',
    BOT_ADMINS: '[42]',
  })
  assert.equal(config.botMode, 'webhook')
  assert.equal(config.webhookPath, '/telegram/updates')
  assert.equal(config.serverPort, 8080)
  assert.equal(config.logFormat, 'pretty')
  assert.equal(config.logLevel, 'debug')
  assert.deepEqual(config.botAdmins, [42])
})

test('invalid configuration reports field names without echoing credentials or JSON input', () => {
  for (const [field, value] of Object.entries({
    LOG_FORMAT: 'unsupported-format',
    LOG_LEVEL: 'unsupported-level',
    BOT_ADMINS: 'private-invalid-json',
    BOT_TOKEN: 'private-invalid-token',
    BOT_ALLOWED_UPDATES: '["invalid-update"]',
    SERVER_PORT: '65536',
    BOT_WEBHOOK: 'http://bot.example.org',
    BOT_WEBHOOK_SECRET: 'short',
  })) {
    assert.throws(() => loadConfig({ ...webhook, [field]: value }), (error) => {
      assert.ok(error instanceof ConfigError)
      assert.ok(error.message.includes(field))
      assert.ok(!error.message.includes(value))
      assert.ok(!error.message.includes(base.BOT_TOKEN))
      assert.equal(error.cause, undefined)
      return true
    })
  }
  assert.throws(() => loadConfig({ ...webhook, BOT_WEBHOOK: 'https://bot.example.org/:wildcard' }), /static path/)
})
