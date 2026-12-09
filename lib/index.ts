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
 * missing on the class — is a warning. A hint (a name a library may
 * register, a browser-lowercased name) is an info: a validator result has no
 * third severity, so those go to the plugin logger at the info level, which
 * the CLI reporter prints like a warning, code frame included, in blue —
 * and held back, like Parcel's warnings, while the run has errors.
 *
 * `"nubond": { "templateValidator": { "logLevel": … } }` in the package.json
 * nearest a template sets the least severe level reported for it: `info`
 * (default), `warn` or `error`. Errors are always reported — they block.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';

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
    /** Messages of the infos logged so far (see `logInfos`). */
    loggedInfoMessages: Set<string>;
}

/** A validator result plus the infos, which Parcel's `ValidateResult` has no place for. */
interface TemplateValidation {
    result: ValidateResult;
    infos: Diagnostic[];
}

/** One analyzed project per Parcel project root, kept for the process lifetime. */
const projects = new Map<string, ProjectState>();

const isTemplateFile = (filePath: string): boolean => TEMPLATE_EXTENSIONS.has(extname(filePath).toLowerCase());

const isTypeScriptFile = (filePath: string): boolean => filePath.endsWith('.ts') && !filePath.endsWith('.d.ts');

/** Windows and macOS file systems are case-insensitive: one file, one key. */
const FOLD_PATH_CASE = (process.platform === 'win32') || (process.platform === 'darwin');

const pathKey = (filePath: string): string => FOLD_PATH_CASE ? resolve(filePath).toLowerCase() : resolve(filePath);

/** The least severe level reported, named like Parcel's own `--log-level` values. */
type LogLevel = 'error' | 'warn' | 'info';

const LOG_LEVELS: ReadonlyArray<string> = ['error', 'warn', 'info'];

const DEFAULT_LOG_LEVEL: LogLevel = 'info';

const LOG_LEVEL_SETTING = 'nubond.templateValidator.logLevel';

/**
 * The package.json nearest a directory, searched up to the project root —
 * Parcel's project root is where the lockfile is, so in a monorepo it is the
 * repository, and each app's own manifest must win.
 */
function findPackageJson(directory: string, projectRoot: string): string | undefined {
    const rootKey = pathKey(projectRoot);
    let current = resolve(directory);

    for (;;) {
        const candidate = join(current, 'package.json');
        if (existsSync(candidate)) {
            return candidate;
        }

        const parent = dirname(current);
        if (pathKey(current) === rootKey || parent === current) {
            return undefined;
        }
        current = parent;
    }
}

/** Reads `nubond.templateValidator.logLevel`; a bad manifest or value is reported and ignored. */
function readLogLevel(packageJsonPath: string, logger: PluginLogger): LogLevel {
    let manifest: unknown;
    try {
        manifest = JSON.parse(readFileSync(packageJsonPath, 'utf-8').replace(/^\uFEFF/, ''));
    } catch (err) {
        logger.warn({
            origin: ORIGIN,
            message: escapeMarkdown(`${packageJsonPath} could not be read for '${LOG_LEVEL_SETTING}', using '${DEFAULT_LOG_LEVEL}': ${err instanceof Error ? err.message : String(err)}`),
        });
        return DEFAULT_LOG_LEVEL;
    }

    // property reads on a non-object manifest / block yield undefined: the default
    const logLevel = (manifest as { nubond?: { templateValidator?: { logLevel?: unknown } } } | null)
        ?.nubond?.templateValidator?.logLevel;
    if (logLevel === undefined) {
        return DEFAULT_LOG_LEVEL;
    }
    if (typeof logLevel === 'string' && LOG_LEVELS.includes(logLevel)) {
        return logLevel as LogLevel;
    }

    logger.warn({
        origin: ORIGIN,
        message: escapeMarkdown(`${packageJsonPath}: '${LOG_LEVEL_SETTING}' must be 'error', 'warn' or 'info', not ${JSON.stringify(logLevel)} — using '${DEFAULT_LOG_LEVEL}'.`),
    });
    return DEFAULT_LOG_LEVEL;
}

/**
 * Log level per template directory for one run. Read on every run, so an
 * edit to the setting applies from the next validation on.
 */
function createLogLevelResolver(projectRoot: string, logger: PluginLogger): (templatePath: string) => LogLevel {
    const byDirectory = new Map<string, LogLevel>();
    const byPackageJson = new Map<string, LogLevel>();

    return templatePath => {
        const directory = dirname(resolve(templatePath));
        const directoryKey = pathKey(directory);
        let logLevel = byDirectory.get(directoryKey);

        if (logLevel === undefined) {
            const packageJsonPath = findPackageJson(directory, projectRoot);
            if (packageJsonPath === undefined) {
                logLevel = DEFAULT_LOG_LEVEL;
            } else {
                const packageJsonKey = pathKey(packageJsonPath);
                logLevel = byPackageJson.get(packageJsonKey);
                if (logLevel === undefined) {
                    logLevel = readLogLevel(packageJsonPath, logger);
                    byPackageJson.set(packageJsonKey, logLevel);
                }
            }
            byDirectory.set(directoryKey, logLevel);
        }

        return logLevel;
    };
}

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
        loggedInfoMessages: new Set<string>(),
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

function validateTemplate(filePath: string, analyzer: DecoratorAnalyzer): TemplateValidation {
    const result: ValidateResult = { warnings: [], errors: [] };
    const infos: Diagnostic[] = [];

    // editors on Windows may save with a BOM, which the browser drops too
    const code = readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
    const lineIndex = buildLineIndex(code);

    for (const diagnostic of computeTemplateDiagnostics(parseTemplate(code), filePath, analyzer)) {
        const parcelDiagnostic = toParcelDiagnostic(filePath, code, lineIndex, diagnostic);
        switch (diagnostic.severity) {
            case TemplateDiagnosticSeverity.Error:
                result.errors.push(parcelDiagnostic);
                break;
            case TemplateDiagnosticSeverity.Information:
                infos.push(parcelDiagnostic);
                break;
            default:
                result.warnings.push(parcelDiagnostic);
                break;
        }
    }

    return { result, infos };
}

/**
 * Every run re-reports every template of the build, so in watch mode the same
 * infos come back on each rebuild. The CLI reporter prints a warning batch
 * again only when it holds a message it has not printed yet; infos get the
 * same rule here, so both severities repeat (or stay quiet) alike.
 */
function logInfos(infos: Diagnostic[], state: ProjectState, logger: PluginLogger): void {
    if (!infos.some(info => !state.loggedInfoMessages.has(info.message))) {
        return;
    }

    logger.info(infos);
    for (const info of infos) {
        state.loggedInfoMessages.add(info.message);
    }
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
    const infos: Diagnostic[] = [];
    const logLevelOf = createLogLevelResolver(projectRoot, logger);

    for (const [templateKey, template] of templates) {
        if (!existsSync(template)) {
            state.templates.delete(templateKey);  // deleted while watching
            continue;
        }

        try {
            const validation = validateTemplate(template, state.analyzer);
            const logLevel = logLevelOf(template);
            results.push(logLevel === 'error' ? { errors: validation.result.errors, warnings: [] } : validation.result);
            if (logLevel === 'info') {
                infos.push(...validation.infos);
            }
        } catch (err) {
            // one broken file must not hide the diagnostics of every other one
            logger.warn({
                origin: ORIGIN,
                message: escapeMarkdown(`${template} could not be validated: ${err instanceof Error ? err.message : String(err)}`),
            });
        }
    }

    // Parcel throws on errors before it logs the warnings, so a failing run
    // shows errors only — infos logged here would outrank the hidden
    // warnings. Held back unmarked, they appear once the errors are fixed.
    if (!results.some(result => (result?.errors.length ?? 0) > 0)) {
        logInfos(infos, state, logger);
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
