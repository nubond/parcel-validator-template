import { beforeEach, afterEach } from 'vitest'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Diagnostic } from '@parcel/diagnostic'

import validator from '../lib/index'

// The checks themselves are covered by @nubond/language-core's specs — these
// suites cover the Parcel side: asset selection, project analysis, severity
// mapping, code frames, the log level.
//
// Every test gets a fresh project root, and the plugin keeps each root's
// TypeScript LanguageService for the process lifetime (Parcel has one root per
// process). Vitest runs each test file in its own worker, so keep a file to a
// couple of dozen tests: a few dozen roots in one worker exhaust the heap.

const FIXTURE = join(__dirname, 'fixtures', 'project')

type ValidateAll = (opts: object) => Promise<Array<{ warnings: Diagnostic[], errors: Diagnostic[] } | null | undefined>>

// Parcel reads a plugin's options from this symbol (@parcel/plugin's PluginAPI)
const validateAll = (validator as unknown as Record<symbol, { validateAll: ValidateAll }>)[Symbol.for('parcel-plugin-config')].validateAll

export let root: string
/** One entry per logger call; a call may carry several diagnostics (Parcel accepts an array). */
export let logs: Array<{ level: string, diagnostics: Diagnostic[] }>

/** Copies the fixture project into a fresh root before each test of the calling file. */
export function useFixtureProject(): void {
  beforeEach(() => {
    // a fresh root per test is also a fresh analyzed project (state is per root)
    root = mkdtempSync(join(tmpdir(), 'nubond-validator-'))
    cpSync(FIXTURE, root, { recursive: true })
    logs = []
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })
}

export const file = (...segments: string[]) => join(root, ...segments)

export const asset = (filePath: string, isSource = true) => ({
  filePath,
  isSource,
  getCode: async () => readFileSync(filePath, 'utf-8'),
})

const record = (level: string) => (d: Diagnostic | Diagnostic[]) =>
  logs.push({ level, diagnostics: Array.isArray(d) ? d : [d] })

const logger = {
  verbose: record('verbose'),
  info: record('info'),
  log: record('log'),
  warn: record('warn'),
  error: record('error'),
}

export async function run(assetPaths: string[], extraAssets: object[] = []) {
  const firstLog = logs.length
  const results = await validateAll({
    assets: [...assetPaths.map(p => asset(p)), ...extraAssets],
    options: { projectRoot: root },
    logger,
    resolveConfigWithPath: async () => null,
    tracer: {},
  })
  const infoCalls = logs.slice(firstLog).filter(l => l.level === 'info')

  return {
    errors: results.flatMap(r => r?.errors ?? []),
    warnings: results.flatMap(r => r?.warnings ?? []),
    infos: infoCalls.flatMap(l => l.diagnostics),
    infoCalls: infoCalls.length,
  }
}

/** Diagnostics logged (not returned) at a level, across the whole test. */
export const logged = (level: string) => logs.filter(l => l.level === level).flatMap(l => l.diagnostics)

export const inFile = (diagnostics: Diagnostic[], name: string) =>
  diagnostics.filter(d => d.codeFrames?.[0]?.filePath?.endsWith(name))

export const frameOf = (d: Diagnostic) => {
  const frame = d.codeFrames?.[0]
  if (frame === undefined) {
    throw new Error(`no code frame: ${d.message}`)
  }
  return frame
}

export const highlightOf = (d: Diagnostic) => frameOf(d).codeHighlights[0]

export const findOne = (diagnostics: Diagnostic[], fragment: string) => {
  const found = diagnostics.find(d => d.message.includes(fragment))
  if (found === undefined) {
    throw new Error(`no diagnostic containing '${fragment}'`)
  }
  return found
}

/**
 * The fixture's main.html holds one error (',' between nb-class entries), one
 * warning ('missing') and one info (aspect 'tooltip'). Infos are held back
 * while a run has errors (Parcel drops the warnings then too), so a test that
 * reads infos — or asserts their absence — fixes the error first.
 */
export const fixMainError = () => {
  const main = file('src/pages/main/main.html')
  const html = readFileSync(main, 'utf-8')
  const fixed = html.replace('{active: this.flag, big: !this.flag}', '{active: this.flag; big: !this.flag}')
  if (fixed === html) {
    throw new Error('main.html no longer holds the expected nb-class error')
  }
  writeFileSync(main, fixed)
}

// the entity-name checks need the template's class, so a hint goes in a container's template
export const writeContainer = (name: string, html: string) => {
  writeFileSync(file('src', `${name}.ts`), `import html from './${name}.html';\n@Container(html)\nexport class ${name} {}\n`)
  writeFileSync(file('src', `${name}.html`), html)
  return file('src', `${name}.html`)
}
