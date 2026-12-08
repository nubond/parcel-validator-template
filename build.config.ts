import { defineBuildConfig } from 'unbuild'

// The template checks come from @nubond/language-core (shared with the nuBond
// VS Code extension); as a dependency it stays external to this bundle.
export default defineBuildConfig({
  rollup: {
    emitCJS: true,
  },
  rootDir: './lib',
  outDir: '../dist/src',
  entries: ['index.ts'],
  // package.json's main/module are written relative to dist/ (the published
  // manifest is dist/package.json, as in the other satellite packages), so
  // unbuild's "Potential missing package.json files" check always warns.
  failOnWarn: false,
})
