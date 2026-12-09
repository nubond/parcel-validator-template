import { describe, test, expect } from 'vitest'
import { writeFileSync, unlinkSync, mkdirSync, readFileSync } from 'node:fs'

import { useFixtureProject, file, asset, run, inFile, logs, writeContainer, fixMainError } from './helpers'

useFixtureProject()

// ---------------------------------------------------------------------------
// 2. Which templates are validated
// ---------------------------------------------------------------------------
describe('Template selection', () => {
  test("validates a class's template when Parcel passes only the class", async () => {
    // a rebuild after editing main.ts hands the validator main.ts alone
    const { errors } = await run([file('src/pages/main/main.ts')])
    expect(inFile(errors, 'main.html').length).toBeGreaterThan(0)
  })

  test('never validates a template outside the build (a test fixture, another app)', async () => {
    mkdirSync(file('fixtures'), { recursive: true })
    writeFileSync(file('fixtures', 'broken.ts'), "import html from './broken.html';\n@Container(html)\nexport class Broken {}\n")
    writeFileSync(file('fixtures', 'broken.html'), '<p nb-if="this.flag +"></p>\n')

    writeFileSync(file('fixtures', 'hint.ts'), "import html from './hint.html';\n@Container(html)\nexport class Hint {}\n")
    writeFileSync(file('fixtures', 'hint.html'), '<div nb-aspect:nowhere></div>\n')
    // infos are held back while a run has errors: main.html's would hide hint.html's
    fixMainError()

    const { errors, warnings, infos } = await run([file('src/index.ts'), file('src/index.html'), file('src/pages/main/main.html')])
    expect(errors).toEqual([])
    expect(inFile(warnings, 'broken.html')).toEqual([])
    expect(inFile(infos, 'hint.html')).toEqual([])
    // the build's own templates were validated
    expect(inFile(warnings, 'main.html')).toHaveLength(1)
    expect(inFile(infos, 'main.html')).toHaveLength(1)
  })

  test('still counts entities registered outside the build (the analysis covers the whole project)', async () => {
    mkdirSync(file('shared'), { recursive: true })
    writeFileSync(file('shared', 'tooltip.ts'), '@Aspect()\nexport class Tooltip {}\n')
    fixMainError()

    const { errors, infos } = await run([file('src/pages/main/main.html')])
    expect(errors).toEqual([])
    expect(infos.some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(false)
  })

  test('validates a template no class references once Parcel passes it', async () => {
    writeFileSync(file('src/loose.html'), '<p nb-if="this.flag +"></p>\n')
    const { errors } = await run([file('src/loose.html')])
    expect(inFile(errors, 'loose.html')).toHaveLength(1)
  })

  test('keeps validating a template seen in an earlier run', async () => {
    writeFileSync(file('src/loose.html'), '<p nb-if="this.flag +"></p>\n')
    await run([file('src/loose.html')])

    const { errors } = await run([file('src/index.ts')])
    expect(inFile(errors, 'loose.html')).toHaveLength(1)
  })

  test('forgets a template deleted between runs', async () => {
    writeFileSync(file('src/loose.html'), '<p nb-if="this.flag +"></p>\n')
    await run([file('src/loose.html')])
    unlinkSync(file('src/loose.html'))

    const { errors } = await run([file('src/index.ts')])
    expect(inFile(errors, 'loose.html')).toEqual([])
  })

  test('forgets a class deleted between runs (its template was only reached through it)', async () => {
    const first = await run([file('src/pages/main/main.ts')])
    expect(inFile(first.errors, 'main.html').length).toBeGreaterThan(0)

    unlinkSync(file('src/pages/main/main.ts'))

    const second = await run([file('src/index.ts')])
    expect(inFile(second.errors, 'main.html')).toEqual([])
  })

  test('ignores non-source assets (node_modules)', async () => {
    mkdirSync(file('node_modules', 'lib'), { recursive: true })
    writeFileSync(file('node_modules', 'lib', 'lib.html'), '<p nb-if="broken +"></p>\n')

    const { errors } = await run([], [asset(file('node_modules', 'lib', 'lib.html'), false)])
    expect(inFile(errors, 'lib.html')).toEqual([])
  })

  test('never analyzes TypeScript under node_modules, dist or .parcel-cache', async () => {
    for (const directory of ['node_modules', 'dist', '.parcel-cache']) {
      mkdirSync(file(directory), { recursive: true })
      writeFileSync(file(directory, 'ghost.ts'), "import html from './ghost.html';\n@Container(html)\nexport class Ghost {}\n")
      writeFileSync(file(directory, 'ghost.html'), '<p nb-value="this.nothing"></p>\n')
    }

    const { errors } = await run([file('src/index.ts')])
    expect(inFile(errors, 'ghost.html')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 3. Incremental analysis (watch mode)
// ---------------------------------------------------------------------------
describe('Incremental analysis', () => {
  test('re-analyzes a changed class and re-validates its template', async () => {
    const first = await run([file('src/pages/main/main.html')])
    expect(first.warnings.some(d => d.message.includes("'missing' does not exist"))).toBe(true)

    const source = readFileSync(file('src/pages/main/main.ts'), 'utf-8')
    writeFileSync(file('src/pages/main/main.ts'), source.replace('flag: boolean = false;', 'flag: boolean = false;\n    missing: string = \'\';'))

    const second = await run([file('src/pages/main/main.ts')])
    expect(second.warnings.some(d => d.message.includes("'missing' does not exist"))).toBe(false)
  })

  test('picks up an aspect added in a new file', async () => {
    fixMainError()
    const first = await run([file('src/pages/main/main.html')])
    expect(first.infos.some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(true)

    writeFileSync(file('src/tooltip.ts'), '@Aspect()\nexport class Tooltip {}\n')

    const second = await run([file('src/tooltip.ts')])
    expect(second.infos.some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(false)
  })

  test('does not repeat the same infos on every rebuild (like the CLI reporter does for warnings)', async () => {
    fixMainError()
    const first = await run([file('src/pages/main/main.html')])
    expect(first.infoCalls).toBe(1)

    const second = await run([file('src/index.ts')])
    expect(second.infoCalls).toBe(0)
  })

  test('logs the whole info batch again once it holds a new message', async () => {
    fixMainError()
    const first = await run([file('src/pages/main/main.html')])
    expect(first.infos.some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(true)

    const other = writeContainer('Other', '<div nb-aspect:another></div>\n')

    // a new class: Parcel hands both of its files to the rebuild
    const second = await run([file('src/Other.ts'), other])
    expect(second.infoCalls).toBe(1)
    expect(second.infos.some(d => d.message.includes("No @Aspect named 'another'"))).toBe(true)
    // the reporter prints a batch whole, so the known message comes along
    expect(second.infos.some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(true)
  })

  test('routes analyzer failures to the verbose log, not the console', async () => {
    await run([file('src/pages/main/main.html')])
    expect(logs.filter(l => l.level === 'warn' || l.level === 'error')).toEqual([])
  })
})
