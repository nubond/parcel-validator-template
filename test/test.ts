import { describe, test, expect } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'

import { useFixtureProject, file, run, inFile, frameOf, highlightOf, findOne, writeContainer, fixMainError } from './helpers'

useFixtureProject()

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

  test('logs informational checks at the info level with a code frame, never as warnings or errors', async () => {
    fixMainError()
    const { errors, warnings, infos } = await run([file('src/pages/main/main.html')])

    const aspect = findOne(inFile(infos, 'main.html'), "No @Aspect named 'tooltip'")
    expect(aspect.origin).toBe('@nubond/parcel-validator-template')
    expect(frameOf(aspect).language).toBe('html')
    expect(frameOf(aspect).code).toBe(readFileSync(file('src/pages/main/main.html'), 'utf-8'))

    expect(warnings.some(d => d.message.includes('No @Aspect named'))).toBe(false)
    expect(errors.some(d => d.message.includes('No @Aspect named'))).toBe(false)
  })

  test('logs every info of a run in one batch', async () => {
    fixMainError()
    const other = writeContainer('Other', '<div nb-aspect:two></div>\n')
    const { infos, infoCalls } = await run([file('src/pages/main/main.html'), other])

    expect(infoCalls).toBe(1)
    expect(inFile(infos, 'main.html').some(d => d.message.includes("No @Aspect named 'tooltip'"))).toBe(true)
    expect(inFile(infos, 'Other.html').some(d => d.message.includes("No @Aspect named 'two'"))).toBe(true)
  })

  test('holds infos back while the run has errors (Parcel drops the warnings then too)', async () => {
    const other = writeContainer('Other', '<div nb-aspect:two></div>\n')
    const { errors, infoCalls } = await run([file('src/pages/main/main.html'), other])

    expect(inFile(errors, 'main.html')).toHaveLength(1)
    // not even the infos of a template without errors
    expect(infoCalls).toBe(0)
  })

  test('logs held-back infos once the errors are fixed', async () => {
    const failing = await run([file('src/pages/main/main.html')])
    expect(failing.infoCalls).toBe(0)

    fixMainError()
    const fixed = await run([file('src/pages/main/main.html')])
    expect(fixed.errors).toEqual([])
    expect(findOne(inFile(fixed.infos, 'main.html'), "No @Aspect named 'tooltip'")).toBeDefined()
  })

  test('logs nothing at the info level when a run has no infos', async () => {
    const { infoCalls } = await run([file('src/index.html')])
    expect(infoCalls).toBe(0)
  })

  test('keeps Information out of the validator result, which Parcel turns into warnings', async () => {
    writeFileSync(file('src/pages/main/main.html'), '<p nb-event:myEvent="this.flag = true"></p>\n')
    const { errors, warnings, infos } = await run([file('src/pages/main/main.html')])

    // a camelCase event name is lowercased by the browser: an Information hint
    expect(findOne(infos, 'lowercased by the browser').message).toContain("'myevent'")
    expect(inFile(warnings, 'main.html')).toEqual([])
    expect(inFile(errors, 'main.html')).toEqual([])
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
    const { errors, warnings, infos } = await run([file('src/pages/main/main.html')])

    expect(inFile(errors, 'main.html')).toEqual([])
    expect(inFile(warnings, 'main.html')).toHaveLength(1)
    expect(findOne(inFile(infos, 'main.html'), "No @Container named 'Elsewhere'")).toBeDefined()
  })

  test('reports nothing for a clean template', async () => {
    const { errors, warnings, infos } = await run([file('src/index.html')])
    expect(inFile(errors, 'index.html')).toEqual([])
    expect(inFile(warnings, 'index.html')).toEqual([])
    expect(inFile(infos, 'index.html')).toEqual([])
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
