import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Diagnostic } from '@parcel/diagnostic'

import validator from '../lib/index'

// The checks themselves are covered by the VS Code extension's specs
// (tests/core/template-diagnostics.spec.ts) — this suite covers the Parcel
// side: asset selection, project analysis, severity mapping, code frames.

const FIXTURE = join(__dirname, 'fixtures', 'project')

type ValidateAll = (opts: object) => Promise<Array<{ warnings: Diagnostic[], errors: Diagnostic[] } | null | undefined>>

// Parcel reads a plugin's options from this symbol (@parcel/plugin's PluginAPI)
const validateAll = (validator as unknown as Record<symbol, { validateAll: ValidateAll }>)[Symbol.for('parcel-plugin-config')].validateAll

let root: string
let logs: Array<{ level: string, message: string }>

const file = (...segments: string[]) => join(root, ...segments)

const asset = (filePath: string, isSource = true) => ({
  filePath,
  isSource,
  getCode: async () => readFileSync(filePath, 'utf-8'),
})

const logger = {
  verbose: (d: { message: string }) => logs.push({ level: 'verbose', message: d.message }),
  info: (d: { message: string }) => logs.push({ level: 'info', message: d.message }),
  log: (d: { message: string }) => logs.push({ level: 'log', message: d.message }),
  warn: (d: { message: string }) => logs.push({ level: 'warn', message: d.message }),
  error: (d: { message: string }) => logs.push({ level: 'error', message: d.message }),
}

async function run(assetPaths: string[], extraAssets: object[] = []) {
  const results = await validateAll({
    assets: [...assetPaths.map(p => asset(p)), ...extraAssets],
    options: { projectRoot: root },
    logger,
    resolveConfigWithPath: async () => null,
    tracer: {},
  })

  return {
    errors: results.flatMap(r => r?.errors ?? []),
    warnings: results.flatMap(r => r?.warnings ?? []),
  }
}

const inFile = (diagnostics: Diagnostic[], name: string) =>
  diagnostics.filter(d => d.codeFrames?.[0]?.filePath?.endsWith(name))

const frameOf = (d: Diagnostic) => {
  const frame = d.codeFrames?.[0]
  if (frame === undefined) {
    throw new Error(`no code frame: ${d.message}`)
  }
  return frame
}

const highlightOf = (d: Diagnostic) => frameOf(d).codeHighlights[0]

const findOne = (diagnostics: Diagnostic[], fragment: string) => {
  const found = diagnostics.find(d => d.message.includes(fragment))
  if (found === undefined) {
    throw new Error(`no diagnostic containing '${fragment}'`)
  }
  return found
}

beforeEach(() => {
  // a fresh root per test is also a fresh analyzed project (state is per root)
  root = mkdtempSync(join(tmpdir(), 'nubond-validator-'))
  cpSync(FIXTURE, root, { recursive: true })
  logs = []
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 1. Severity mapping and code frames
// ---------------------------------------------------------------------------
describe('Diagnostics', () => {
  test('reports a member missing on the class as a warning with a 1-based code frame', async () => {
    const { errors, warnings } = await run([file('src/pages/main/main.html')])

    // it may be assigned at runtime, so it must not fail the build
    expect(errors.some(d => d.message.includes("'missing' does not exist"))).toBe(false)

    const missing = findOne(inFile(warnings, 'main.html'), "'missing' does not exist")
    expect(missing.origin).toBe('@nubond/parcel-validator-template')
    expect(frameOf(missing).language).toBe('html')
    // <p nb-value="this.missing"></p> — line 4, `this.missing` at columns 14..25
    expect(highlightOf(missing)).toEqual({ start: { line: 4, column: 14 }, end: { line: 4, column: 25 } })
  })

  test('includes the template source in the code frame', async () => {
    const { errors } = await run([file('src/pages/main/main.html')])
    expect(frameOf(errors[0]).code).toBe(readFileSync(file('src/pages/main/main.html'), 'utf-8'))
  })

  test("reports a broken expression (',' between nb-class entries) as an error with the ';' hint", async () => {
    const { errors } = await run([file('src/pages/main/main.html')])

    const classError = findOne(inFile(errors, 'main.html'), 'does not compile')
    expect(classError.message).toContain("separated by ';', not ','")
    expect(highlightOf(classError).start).toEqual({ line: 5, column: 15 })
  })

  test('reports informational checks as warnings, never errors', async () => {
    const { errors, warnings } = await run([file('src/pages/main/main.html')])

    expect(inFile(warnings, 'main.html').some(d => d.message.includes('No @Aspect named'))).toBe(true)
    expect(errors.some(d => d.message.includes('No @Aspect named'))).toBe(false)
  })

  test('escapes markdown in messages', async () => {
    writeFileSync(file('src/pages/main/main.html'), '<p nb-valeu="this.flag"></p>\n')
    const { warnings } = await run([file('src/pages/main/main.html')])

    // an unknown nb-* name is a warning: custom nb-* attributes are supported
    const unknown = findOne(warnings, 'Unknown')
    expect(unknown.message).toContain('nb-\\*')
  })

  test('fails nothing for a template whose only findings depend on runtime state', async () => {
    writeFileSync(file('src/pages/main/main.html'), '<p nb-value="this.dynamic.value"></p><div nb-container="@Elsewhere"></div>\n')
    const { errors, warnings } = await run([file('src/pages/main/main.html')])

    expect(inFile(errors, 'main.html')).toEqual([])
    expect(inFile(warnings, 'main.html')).toHaveLength(2)
  })

  test('reports nothing for a clean template', async () => {
    const { errors, warnings } = await run([file('src/index.html')])
    expect(inFile(errors, 'index.html')).toEqual([])
    expect(inFile(warnings, 'index.html')).toEqual([])
  })

  test('keeps positions right in a file saved with a BOM', async () => {
    writeFileSync(file('src/pages/main/main.html'), '\uFEFF<p nb-value="this.flag +"></p>\n')
    const { errors } = await run([file('src/pages/main/main.html')])

    expect(highlightOf(errors[0])).toEqual({ start: { line: 1, column: 14 }, end: { line: 1, column: 24 } })
    expect(frameOf(errors[0]).code?.startsWith('\uFEFF')).toBe(false)
  })

  test('validates W3C (data-nb-) attributes too', async () => {
    writeFileSync(file('src/pages/main/main.html'), '<p data-nb-value="this.missing"></p><p data-nb-if="this.flag +"></p>\n')
    const { errors, warnings } = await run([file('src/pages/main/main.html')])
    expect(warnings.some(d => d.message.includes("'missing' does not exist"))).toBe(true)
    expect(errors.some(d => d.message.includes('does not compile'))).toBe(true)
  })
})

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

    const { errors, warnings } = await run([file('src/index.ts'), file('src/index.html'), file('src/pages/main/main.html')])
    expect(inFile(errors, 'broken.html')).toEqual([])
    expect(inFile(warnings, 'broken.html')).toEqual([])
    expect(inFile(errors, 'main.html').length).toBeGreaterThan(0)
  })

  test('still counts entities registered outside the build (the analysis covers the whole project)', async () => {
    mkdirSync(file('shared'), { recursive: true })
    writeFileSync(file('shared', 'tooltip.ts'), '@Aspect()\nexport class Tooltip {}\n')

    const { warnings } = await run([file('src/pages/main/main.html')])
    expect(warnings.some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(false)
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
    const first = await run([file('src/pages/main/main.html')])
    expect(first.warnings.some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(true)

    writeFileSync(file('src/tooltip.ts'), '@Aspect()\nexport class Tooltip {}\n')

    const second = await run([file('src/tooltip.ts')])
    expect(second.warnings.some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(false)
  })

  test('routes analyzer failures to the verbose log, not the console', async () => {
    await run([file('src/pages/main/main.html')])
    expect(logs.filter(l => l.level === 'warn' || l.level === 'error')).toEqual([])
  })
})
