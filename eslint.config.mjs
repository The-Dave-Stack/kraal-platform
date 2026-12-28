import js from '@eslint/js';
import boundaries from 'eslint-plugin-boundaries';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

const SELF_PACKAGE_IMPORT_PATHS = [
  {
    name: 'kraalctl',
    message:
      'Bare package self-references ("kraalctl") are forbidden in src/. Import directly from relative defining modules.',
  },
  {
    name: 'kraal-platform',
    message:
      'Bare package self-references ("kraal-platform") are forbidden in src/. Import directly from relative defining modules.',
  },
];

const SELF_PACKAGE_IMPORT_PATTERNS = [
  {
    group: ['kraalctl/*', 'kraal-platform/*'],
    message:
      'Bare package self-references ("kraalctl/*", "kraal-platform/*") are forbidden in src/. Import directly from relative defining modules.',
  },
];

const SHARED_SRC_RESTRICTED_SYNTAX = [
  {
    selector: 'ExportAllDeclaration',
    message:
      'Re-exports ("export * from ...") are forbidden. Import directly from defining modules.',
  },
  {
    selector: 'ExportNamedDeclaration[source]',
    message:
      'Re-exports ("export { ... } from ...") are forbidden. Import directly from defining modules.',
  },
  {
    selector: 'ImportExpression[source.value=/^(kraalctl|kraal-platform)(\\/|$)/]',
    message:
      'Dynamic bare package self-references ("kraalctl", "kraal-platform") are forbidden in src/.',
  },
];

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**', '.worktrees/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    plugins: {
      boundaries,
    },
    settings: {
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
        },
      },
      'boundaries/elements': [
        { type: 'hc', pattern: 'src/hc' },
        { type: 'node', pattern: 'src/node' },
        { type: 'telemetry', pattern: 'src/telemetry' },
        { type: 'cli', pattern: 'src/cli' },
        { type: 'mcp', pattern: 'src/mcp' },
        { type: 'bin', pattern: 'src/bin' },
      ],
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          policies: [
            {
              from: { element: { type: 'hc' } },
              allow: [
                { to: { element: { type: 'hc' } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'node' } },
              allow: [
                { to: { element: { types: ['node', 'hc'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'telemetry' } },
              allow: [
                { to: { element: { types: ['telemetry', 'node', 'hc'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'cli' } },
              allow: [
                { to: { element: { types: ['cli', 'telemetry', 'node', 'hc', 'mcp'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'mcp' } },
              allow: [
                { to: { element: { types: ['mcp', 'telemetry', 'node', 'hc'] } } },
                { to: { origin: 'core' } },
                { to: { origin: 'external' } },
              ],
            },
            {
              from: { element: { type: 'bin' } },
              allow: [{ to: { element: { type: 'cli' } } }, { to: { origin: 'core' } }],
            },
          ],
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [...SELF_PACKAGE_IMPORT_PATHS],
          patterns: [...SELF_PACKAGE_IMPORT_PATTERNS],
        },
      ],
      'no-restricted-syntax': ['error', ...SHARED_SRC_RESTRICTED_SYNTAX],
    },
  },
  {
    files: ['src/hc/**/*.ts', 'src/node/**/*.ts', 'src/telemetry/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...SELF_PACKAGE_IMPORT_PATHS,
            {
              name: 'commander',
              message: 'Core layers (src/hc, src/node, src/telemetry) must not import "commander".',
            },
          ],
          patterns: [
            ...SELF_PACKAGE_IMPORT_PATTERNS,
            {
              group: ['commander/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import "commander" subpaths.',
            },
            {
              group: ['@modelcontextprotocol/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import "@modelcontextprotocol/*".',
            },
            {
              group: ['../cli/*', '../cli/**', '**/cli/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import from src/cli/.',
            },
            {
              group: ['../mcp/*', '../mcp/**', '**/mcp/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import from src/mcp/.',
            },
            {
              group: ['../bin/*', '../bin/**', '**/bin/*'],
              message:
                'Core layers (src/hc, src/node, src/telemetry) must not import from src/bin/.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...SHARED_SRC_RESTRICTED_SYNTAX,
        {
          selector:
            'ImportExpression[source.value=/^(commander(\\/|$)|@modelcontextprotocol(\\/|$))/]',
          message:
            'Core layers (src/hc, src/node, src/telemetry) must not dynamically import CLI or MCP packages.',
        },
      ],
    },
  },
  {
    files: ['src/mcp/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...SELF_PACKAGE_IMPORT_PATHS,
            {
              name: 'commander',
              message: 'MCP layer (src/mcp) must not import "commander".',
            },
          ],
          patterns: [
            ...SELF_PACKAGE_IMPORT_PATTERNS,
            {
              group: ['commander/*'],
              message: 'MCP layer (src/mcp) must not import "commander" subpaths.',
            },
            {
              group: ['../cli/*', '../cli/**', '**/cli/*'],
              message: 'MCP layer (src/mcp) must not import from src/cli/.',
            },
            {
              group: ['../bin/*', '../bin/**', '**/bin/*'],
              message: 'MCP layer (src/mcp) must not import from src/bin/.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...SHARED_SRC_RESTRICTED_SYNTAX,
        {
          selector: 'ImportExpression[source.value=/^commander(\\/|$)/]',
          message: 'MCP layer (src/mcp) must not dynamically import CLI packages.',
        },
      ],
    },
  },
  {
    files: ['src/bin/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...SELF_PACKAGE_IMPORT_PATHS,
            {
              name: 'commander',
              message:
                'Bin entrypoint (src/bin) must delegate to src/cli instead of importing "commander".',
            },
          ],
          patterns: [
            ...SELF_PACKAGE_IMPORT_PATTERNS,
            {
              group: ['commander/*', '@modelcontextprotocol/*'],
              message: 'Bin entrypoint (src/bin) must not directly import CLI/MCP libraries.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...SHARED_SRC_RESTRICTED_SYNTAX,
        {
          selector:
            'ImportExpression[source.value=/^(commander(\\/|$)|@modelcontextprotocol(\\/|$))/]',
          message: 'Bin entrypoint (src/bin) must not dynamically import CLI/MCP libraries.',
        },
      ],
    },
  },
  {
    files: ['src/**/index.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Program',
          message:
            'Barrel files (src/**/index.ts) are forbidden. Import directly from defining modules.',
        },
      ],
    },
  },
  prettier,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
);
