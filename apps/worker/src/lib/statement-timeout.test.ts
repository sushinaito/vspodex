import { expect, it } from 'vitest';
import { statementTimeoutMs } from './statement-timeout';

it.each([['1min', 60000], ['60000', 60000], ['60000ms', 60000], ['60s', 60000],
  ['2min', 120000], ['0', 0], [undefined, null], ['invalid', null]] as const)(
  'interprets backend SHOW value %s as %s milliseconds', (value, ms) => {
    expect(statementTimeoutMs(value)).toBe(ms);
  },
);
