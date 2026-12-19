// Reglas de calidad del código: las recomendadas de ESLint más las que evitan código muerto y errores silenciosos.
import js from '@eslint/js';
import globals from 'globals';

export default [
  {ignores: ['node_modules/', 'evidence/', 'docs/', 'deploy/', 'examples/', 'prompts/']},
  js.configs.recommended,
  {
    languageOptions: {ecmaVersion: 2025, sourceType: 'module', globals: globals.node},
    rules: {
      'no-unused-vars': ['error', {argsIgnorePattern: '^_', ignoreRestSiblings: true, caughtErrors: 'none'}],
      'no-empty': ['error', {allowEmptyCatch: false}],
      'no-var': 'error',
      'prefer-const': 'error',
      eqeqeq: ['error', 'smart'],
    },
  },
];
