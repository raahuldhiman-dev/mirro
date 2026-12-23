import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'e2e/**'] }, // e2e scripts run inside a browser page (window/document globals)
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { globals: globals.node } },
  {
    rules: {
      // Security gate: no dynamic code execution.
      'no-eval': 'error',
      'no-implied-eval': 'error',
    },
  },
);
