import { defineConfig } from 'eslint/config';
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';
import nextTypescript from 'eslint-config-next/typescript';

export default defineConfig([
  {
    extends: [...nextCoreWebVitals, ...nextTypescript],
  },
  {
    // react-hooks v6 rules new in eslint-config-next 16. The codebase predates
    // them (65 findings at upgrade time) — surfaced as warnings until they are
    // burned down, so `lint` keeps gating on the same things it did on Next 15.
    rules: {
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/refs': 'warn',
      'react-hooks/purity': 'warn',
    },
  },
  {
    // .open-next/.wrangler: Cloudflare Workers build output and local state.
    ignores: ['.next/**', '.open-next/**', '.wrangler/**', 'node_modules/**', 'public/sw.js'],
  },
]);
