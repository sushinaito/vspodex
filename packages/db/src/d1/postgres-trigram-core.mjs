// Shared pure matcher used by Worker runtime and offline imports.
export function createPostgresTrigramMatcher(POSTGRES_LOWER_PAIRS,POSTGRES_WORD_RANGES) {
const lowerMap = new Map(POSTGRES_LOWER_PAIRS);
const utf8 = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? value >>> 1 ^ 3988292384 : value >>> 1;
  return value >>> 0;
});
function assertPostgresMatchText(value) {
  if (typeof value !== "string" || value.length > 65536) throw new Error("Matcher text bound exceeded");
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) throw new Error("NUL in matcher text");
    if (code >= 55296 && code <= 56319) {
      const next = value.charCodeAt(++i);
      if (!(next >= 56320 && next <= 57343)) throw new Error("Invalid Unicode in matcher text");
    } else if (code >= 56320 && code <= 57343) throw new Error("Invalid Unicode in matcher text");
  }
  if (utf8.encode(value).length > 65536) throw new Error("Matcher text bound exceeded");
}
function postgresIsAlnum(code) {
  let lo = 0, hi = POSTGRES_WORD_RANGES.length - 1;
  while (lo <= hi) {
    const mid = lo + hi >>> 1, range = POSTGRES_WORD_RANGES[mid];
    if (code < range[0]) hi = mid - 1;
    else if (code > range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}
function postgresLower(value) {
  assertPostgresMatchText(value);
  return Array.from(value, (c) => String.fromCodePoint(lowerMap.get(c.codePointAt(0)) ?? c.codePointAt(0))).join("");
}
function compact(chars) {
  const bytes = utf8.encode(chars);
  if (bytes.length === 3) return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  let crc = 4294967295;
  for (const byte of bytes) crc = (crcTable[(crc >>> 24 ^ byte) & 255] ^ crc << 8) >>> 0;
  crc = (crc ^ 4294967295) >>> 0;
  return [crc & 255, crc >>> 8 & 255, crc >>> 16 & 255].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function postgresTrigrams(value) {
  assertPostgresMatchText(value);
  const result = /* @__PURE__ */ new Set();
  let word = [];
  const finish = () => {
    if (!word.length) return;
    const padded = [" ", " ", ...word, " "];
    for (let i = 0; i < padded.length - 2; i++) result.add(compact(padded.slice(i, i + 3).join("")));
    word = [];
  };
  for (const char of value) {
    const code = char.codePointAt(0);
    if (postgresIsAlnum(code)) word.push(String.fromCodePoint(lowerMap.get(code) ?? code));
    else finish();
  }
  finish();
  return [...result].sort();
}
function postgresTrigramSimilarity(a, b) {
  if (!a.length || !b.length) return 0;
  let i = 0, j = 0, shared = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      shared++;
      i++;
      j++;
    } else if (a[i] < b[j]) i++;
    else j++;
  }
  return Math.fround(shared / (a.length + b.length - shared));
}
function postgresSimilarity(a, b) {
  return postgresTrigramSimilarity(postgresTrigrams(a), postgresTrigrams(b));
}
function postgresIlikeGlob(pattern) {
  assertPostgresMatchText(pattern);
  const variants = /* @__PURE__ */ new Map();
  for (const [upper, lower] of POSTGRES_LOWER_PAIRS) {
    const entries = variants.get(lower) ?? [lower];
    entries.push(upper);
    variants.set(lower, entries);
  }
  const literal = (char) => {
    const code = char.codePointAt(0), lower = lowerMap.get(code) ?? code, choices = variants.get(lower);
    if (choices) return "[" + choices.map((c) => String.fromCodePoint(c)).join("") + "]";
    return char === "*" ? "[*]" : char === "?" ? "[?]" : char === "[" ? "[[]" : char === "]" ? "[]]" : char;
  };
  const chars = Array.from(pattern);
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    if (char === "\\") {
      if (++i === chars.length) throw new Error("ILIKE pattern ends with an escape");
      out += literal(chars[i]);
    } else out += char === "%" ? "*" : char === "_" ? "?" : literal(char);
  }
  return out;
}

return {assertPostgresMatchText,postgresIsAlnum,postgresLower,postgresTrigrams,postgresTrigramSimilarity,postgresSimilarity,postgresIlikeGlob};
}
