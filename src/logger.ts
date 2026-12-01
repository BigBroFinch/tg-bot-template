import type { Logger } from 'pino'
import type { Config } from '#root/config.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { getSystemErrorMap } from 'node:util'
import { GrammyError, HttpError } from 'grammy'
import { pino } from 'pino'

export type { Logger }

interface RequestLogContext {
  requestId: string
  updateId?: number
  updateFailureLogged?: boolean
}

const requestContext = new AsyncLocalStorage<RequestLogContext>()

export function withRequestLogContext<T>(context: RequestLogContext, callback: () => T): T {
  return requestContext.run(context, callback)
}

export function getRequestLogContext() {
  return requestContext.getStore()
}

export function createLogger(config: Pick<Config, 'logLevel' | 'logFormat'>): Logger {
  return pino({
    level: config.logLevel,
    transport: config.logFormat === 'pretty'
      ? {
          target: 'pino-pretty',
          options: { ignore: 'pid,hostname', colorize: process.stdout.isTTY === true, translateTime: true },
        }
      : undefined,
  })
}

// The logger lives in src/ during development and build/src/ after compilation.
const projectRoot = new URL(import.meta.url.endsWith('/build/src/logger.js')
  ? '../../'
  : '../', import.meta.url)
const projectPrefixes = [
  projectRoot.href,
  fileURLToPath(projectRoot),
]

// Keep one project filename and line number. Error messages and full stacks may contain user data.
function projectLocation(error: Error) {
  const stack = error.stack
  if (!stack)
    return
  const header = Error.prototype.toString.call(error)
  const frames = stack.startsWith(header)
    ? stack.slice(header.length)
    : stack.slice(stack.indexOf('\n') + 1)
  for (const line of frames.split('\n')) {
    if (!line.trimStart().startsWith('at '))
      continue
    const prefix = projectPrefixes.find(value => line.includes(value))
    if (!prefix)
      continue
    const relative = line.slice(line.indexOf(prefix) + prefix.length).replaceAll('\\', '/')
    const match = /^((?:build\/)?src\/(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]s:\d+:\d+)\)?$/.exec(relative)
    if (match)
      return match[1]
  }
}

const systemCodes = new Set([
  ...Array.from(getSystemErrorMap().values(), ([name]) => name),
  'ENOTFOUND',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
])

function systemCode(error: unknown) {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && systemCodes.has(error.code))
    return error.code
}

export function describeError(caught: unknown) {
  if (caught instanceof GrammyError) {
    return {
      error: { type: 'GrammyError' },
      telegram: {
        method: caught.method,
        errorCode: caught.error_code,
        retryAfterSec: caught.parameters.retry_after,
      },
    }
  }
  if (!(caught instanceof Error)) {
    return {
      error: { type: 'UnknownError' },
    }
  }

  const cause = caught instanceof HttpError
    ? caught.error
    : caught
  return {
    error: {
      type: caught.constructor.name,
      code: systemCode(cause) ?? (cause instanceof Error
        ? systemCode(cause.cause)
        : undefined),
      location: projectLocation(caught),
    },
  }
}
