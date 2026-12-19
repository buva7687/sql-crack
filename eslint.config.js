const js = require('@eslint/js');
const ts = require('@typescript-eslint/eslint-plugin');
const globals = require('globals');
const { defineConfig } = require('eslint/config');

const localPlugin = {
    rules: {
        'no-wall-clock-timing': require('./scripts/eslint/noWallClockTiming'),
        'no-inline-event-handlers': require('./scripts/eslint/noInlineEventHandlers'),
        'no-posix-path-split': require('./scripts/eslint/noPosixPathSplit'),
        'no-regex-comment-strip': require('./scripts/eslint/noRegexCommentStrip'),
        'no-new-source-text-tests': require('./scripts/eslint/noNewSourceTextTests'),
    },
};

module.exports = defineConfig(
    { ignores: ['out/**', 'dist/**', '**/*.d.ts'] },
    {
        files: ['src/**/*.ts', 'tests/**/*.ts'],
        extends: [js.configs.recommended, ts.configs['flat/recommended']],
        languageOptions: {
            ecmaVersion: 2020,
            globals: { ...globals.browser, ...globals.node },
        },
        rules: {
            "@typescript-eslint/naming-convention": [
                "warn",
                {
                    "selector": "default",
                    "format": [
                        "camelCase"
                    ]
                },
                {
                    "selector": "variable",
                    "format": [
                        "camelCase",
                        "UPPER_CASE",
                        "PascalCase"
                    ]
                },
                {
                    "selector": "parameter",
                    "format": [
                        "camelCase"
                    ],
                    "leadingUnderscore": "allow"
                },
                {
                    "selector": "classProperty",
                    "modifiers": [
                        "private",
                        "readonly"
                    ],
                    "format": [
                        "camelCase",
                        "UPPER_CASE"
                    ],
                    "leadingUnderscore": "allow"
                },
                {
                    "selector": "classProperty",
                    "modifiers": [
                        "readonly"
                    ],
                    "format": [
                        "camelCase",
                        "UPPER_CASE"
                    ],
                    "leadingUnderscore": "allow"
                },
                {
                    "selector": "classProperty",
                    "format": [
                        "camelCase"
                    ],
                    "leadingUnderscore": "allow"
                },
                {
                    "selector": "classMethod",
                    "format": [
                        "camelCase"
                    ],
                    "leadingUnderscore": "allow"
                },
                {
                    "selector": "typeLike",
                    "format": [
                        "PascalCase"
                    ]
                },
                {
                    "selector": "objectLiteralProperty",
                    "format": null
                },
                {
                    "selector": "typeProperty",
                    "format": null
                },
                {
                    "selector": "import",
                    "format": [
                        "camelCase",
                        "PascalCase"
                    ]
                }
            ],
            "curly": "warn",
            "eqeqeq": "warn",
            "no-throw-literal": "warn",
            "semi": [
                "warn",
                "always"
            ],
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-unused-vars": "off",
            "@typescript-eslint/no-var-requires": "off",
            "@typescript-eslint/ban-types": "off",
            "@typescript-eslint/prefer-as-const": "off",
            "no-useless-escape": "off",
            "no-misleading-character-class": "off",
            "no-irregular-whitespace": "off",
            "no-constant-condition": "off",
            "@typescript-eslint/no-require-imports": "off",
            "@typescript-eslint/no-unused-expressions": [
                "error",
                {
                    "allowShortCircuit": true,
                    "allowTernary": true
                }
            ]
        },
    },
    {
        files: ['src/**/*.ts'],
        plugins: { local: localPlugin },
        rules: {
            'local/no-inline-event-handlers': 'error',
            'local/no-posix-path-split': 'error',
            'local/no-regex-comment-strip': 'error',
        },
    },
    {
        files: ['tests/**/*.ts'],
        languageOptions: { globals: globals.jest },
        plugins: { local: localPlugin },
        rules: {
            'local/no-new-source-text-tests': 'error',
        },
    },
    {
        // Wall-clock budgets belong only in the perf gate (npm run test:perf);
        // see scripts/eslint/noWallClockTiming.js. The extension-host tests use
        // Date.now() only for polling deadlines.
        files: ['tests/**/*.ts'],
        ignores: [
            'tests/benchmark/**',
            'tests/webview/perfBaseline.test.ts',
            'tests/helpers/workBounds.ts',
            'tests/extension-host/**',
        ],
        plugins: { local: localPlugin },
        rules: {
            'local/no-wall-clock-timing': 'error',
        },
    },
);
