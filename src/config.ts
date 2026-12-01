import process from 'node:process'
import { API_CONSTANTS } from 'grammy'
import { getPath } from 'hono/utils/url'
import * as v from 'valibot'

export class ConfigError extends Error {
  override name = 'ConfigError'
}

const sharedFields = {
  BOT_TOKEN: v.pipe(v.string(), v.regex(/^\d+:[\w-]+$/)),
  LOG_FORMAT: v.optional(v.picklist(['json', 'pretty']), 'json'),
  LOG_LEVEL: v.optional(v.picklist([
    'trace',
    'debug',
    'info',
    'warn',
    'error',
    'fatal',
    'silent',
  ]), 'info'),
  BOT_ADMINS: v.optional(v.pipe(v.string(), v.parseJson(), v.array(v.pipe(v.number(), v.safeInteger(), v.minValue(1)))), '[]'),
  BOT_ALLOWED_UPDATES: v.optional(v.pipe(v.string(), v.parseJson(), v.array(v.picklist(API_CONSTANTS.ALL_UPDATE_TYPES))), '[]'),
}

const environmentSchema = v.variant('BOT_MODE', [
  v.object({
    ...sharedFields,
    BOT_MODE: v.literal('polling'),
  }),
  v.object({
    ...sharedFields,
    BOT_MODE: v.literal('webhook'),
    BOT_WEBHOOK: v.pipe(v.string(), v.url()),
    BOT_WEBHOOK_SECRET: v.pipe(v.string(), v.regex(/^[\w-]{12,256}$/)),
    SERVER_HOST: v.optional(v.pipe(v.string(), v.nonEmpty()), '0.0.0.0'),
    SERVER_PORT: v.optional(v.pipe(v.string(), v.digits(), v.toNumber(), v.minValue(1), v.maxValue(65535)), '80'),
  }),
])

export function loadEnvFileIfPresent() {
  try {
    process.loadEnvFile()
  }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error
  }
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  const result = v.safeParse(environmentSchema, env)
  if (!result.success) {
    // Valibot issues contain input values, including credentials. Report field names only.
    const fields = new Set(result.issues.map(issue => String(issue.path?.[0]?.key ?? 'BOT_MODE')))
    throw new ConfigError(`Invalid configuration for ${Array.from(fields).join(', ')}`)
  }

  const values = result.output
  const shared = {
    botToken: values.BOT_TOKEN,
    botAdmins: values.BOT_ADMINS,
    botAllowedUpdates: values.BOT_ALLOWED_UPDATES,
    logLevel: values.LOG_LEVEL,
    logFormat: values.LOG_FORMAT,
  }
  if (values.BOT_MODE === 'polling')
    return { ...shared, botMode: values.BOT_MODE }

  const url = new URL(values.BOT_WEBHOOK)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new ConfigError('BOT_WEBHOOK must be a public HTTPS URL without credentials or a fragment')
  const webhookPath = getPath(new Request(url))
  if (webhookPath.includes('*') || webhookPath.split('/').some(segment => segment.startsWith(':')))
    throw new ConfigError('BOT_WEBHOOK must use a static path without route parameters or wildcards')

  return {
    ...shared,
    botMode: values.BOT_MODE,
    botWebhook: url.href,
    webhookPath,
    botWebhookSecret: values.BOT_WEBHOOK_SECRET,
    serverHost: values.SERVER_HOST,
    serverPort: values.SERVER_PORT,
  }
}

export type Config = ReturnType<typeof loadConfig>
export type PollingConfig = Extract<Config, { botMode: 'polling' }>
export type WebhookConfig = Extract<Config, { botMode: 'webhook' }>
