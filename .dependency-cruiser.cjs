/** How the packages may depend on each other. Run with `pnpm lint:deps`. */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'core-stands-alone',
      comment: 'The core is shared by every adapter, so it imports none of them, nor the terminal pane.',
      severity: 'error',
      from: { path: '^packages/core/' },
      to: { path: '^(adapters|packages/tui)/' },
    },
    {
      name: 'adapters-stay-apart',
      comment: 'An adapter reaches another agent only through the session files, never by importing it.',
      severity: 'error',
      from: { path: '^adapters/([^/]+)/' },
      to: { path: '^adapters/', pathNot: '^adapters/$1/' },
    },
    {
      name: 'claude-code-is-self-contained',
      comment:
        'An installed Claude Code mod cannot import from outside its folder (it carries a copy of the core in hooks/tree.ts).',
      severity: 'error',
      from: { path: '^adapters/claude-code/' },
      to: { path: '^(packages|adapters/(?!claude-code/))', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'no-unresolvable',
      comment:
        "Except modules the host agent provides at run time: Claude Code's API, and OpenCode's Solid and OpenTUI.",
      severity: 'error',
      from: {},
      to: { couldNotResolve: true, pathNot: '^(claude-code|solid-js$|@opentui/)' },
    },
    {
      name: 'no-undeclared-deps',
      comment: "Import only packages listed in the importing package's package.json.",
      severity: 'error',
      from: { path: '^(packages|adapters)/' },
      to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
    },
    {
      name: 'no-dev-deps-in-src',
      comment: 'Code that ships uses only runtime dependencies; dev ones are for tests.',
      severity: 'error',
      from: { path: '^(packages|adapters)/[^/]+/src/' },
      to: { dependencyTypes: ['npm-dev'], dependencyTypesNot: ['npm-peer', 'type-only'] },
    },
    {
      name: 'no-orphans',
      severity: 'warn',
      from: { orphan: true, pathNot: ['\\.d\\.ts$', '(^|/)tsconfig\\.json$', '\\.test\\.tsx?$'] },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: ['(^|/)\\.claude-plugin/types/', '^packages/task-pane/dist/'] },
    tsPreCompilationDeps: true,
    combinedDependencies: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      extensions: ['.ts', '.tsx', '.js', '.d.ts'],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
}
