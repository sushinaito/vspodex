/** PostgreSQL JSONB-to-text snapshot for one selected cue field. Preserve numeric
 * tokens instead of passing them through IEEE754; object keys use JSONB order. */
export function subtitleJsonbText(raw: string | null): string {
  if (raw == null || raw === 'null') return '';
  if (raw.startsWith('"')) return JSON.parse(raw) as string;
  let at = 0;
  const utf8 = new TextEncoder();
  function number(token: string): string {
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
    if (!match) throw Error('Invalid subtitle JSON numeric token');
    const [, sign, whole = '', fraction = '', exponent = '0'] = match;
    const power = Number(exponent), digits = whole + fraction, point = whole.length + power;
    if (!Number.isSafeInteger(power) || Math.abs(power) > 131072) throw Error('Subtitle JSON numeric exponent exceeds PostgreSQL range');
    const integer = (point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0')).replace(/^0+(?=\d)/, '');
    const decimals = point < digits.length ? (point < 0 ? '0'.repeat(-point) : '') + digits.slice(Math.max(0, point)) : '';
    return (sign && /[1-9]/.test(digits) ? '-' : '') + integer + (decimals ? '.' + decimals : '');
  }
  function string(): string {
    const start = at++;
    while (at < raw!.length) { const c = raw![at++]; if (c === '\\') at++; else if (c === '"') return JSON.parse(raw!.slice(start, at)) as string; }
    throw Error('Invalid subtitle JSON string');
  }
  function space() { while (/\s/.test(raw![at] ?? '') && at < raw!.length) at++; }
  function value(): string {
    space();
    if (raw![at] === '"') return JSON.stringify(string());
    if (raw![at] === '[') {
      at++; space(); const values: string[] = [];
      if (raw![at] !== ']') for (;;) { values.push(value()); space(); if (raw![at] !== ',') break; at++; }
      if (raw![at++] !== ']') throw Error('Invalid subtitle JSON array');
      return '[' + values.join(', ') + ']';
    }
    if (raw![at] === '{') {
      at++; space(); const values = new Map<string, string>();
      if (raw![at] !== '}') for (;;) { space(); const key = string(); space(); if (raw![at++] !== ':') throw Error('Invalid subtitle JSON object'); values.set(key, value()); space(); if (raw![at] !== ',') break; at++; }
      if (raw![at++] !== '}') throw Error('Invalid subtitle JSON object');
      const keys = [...values.keys()].map(key => ({ key, bytes: utf8.encode(key) })).sort((a, b) => a.bytes.length - b.bytes.length || a.bytes.reduce((n, byte, i) => n || byte - b.bytes[i]!, 0));
      return '{' + keys.map(({ key }) => JSON.stringify(key) + ': ' + values.get(key)).join(', ') + '}';
    }
    const start = at; while (at < raw!.length && !/[\s,\]}]/.test(raw![at]!)) at++;
    const token = raw!.slice(start, at);
    return ['true', 'false', 'null'].includes(token) ? token : number(token);
  }
  const result = value(); space(); if (at !== raw.length) throw Error('Invalid subtitle JSON text'); return result;
}
