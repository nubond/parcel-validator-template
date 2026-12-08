/**
 * index.ts
 * Parcel validator for nuBond templates. Every HTML template is checked with
 * the same rules the nuBond VS Code extension shows as squiggles: unknown
 * nb-* attributes, members missing on the template's class, expressions the
 * runtime cannot compile, malformed nb-class / nb-style entries, handler
 * collisions and the other runtime traps (see template-diagnostics.ts).
 *
 * A dedicated-thread validator (`validateAll`, Parcel's stateful form): one
 * TypeScript LanguageService + analyzer per project root lives for the whole
 * Parcel process, so a watch-mode rebuild re-analyzes only the TS files that
 * changed. Only a broken template is a Parcel error (fails `parcel build`
 * and blocks the dev server): an expression that does not compile, a
 * malformed binding. Whatever runtime state could still satisfy — a member
 * missing on the class, a name a library may register — is a warning.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { extname, join, resolve } from 'node:path';

import { Validator } from '@parcel/plugin';
import { escapeMarkdown } from '@parcel/diagnostic';

import type { Diagnostic } from '@parcel/diagnostic';
import type { Asset, PluginLogger, ValidateResult } from '@parcel/types';

import {
    DecoratorAnalyzer, WorkspaceLanguageService,
    parseTemplate, computeTemplateDiagnostics, TemplateDiagnosticSeverity,
    buildLineIndex, offsetToLineChar,
    setLogger, resetLogger,
} from '@nubond/language-core';

import type { TemplateDiagnostic, LineIndex } from '@nubond/language-core';

const ORIGIN = '@nubond/parcel-validator-template';

const TEMPLATE_EXTENSIONS: ReadonlySet<string> = new Set(['.html', '.htm', '.xhtml']);

/**
 * Directories never scanned for TypeScript sources — the extension's initial
 * scan skips the same ones (plus Parcel's own cache).
 */
const EXCLUDED_DIRECTORIES: ReadonlySet<string> = new Set(['node_modules', 'dist', '.git', '.parcel-cache']);

interface ProjectState {
    languageService: WorkspaceLanguageService;
    analyzer: DecoratorAnalyzer;
    /** Templates Parcel has handed us so far, by `pathKey` (value: the path as Parcel gave it). */
    templates: Map<string, string>;
    /** TypeScript files Parcel has handed us so far, by `pathKey` — the build's classes. */
    typeScriptFiles: Map<string, string>;
}

/** One analyzed project per Parcel project root, kept for the process lifetime. */
const projects = new Map<string, ProjectState>();

const isTemplateFile = (filePath: string): boolean => TEMPLATE_EXTENSIONS.has(extname(filePath).toLowerCase());

const isTypeScriptFile = (filePath: string): boolean => filePath.endsWith('.ts') && !filePath.endsWith('.d.ts');

/** Windows and macOS file systems are case-insensitive: one file, one key. */
const FOLD_PATH_CASE = (process.platform === 'win32') || (process.platform === 'darwin');

const pathKey = (filePath: string): string => FOLD_PATH_CASE ? resolve(filePath).toLowerCase() : resolve(filePath);

function findTypeScriptFiles(directory: string, result: string[] = []): string[] {
    let entries: Dirent[];
    try {
        entries = readdirSync(directory, { withFileTypes: true });
    } catch {
        return result;  // unreadable directory: analyze what we can
    }

    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (!EXCLUDED_DIRECTORIES.has(entry.name)) {
                findTypeScriptFiles(join(directory, entry.name), result);
            }
        } else if (entry.isFile() && isTypeScriptFile(entry.name)) {
            result.push(join(directory, entry.name));
        }
    }

    return result;
}

/**
 * Analyze the whole project up front. Parcel hands a validator only the
 * assets it (re)built in this run — after a cache hit that may be a single
 * file — but a template is checked against its class, which can be anywhere.
 */
function createProjectState(projectRoot: string): ProjectState {
    const state: ProjectState = {
        languageService: new WorkspaceLanguageService(),
        analyzer: new DecoratorAnalyzer(),
        templates: new Map<string, string>(),
        typeScriptFiles: new Map<string, string>(),
    };

    state.languageService.initialize(findTypeScriptFiles(projectRoot));
    for (const languageService of state.languageService.getAllLanguageServices()) {
        state.analyzer.analyzeWithLanguageService(languageService);
    }

    return state;
}

/** Parcel code-frame location: 1-based line and column. */
function toLocation(lineIndex: LineIndex, offset: number): { line: number; column: number } {
    const position = offsetToLineChar(lineIndex, offset);
    return { line: position.line + 1, column: position.character + 1 };
}

function toParcelDiagnostic(filePath: string, code: string, lineIndex: LineIndex,
                            diagnostic: TemplateDiagnostic): Diagnostic {
    return {
        origin: ORIGIN,
        message: escapeMarkdown(diagnostic.message),
        codeFrames: [{
            filePath,
            code,
            language: 'html',
            codeHighlights: [{
                start: toLocation(lineIndex, diagnostic.start),
                // Parcel's highlight end is the LAST character, not one past it
                end: toLocation(lineIndex, Math.max(diagnostic.start, diagnostic.end - 1)),
            }],
        }],
    };
}

function validateTemplate(filePath: string, analyzer: DecoratorAnalyzer): ValidateResult {
    const result: ValidateResult = { warnings: [], errors: [] };

    // editors on Windows may save with a BOM, which the browser drops too
    const code = readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
    const lineIndex = buildLineIndex(code);

    for (const diagnostic of computeTemplateDiagnostics(parseTemplate(code), filePath, analyzer)) {
        if (diagnostic.severity === TemplateDiagnosticSeverity.Error) {
            result.errors.push(toParcelDiagnostic(filePath, code, lineIndex, diagnostic));
        } else {
            result.warnings.push(toParcelDiagnostic(filePath, code, lineIndex, diagnostic));
        }
    }

    return result;
}

async function validateAll(assets: ReadonlyArray<Asset>, projectRoot: string, logger: PluginLogger): Promise<Array<ValidateResult | null | undefined>> {
    const existingState = projects.get(projectRoot);
    const isNewProject = existingState === undefined;
    const state = existingState ?? createProjectState(projectRoot);
    if (isNewProject) {
        projects.set(projectRoot, state);
    }

    let hasTypeScriptChanges = false;

    for (const asset of assets) {
        // node_modules: a library's templates are its own business
        if (!asset.isSource) {
            continue;
        }

        if (isTemplateFile(asset.filePath)) {
            state.templates.set(pathKey(asset.filePath), asset.filePath);
        } else if (isTypeScriptFile(asset.filePath)) {
            state.typeScriptFiles.set(pathKey(asset.filePath), asset.filePath);
            // a new project was just analyzed from disk; later runs re-read
            // each rebuilt file (`undefined` content: from disk, like Parcel)
            if (!isNewProject) {
                state.languageService.setFile(asset.filePath, undefined);
                hasTypeScriptChanges = true;
            }
        }
    }

    if (hasTypeScriptChanges) {
        for (const languageService of state.languageService.getAllLanguageServices()) {
            state.analyzer.analyzeWithLanguageService(languageService);
        }
    }

    // Every template of the build seen so far, on every run: Parcel keeps no
    // validator results between builds, and a template's diagnostics also
    // change when only its class changed — re-reporting them keeps a broken
    // template failing the build until it is fixed. "Of the build" = Parcel
    // passed the template, or the class it belongs to; the analysis above
    // covers the whole project (entities may be registered anywhere), but a
    // template no build includes — a test fixture, another app — is never
    // validated.
    const templates = new Map(state.templates);
    for (const [typeScriptKey, typeScriptFile] of state.typeScriptFiles) {
        if (!existsSync(typeScriptFile)) {
            state.typeScriptFiles.delete(typeScriptKey);  // deleted while watching
            continue;
        }
        for (const association of state.analyzer.getAssociationsForTs(typeScriptFile)) {
            if (association.htmlFilePath !== undefined) {
                templates.set(pathKey(association.htmlFilePath), resolve(association.htmlFilePath));
            }
        }
    }

    const results: Array<ValidateResult | null | undefined> = [];

    for (const [templateKey, template] of templates) {
        if (!existsSync(template)) {
            state.templates.delete(templateKey);  // deleted while watching
            continue;
        }

        try {
            results.push(validateTemplate(template, state.analyzer));
        } catch (err) {
            // one broken file must not hide the diagnostics of every other one
            logger.warn({
                origin: ORIGIN,
                message: escapeMarkdown(`${template} could not be validated: ${err instanceof Error ? err.message : String(err)}`),
            });
        }
    }

    return results;
}

export default new Validator({
    async validateAll({ assets, options, logger }) {
        // the shared core reports swallowed analyzer failures through this hook
        setLogger(message => logger.verbose({ origin: ORIGIN, message: escapeMarkdown(message) }));
        try {
            return await validateAll(assets, options.projectRoot, logger);
        } finally {
            resetLogger();
        }
    },
});
