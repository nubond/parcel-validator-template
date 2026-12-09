import { describe, test, expect, beforeEach } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { useFixtureProject, root, file, run, inFile, findOne, logged, writeContainer, fixMainError } from './helpers'

useFixtureProject()

// ---------------------------------------------------------------------------
// 4. "nubond": { "templateValidator": { "logLevel": … } } in package.json
// ---------------------------------------------------------------------------
describe('Log level', () => {
  const writeManifest = (directory: string, manifest: unknown) =>
    writeFileSync(join(directory, 'package.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))

  const withLogLevel = (logLevel: unknown) => ({ name: 'app', nubond: { languageService: true, templateValidator: { logLevel } } })

  // infos are held back while a run has errors, so main.html is reduced to a
  // warning ('missing') and an info (aspect 'tooltip'); errors get their own test
  beforeEach(fixMainError)

  const mainFindings = async () => {
    const { errors, warnings, infos } = await run([file('src/pages/main/main.html')])
    return {
      errors: inFile(errors, 'main.html').length,
      warnings: inFile(warnings, 'main.html').length,
      infos: inFile(infos, 'main.html').length,
    }
  }

  test('reports every level without a package.json', async () => {
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 1 })
  })

  test("reports every level with a package.json without a 'nubond' block", async () => {
    writeManifest(root, { name: 'app' })
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 1 })
    expect(logged('warn')).toEqual([])
  })

  test("'info' reports warnings and infos", async () => {
    writeManifest(root, withLogLevel('info'))
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 1 })
  })

  test("'warn' drops infos", async () => {
    writeManifest(root, withLogLevel('warn'))
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 0 })
  })

  test("'error' drops warnings and infos", async () => {
    writeManifest(root, withLogLevel('error'))
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 0, infos: 0 })
  })

  test("'error' still reports errors, so a broken template fails the build", async () => {
    writeManifest(root, withLogLevel('error'))
    writeFileSync(file('src/pages/main/main.html'), '<p nb-value="this.missing"></p><p nb-if="this.flag +"></p>\n')

    const { errors, warnings } = await run([file('src/pages/main/main.html')])
    expect(findOne(inFile(errors, 'main.html'), 'does not compile')).toBeDefined()
    expect(warnings).toEqual([])
  })

  test('takes the package.json nearest each template (a monorepo app under the project root)', async () => {
    writeManifest(root, withLogLevel('error'))
    writeManifest(file('src/pages'), withLogLevel('info'))
    const other = writeContainer('Other', '<p nb-value="this.gone"></p><div nb-aspect:another></div>\n')

    const { warnings, infos } = await run([file('src/pages/main/main.html'), other])
    expect(inFile(warnings, 'main.html')).toHaveLength(1)
    expect(inFile(infos, 'main.html')).toHaveLength(1)
    expect(inFile(warnings, 'Other.html')).toEqual([])
    expect(inFile(infos, 'Other.html')).toEqual([])
  })

  test('does not inherit the setting past a nearer package.json without it', async () => {
    writeManifest(root, withLogLevel('error'))
    writeManifest(file('src/pages'), { name: 'pages' })
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 1 })
  })

  test('applies a changed setting from the next run on', async () => {
    writeManifest(root, withLogLevel('error'))
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 0, infos: 0 })

    writeManifest(root, withLogLevel('info'))
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 1 })
  })

  test.each([['verbose'], ['none'], ['WARN'], [3], [null]])('warns about an invalid value (%j) and uses the default', async (value) => {
    writeManifest(root, withLogLevel(value))
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 1 })

    const warning = findOne(logged('warn'), 'templateValidator.logLevel')
    expect(warning.origin).toBe('@nubond/parcel-validator-template')
    expect(warning.message).toContain(JSON.stringify(value))
  })

  test('ignores a non-object nubond block', async () => {
    writeManifest(root, { name: 'app', nubond: true })
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 1 })
    expect(logged('warn')).toEqual([])
  })

  test('warns about an unreadable package.json and uses the default', async () => {
    writeManifest(root, '{ "name": "app", ')
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 1, infos: 1 })
    expect(findOne(logged('warn'), 'could not be read').message).toContain('templateValidator.logLevel')
  })

  test('reads a package.json saved with a BOM', async () => {
    writeManifest(root, `\uFEFF${JSON.stringify(withLogLevel('error'))}`)
    expect(await mainFindings()).toEqual({ errors: 0, warnings: 0, infos: 0 })
    expect(logged('warn')).toEqual([])
  })

  test('reports a bad setting once per run, however many templates it governs', async () => {
    writeManifest(root, withLogLevel('loud'))
    const other = writeContainer('Other', '<p nb-value="this.gone"></p>\n')
    await run([file('src/pages/main/main.html'), other])
    expect(logged('warn').filter(d => d.message.includes('templateValidator.logLevel'))).toHaveLength(1)
  })
})
