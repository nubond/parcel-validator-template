<h1 align="center">A <a href="https://github.com/parcel-bundler/parcel">Parcel</a> template validator for <a href="https://github.com/nubond/nubond">nuBond</a></h1>

<p align="center">
  <strong>Checks every nuBond HTML template against its TypeScript class at build time — the same rules the nuBond VS Code extension shows as squiggles.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@nubond/parcel-validator-template"><img alt="npm" src="https://img.shields.io/npm/v/@nubond/parcel-validator-template.svg"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/npm/l/nubond.svg"></a>
  <img alt="coverage" src="https://img.shields.io/badge/coverage-97%25-brightgreen.svg">
  <img alt="Made in Ukraine" src="https://img.shields.io/badge/Made_in-Ukraine-FFD800.svg?labelColor=0056B9">
</p>

## What it does

A template mistake in nuBond usually fails quietly: the runtime logs a console error, or nothing at all, and the binding stays dead. This plugin finds those mistakes while Parcel builds:

```
🚨 Build failed.

@nubond/parcel-validator-template: Expression 'this.flag, big: !this.flag' does not compile (SyntaxError: Unexpected
token ':') — the runtime logs "expression … compilation error" and the binding is dead. 'nb-class' entries are separated
 by ';', not ','.
  src/pages/main/main.html:3:15
    2 | <p nb-value="this.title"></p>
  > 3 | <p nb-class="{active: this.flag, big: !this.flag}"></p>
  >   |               ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
```

It reports:

- binding shapes the runtime rejects or silently ignores (a `:suffix` on a handler that takes none, a missing `:name`, an empty value, `%` outside `nb-container`, a broken `nb-event` debounce, an invalid `nb-var` name or `nb-repeat` prefix, a second `nb-repeat` or `nb-default`, …), and unknown `nb-*` attributes
- members used in expressions that the template's class does not have — a member the template creates itself (`this._dragIndex = index` in an `nb-event` handler) counts as existing
- expressions the runtime cannot compile — checked by compiling them exactly the way nuBond does, `{{ }}` interpolations included — and expressions that only compile as a list of statements, so the binding never gets a value
- malformed `nb-class` / `nb-style` entries: `,` instead of `;`, camelCase style names (`backgroundColor` is silently ignored, `background-color` works), duplicate class keys, keys naming a class written in the element's `class` attribute, quoted keys (`{'is-on': x}` toggles a class named `'is-on'`, quotes included)
- bare names no scope provides: a repeat parameter outside its `nb-repeat`, an `nb-event` / `nb-bound` parameter elsewhere (`nativeElement` in `nb-value`), a camelCase `nb-repeat` prefix or `nb-var` name the browser has lowercased (`fillChoiceItem` while `nb-repeat:fillChoice` provides `fillchoiceItem`) and, as a warning, any other name that is no transformer or browser global
- `nb-bound` reading a repeat's item: it runs once per element, and `nb-repeat` reuses its rows, so it never sees a later item
- `nb-var` evaluation order, `nb-case` / `nb-default` outside `nb-switch`, colliding `nb-event` / `nb-in` handlers, inputs nothing consumes
- `nb-container="@Name"`, `nb-aspect:name` and `nb-template="@name"` naming a container, aspect or `$Template` that no class in the project registers

Findings come in three levels, the same ones the VS Code extension shows:

- **Errors** mean the template itself is broken, and nothing at runtime can fix it. Examples: an expression that does not compile, a malformed binding, two handlers that collide. `parcel build` exits with a non-zero code, and the dev server shows the error instead of the app.
- **Warnings** mean the template may still work as intended. Examples: a member missing on the class (it may be assigned dynamically, or reached through an untyped object), or an unknown `nb-*` attribute (nuBond keeps custom `nb-*` attributes as plain attributes, so it is likely, but not certainly, a typo). Warnings are printed and never fail the build.
- **Infos** are hints. Examples: a container, aspect or template that no class in the project registers (a library may register it), a camelCase event name or `nb-repeat` prefix the browser lowercases, an `nb-var` read before it is evaluated, or a `#` value in an `nb-repeat` row. Parcel's validator results have only errors and warnings, so infos go to Parcel's log at the info level. The CLI prints them like warnings, with the code frame, in blue. They never fail the build. To hide them, see [Configuration](#configuration).

When a build has errors, Parcel prints only the errors and drops the warnings. The plugin holds infos back the same way, and prints them once the errors are fixed.

## Installation

> If you scaffolded your project from [`npm create nubond`](https://github.com/nubond/create-nubond), this plugin is already wired up — no need to do anything.

1. Install the package:

```bash
npm install --save-dev @nubond/parcel-validator-template
```

2. Add a `validators` section to the `.parcelrc` of your project:

```json
{
  "extends": "@parcel/config-default",
  "validators": {
    "*.{ts,html,htm,xhtml}": ["@nubond/parcel-validator-template"]
  }
}
```

> Keep `ts` in the pattern. When you change a class, Parcel then runs the validator, and the plugin checks the class's template again.

## Configuration

By default the plugin reports all three levels. To report less, set `logLevel` in the `nubond` block of your `package.json`. It is the same block that enables the VS Code extension:

```json
{
  "nubond": {
    "languageService": true,
    "templateValidator": {
      "logLevel": "warn"
    }
  }
}
```

| `logLevel` | Reported |
|---|---|
| `"info"` (default) | errors, warnings and infos |
| `"warn"` | errors and warnings |
| `"error"` | errors only |

- Errors are always reported, so a broken template still fails the build. They cannot be turned off.
- The plugin reads the `package.json` nearest each template, up to the project root. In a monorepo, each app's own `package.json` applies. A nearer `package.json` without the setting gets the default. It does not inherit the setting from one further up.
- Any other value, or a `package.json` that cannot be read, logs a warning, and the default applies.
- The setting is read on every run, so a change applies from the next validation on.
- Parcel's own `--log-level` still applies on top of it: `--log-level warn` hides infos whatever this setting says.

## How it works

- At its first run, the plugin analyzes all TypeScript files under the project root with the TypeScript language service. It skips `node_modules`, `dist`, `.git` and `.parcel-cache`. Every class decorated with `@Container`, `@Component` or `@AppRoot` is linked to its template.
- Each later run re-analyzes only the TypeScript files that Parcel rebuilt.
- Each run checks the templates that belong to the build: every HTML file Parcel has passed to it (including one imported for `$Template`), and the template of every class whose TypeScript file Parcel has passed. A template that no build includes, such as a test fixture or a second app in the same folder, is never checked. Its classes still count, though, so a container or aspect registered there is known.
- Parcel keeps no validator results between builds, so each run checks all of these templates again, and a broken template keeps failing the build until you fix it.
- Parcel only passes the files it rebuilt. After a cold build, every template of the build is known. A run that starts from Parcel's cache knows only the files rebuilt since then.
- Files in `node_modules` are never checked.
- `{{ … }}` in a template is checked as an `nb-value` expression, the way [`@nubond/posthtml-value-interpolation`](https://github.com/nubond/posthtml-value-interpolation) turns it into one. The `npm create nubond` projects set that plugin up. Without it, `{{ … }}` is plain text, and the findings for it do not apply.
- If any file registers a `$Template` under a computed name, for example in a loop over an icon map, the plugin cannot know every template name, so it does not check `nb-template` names.

### Watch mode

Parcel runs validators after it writes the bundles. In `parcel build`, an error fails the build with a non-zero exit code. In `parcel` / `parcel serve`, the dev server shows Parcel's build-error page instead of the app until you fix the template. Warnings and infos are only printed, in both modes. Parcel prints the same warnings again only when a rebuild brings a new one, and the plugin treats infos the same way.

## Relationship to the VS Code extension

The checks are not a copy. They live in [`@nubond/language-core`](https://www.npmjs.com/package/@nubond/language-core), which the [nuBond VS Code extension](https://github.com/nubond/vscode-extension) uses too. The editor and the build therefore always report the same problems with the same messages.

## Requirements

- Node.js 18 or later.
- Parcel 2.16.4 or later.
- Any TypeScript version in your project: the analysis brings its own TypeScript 5 (through `@nubond/language-core`). TypeScript 7 no longer ships the compiler API that the analysis needs.

## License

[MIT](LICENSE) © Dmytro Tomayly
