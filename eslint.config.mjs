// @ts-check
import js from '@eslint/js';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import nodePlugin from 'eslint-plugin-n';
import unusedImports from 'eslint-plugin-unused-imports';
import tseslint from 'typescript-eslint';

const esmCjsInteropRestrictedSyntaxSelectors = [
  {
    selector:
      "ImportDeclaration[source.value='ipaddr.js'][importKind!='type'] > ImportNamespaceSpecifier",
    message:
      "Do not use `import * as ipaddr from 'ipaddr.js'`. Use `import ipaddr from 'ipaddr.js'` instead.",
  },
  {
    selector:
      "ImportDeclaration[source.value='ipaddr.js'][importKind!='type'] > ImportSpecifier[importKind!='type']",
    message:
      "Do not use named imports from 'ipaddr.js'. Use `import ipaddr from 'ipaddr.js'` instead.",
  },
  {
    selector:
      "ImportDeclaration[source.value='jsonwebtoken'][importKind!='type'] > ImportNamespaceSpecifier",
    message:
      "Do not use `import * as jwt from 'jsonwebtoken'`. Use `import jwt from 'jsonwebtoken'` instead.",
  },
  {
    selector:
      "ImportDeclaration[source.value='jsonwebtoken'][importKind!='type'] > ImportSpecifier[importKind!='type']",
    message:
      "Do not use value named imports from 'jsonwebtoken'. Use `import jwt from 'jsonwebtoken'` instead.",
  },
];

export default [
  {
    ignores: ['eslint.config.mjs', 'dist/**', 'node_modules/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  eslintPluginPrettierRecommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.node, ...globals.jest },
      sourceType: 'module',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      n: nodePlugin,
      'unused-imports': unusedImports,
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true },
      ],
      'unused-imports/no-unused-imports': 'error',
      'unused-imports/no-unused-vars': [
        'error',
        {
          vars: 'all',
          varsIgnorePattern: '^_',
          args: 'after-used',
          argsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'n/prefer-node-protocol': 'error',
      'prettier/prettier': ['error', { endOfLine: 'auto' }],
      'no-console': 'error',
      'no-restricted-syntax': [
        'error',
        ...esmCjsInteropRestrictedSyntaxSelectors,
      ],
    },
  },
];
