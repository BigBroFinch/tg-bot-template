import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HttpError } from 'grammy'
import { loadConfig } from '../src/config.js'
import { describeError } from '../src/logger.js'

test('diagnostics identify the project source without exposing the error message or an absolute path', () => {
  assert.throws(() => loadConfig({ BOT_MODE: 'polling', BOT_TOKEN: 'not-a-token' }), (error) => {
    const fields = describeError(error)
    assert.equal(fields.error.type, 'ConfigError')
    assert.match(fields.error.location ?? '', /^src\/config\.[jt]s:\d+:\d+$/)
    assert.doesNotMatch(JSON.stringify(fields), /not-a-token|BOT_TOKEN|file:\/\//)
    return true
  })
})

test('network diagnostics retain the system error code and exclude raw causes and multiline messages', () => {
  const cause = Object.assign(new Error('private request body'), { code: 'ECONNRESET' })
  const error = new HttpError('private request URL', new TypeError('fetch failed', { cause }))
  const fields = describeError(error)
  assert.equal(fields.error.type, 'HttpError')
  assert.equal(fields.error.code, 'ECONNRESET')
  assert.doesNotMatch(JSON.stringify(fields), /private|fetch failed/)
  const customError = Object.assign(new Error('private data'), { code: 'PRIVATE_INPUT' })
  assert.equal(describeError(customError).error.code, undefined)

  const fakeFrame = new URL('../src/secret.ts', import.meta.url)
  const multiline = new Error(`private text\n    at ${fakeFrame}:2:3`)
  assert.equal(describeError(multiline).error.location, undefined)
  assert.deepEqual(describeError('private thrown value'), {
    error: { type: 'UnknownError' },
  })
})
