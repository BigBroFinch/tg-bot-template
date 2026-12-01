import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'telegram-bot-build-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = resolve(import.meta.dirname, '..')
  for (const dir of ['src', 'scripts', 'locales'])
    mkdirSync(join(root, dir))
  cpSync(join(project, 'scripts/build.mjs'), join(root, 'scripts/build.mjs'))
  cpSync(join(project, 'tsconfig.build.json'), join(root, 'tsconfig.build.json'))
  cpSync(join(project, 'tsconfig.json'), join(root, 'tsconfig.json'))
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'), 'junction')
  const source = join(root, 'src/main.ts')
  const locale = join(root, 'locales/en.ftl')
  writeFileSync(source, 'console.log("first")')
  writeFileSync(locale, 'welcome = first')

  const build = (nodeArgs: string[] = []) => run(process.execPath, [
    ...nodeArgs,
    join(root, 'scripts/build.mjs'),
  ], {
    cwd: tmpdir(),
  })
  const checkArtifact = async (version: string) => {
    const { stdout } = await run(process.execPath, [
      join(root, 'build/src/main.js'),
    ])
    assert.equal(stdout.trim(), version)
    assert.equal(readFileSync(join(root, 'build/locales/en.ftl'), 'utf8'), `welcome = ${version}`)
  }
  return {
    root,
    source,
    locale,
    build,
    checkArtifact,
  }
}

test('failed compilation or asset copying preserves the runnable build', async (t) => {
  const { root, source, locale, build, checkArtifact } = fixture(t)
  await build()
  writeFileSync(source, 'export const invalid: number = "broken"')
  await assert.rejects(build(), { stdout: /TS2322/ })
  await checkArtifact('first')

  writeFileSync(source, 'console.log("second")')
  renameSync(join(root, 'locales'), join(root, 'locales-away'))
  await assert.rejects(build(), /ENOENT/)
  await checkArtifact('first')

  renameSync(join(root, 'locales-away'), join(root, 'locales'))
  writeFileSync(locale, 'welcome = second')
  await build()
  await checkArtifact('second')
})

test('a later build recovers interrupted publication even if compilation then fails', async (t) => {
  const { root, source, locale, build, checkArtifact } = fixture(t)
  await build()
  renameSync(join(root, 'build'), join(root, '.build-previous'))
  writeFileSync(source, 'export const invalid: number = "broken"')
  await assert.rejects(build(), { stdout: /TS2322/ })
  await checkArtifact('first')

  writeFileSync(source, 'console.log("second")')
  writeFileSync(locale, 'welcome = second')
  await build()
  await checkArtifact('second')
  assert.equal(existsSync(join(root, '.build-lock')), false)
  assert.ok(readdirSync(root).every(name => !name.startsWith('.build-')))
})

test('a first build follows umask and replacements keep the existing directory mode', { skip: process.platform === 'win32' }, async (t) => {
  const { root, build } = fixture(t)
  const setUmask = join(root, 'umask.cjs')
  const output = join(root, 'build')
  const mode = () => statSync(output).mode & 0o7777
  writeFileSync(setUmask, 'process.umask(0o027)')
  await build(['--require', setUmask])
  assert.equal(mode(), 0o750)

  writeFileSync(setUmask, 'process.umask(0o022)')
  for (const existing of [0o555, 0o751, 0o700]) {
    chmodSync(output, existing)
    await build(['--require', setUmask])
    assert.equal(mode(), existing)
  }
})

test('linked translations are bundled and work after moving the artifact', async (t) => {
  const { root, build } = fixture(t)
  const shared = join(root, 'shared-translations')
  const locales = join(root, 'locales')
  renameSync(locales, shared)
  mkdirSync(join(shared, 'de'))
  writeFileSync(join(shared, 'de', 'commands.ftl'), 'welcome = Hallo!')
  symlinkSync(shared, locales, 'junction')
  const deployed = join(root, 'deployed')
  const sourceDirs = [
    shared,
    join(shared, 'de'),
  ]
  try {
    if (process.platform !== 'win32') {
      for (const dir of sourceDirs)
        chmodSync(dir, 0o555)
    }
    await build()
    await build()
    if (process.platform !== 'win32') {
      for (const dir of sourceDirs)
        assert.equal(statSync(dir).mode & 0o777, 0o555)
    }
    renameSync(join(root, 'build'), deployed)
    rmSync(locales)
    assert.ok(lstatSync(join(deployed, 'locales')).isDirectory())
    assert.equal(readFileSync(join(deployed, 'locales/en.ftl'), 'utf8'), 'welcome = first')
    assert.equal(readFileSync(join(deployed, 'locales/de/commands.ftl'), 'utf8'), 'welcome = Hallo!')
  }
  finally {
    for (const dir of [
      ...sourceDirs,
      join(deployed, 'locales'),
      join(deployed, 'locales/de'),
    ]) {
      if (existsSync(dir))
        chmodSync(dir, 0o755)
    }
  }
})

test('a queued build reads the new inputs after the older build publishes', async (t) => {
  const { root, source, locale, build, checkArtifact } = fixture(t)
  // Pause the first build after its real compiler and copy have produced the old artifact.
  const gate = join(root, 'hold-staging.cjs')
  writeFileSync(gate, `
    const fs = require('node:fs')
    const path = require('node:path')
    const { setTimeout: delay } = require('node:timers/promises')
    const copy = fs.promises.cp
    fs.promises.cp = async (...args) => {
      await copy(...args)
      process.stdout.write('old artifact ready\\n')
      while (!fs.existsSync(path.join(__dirname, 'release'))) await delay(10)
    }
    require('node:module').syncBuiltinESMExports()
  `)
  // Observe the second process entering the same lock, without depending on scheduler timing.
  const observer = join(root, 'observe-lock.cjs')
  writeFileSync(observer, `
    const lockfile = require('proper-lockfile')
    const lock = lockfile.lock
    lockfile.lock = (...args) => {
      process.stdout.write('lock requested\\n')
      return lock(...args)
    }
  `)
  const first = build(['--require', gate])
  const jobs = [first]
  try {
    const [ready] = await once(first.child.stdout!, 'data', {
      signal: AbortSignal.timeout(20_000),
    })
    assert.match(String(ready), /old artifact ready/)
    assert.ok(existsSync(join(root, '.build-lock')))
    writeFileSync(source, 'console.log("second")')
    writeFileSync(locale, 'welcome = second')
    const second = build(['--require', observer])
    jobs.push(second)
    const [waiting] = await once(second.child.stdout!, 'data', {
      signal: AbortSignal.timeout(20_000),
    })
    assert.match(String(waiting), /lock requested/)
    assert.equal(readdirSync(root).filter(name => name.startsWith('.build-next-')).length, 1)
  }
  finally {
    writeFileSync(join(root, 'release'), '')
    await Promise.all(jobs)
  }
  await checkArtifact('second')
})
