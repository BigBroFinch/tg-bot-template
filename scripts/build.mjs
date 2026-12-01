import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, renameSync } from 'node:fs'
import { chmod, cp, lstat, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import lockfile from 'proper-lockfile'

const root = resolve(import.meta.dirname, '..')
const output = join(root, 'build')
const previous = join(root, '.build-previous')

async function acquireBuildLock() {
  for (;;) {
    try {
      return await lockfile.lock(root, {
        lockfilePath: join(root, '.build-lock'),
      })
    }
    catch (error) {
      if (error.code !== 'ELOCKED')
        throw error
      await delay(250)
    }
  }
}

function renameBuildDirectory(from, to) {
  try {
    renameSync(from, to)
  }
  catch (error) {
    if (!['EACCES', 'EPERM'].includes(error.code))
      throw error
    // macOS also requires write access on a directory to rename it.
    const info = lstatSync(from)
    if (!info.isDirectory() || (info.mode & 0o200) !== 0)
      throw error
    const mode = info.mode & 0o7777
    chmodSync(from, mode | 0o200)
    try {
      renameSync(from, to)
    }
    catch (renameError) {
      chmodSync(from, mode)
      throw renameError
    }
    chmodSync(to, mode)
  }
}

function restorePreviousBuild() {
  // A process may have stopped between the two directory renames.
  if (!existsSync(output) && existsSync(previous))
    renameBuildDirectory(previous, output)
}

async function enableDirectoryCleanup(path) {
  const info = await lstat(path)
  if (!info.isDirectory())
    return
  if ((info.mode & 0o700) !== 0o700)
    await chmod(path, (info.mode & 0o7777) | 0o700)
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory())
      await enableDirectoryCleanup(join(path, entry.name))
  }
}

async function removeBuildDirectory(path) {
  try {
    await rm(path, { recursive: true, force: true })
  }
  catch (error) {
    // Both the published root and copied translation directories may be read-only.
    if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(error.code))
      throw error
    await enableDirectoryCleanup(path)
    await rm(path, { recursive: true, force: true })
  }
}

async function publish(staging) {
  await removeBuildDirectory(previous)
  if (existsSync(output))
    renameBuildDirectory(output, previous)
  try {
    renameBuildDirectory(staging, output)
  }
  catch (error) {
    restorePreviousBuild()
    throw error
  }
  await removeBuildDirectory(previous)
}

async function build() {
  restorePreviousBuild()
  // Keep the staging directory at the same depth as build/ for relative source maps.
  const staging = await mkdtemp(join(root, '.build-next-'))
  try {
    const compiler = join(root, 'node_modules/typescript-native/bin/tsc')
    const child = spawn(process.execPath, [
      compiler,
      '--project',
      'tsconfig.build.json',
      '--outDir',
      staging,
    ], {
      cwd: root,
      stdio: 'inherit',
    })
    const [exitCode, signal] = await once(child, 'close')
    if (exitCode !== 0)
      throw new Error(`TypeScript compilation failed (${signal ?? exitCode})`)
    await cp(join(root, 'locales'), join(staging, 'locales'), { recursive: true, dereference: true })
    // mkdtemp creates a private directory. Apply the deployment's mode only when ready.
    const mode = existsSync(output)
      ? (await stat(output)).mode & 0o7777
      : 0o777 & ~process.umask()
    await chmod(staging, mode)
    await publish(staging)
  }
  finally {
    await removeBuildDirectory(staging)
  }
}

async function main() {
  const release = await acquireBuildLock()
  try {
    await build()
  }
  finally {
    await release()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
