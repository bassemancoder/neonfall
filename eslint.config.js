import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** Non-determinism is the one thing that would silently break replays and lockstep netcode. */
const noNonDeterminism = [
  {
    selector: "MemberExpression[object.name='Math'][property.name='random']",
    message: 'Math.random() breaks determinism. Use the seeded RNG from engine/rng.',
  },
  {
    selector: "MemberExpression[object.name='Date'][property.name='now']",
    message: 'Date.now() breaks determinism. The engine measures time in ticks.',
  },
  {
    selector: "NewExpression[callee.name='Date']",
    message: 'new Date() breaks determinism. The engine measures time in ticks.',
  },
  {
    selector: "MemberExpression[object.name='performance'][property.name='now']",
    message: 'performance.now() breaks determinism. The engine measures time in ticks.',
  },
];

const canvasTypePattern =
  '^(CanvasRenderingContext2D|OffscreenCanvas|OffscreenCanvasRenderingContext2D|ImageBitmap|ImageData|Path2D|CanvasGradient|CanvasPattern)$';

export default tseslint.config(
  // test-results holds Playwright output, including trace copies of bundled JavaScript that an
  // interrupted run can leave behind; linting it would fail every later lint run.
  { ignores: ['**/dist', '**/dev-dist', '**/node_modules', '**/coverage', 'test-results', '.canary'] },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: globals.browser,
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },

  // The engine, the simulation aggregates and the host must stay pure and deterministic.
  // clock.ts is the single sanctioned reader of wall time.
  {
    files: ['packages/core/src/**/*.ts'],
    ignores: ['packages/core/src/host/clock.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...noNonDeterminism],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react-dom', 'zustand', '@/*'],
              message:
                'The core package must not depend on UI, rendering, or input. It also runs on the server.',
            },
          ],
        },
      ],
    },
  },

  // The pure rules layer may not reach up into the simulation aggregates.
  {
    files: ['packages/core/src/engine/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/game', '**/game/*', '**/bot', '**/bot/*', '**/host', '**/host/*'],
              message: 'The engine holds the pure rules and must not depend on outer layers.',
            },
          ],
        },
      ],
    },
  },

  // Layer order inside core: engine -> game -> bot -> host. A bot is only ever a source of
  // input, so nothing below it may reach in, and it may not reach the loop that drives it.
  {
    files: ['packages/core/src/game/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/bot', '**/bot/*', '**/host', '**/host/*'],
              message: 'The simulation aggregates must not depend on bots or the host loop.',
            },
          ],
        },
      ],
    },
  },

  {
    files: ['packages/core/src/bot/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/host', '**/host/*'],
              message: 'A bot produces input. The host decides when to ask for it.',
            },
          ],
        },
      ],
    },
  },

  // Canvas specifics may not leak outside the Canvas2D backend, so the renderer stays swappable.
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    ignores: ['packages/web/src/render/canvas2d/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: `TSTypeReference > Identifier[name=/${canvasTypePattern}/]`,
          message:
            'Canvas-specific types are confined to src/render/canvas2d/. Keep the Renderer interface backend-agnostic.',
        },
        {
          selector: `NewExpression > Identifier[name=/${canvasTypePattern}/]`,
          message: 'Canvas-specific constructors are confined to src/render/canvas2d/.',
        },
      ],
    },
  },

  // Only the renderer factory may know which backend exists.
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    ignores: ['packages/web/src/render/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/render/canvas2d/*', '@/render/NullRenderer'],
              message: 'Import the Renderer interface and createRenderer() instead of a backend.',
            },
          ],
        },
      ],
    },
  },

  // PlayField is the single place the game is wired up. A screen that drives the
  // controller itself would silently miss touch input, which is how online play once
  // shipped with no controls on a phone.
  {
    files: ['packages/web/src/app/screens/**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/session/MatchSession'],
              message: 'Screens compose <PlayField>, which owns the match session and input.',
            },
            {
              group: ['**/touch/useTouchControls'],
              message: 'Touch input belongs to <PlayField> so every screen gets it.',
            },
          ],
        },
      ],
    },
  },

  {
    files: ['*.config.{js,ts}', 'packages/*/vite.config.ts', 'scripts/**/*.{js,mjs}', 'packages/contract/scripts/**/*.mjs'],
    languageOptions: { globals: globals.node },
  },

  // The contract is the leaf every side depends on, so it may not reach back into any of them.
  {
    files: ['packages/contract/**/*.{ts,mjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@neonfall/core', '@neonfall/core/*', '@neonfall/web', '@neonfall/server', '@/*', '**/core/src/**', '**/web/src/**', '**/server/src/**'],
              message: 'The contract package is a leaf: specs and generated code only.',
            },
          ],
        },
      ],
    },
  },

  // Strict (leak-detecting) validators compile at runtime, which the production CSP forbids.
  // A separate rule name, so the layer rules above keep their own no-restricted-imports.
  {
    files: ['packages/*/src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts', '**/*.test.tsx', 'packages/contract/src/testing.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@neonfall/contract/testing'],
              message: 'Only tests may use the strict runtime-compiled validators.',
            },
          ],
        },
      ],
    },
  },

  {
    files: ['packages/server/src/**/*.ts'],
    languageOptions: { globals: globals.node },
  },

  {
    files: ['packages/web/public/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
);
