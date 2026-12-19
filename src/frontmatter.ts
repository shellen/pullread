// ABOUTME: Encodes and decodes single frontmatter values so any text survives a write and read
// ABOUTME: Quoted values use JSON string escaping, which is also valid YAML double-quoted syntax

/**
 * Collapse line breaks and other control characters to single spaces.
 * Use it for values that must stay on one line, such as titles, authors and URLs.
 */
export function oneLine(s: string): string {
  return s
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/**
 * Quote a value for a `key: "value"` frontmatter line. Backslashes, quotes and
 * newlines are escaped, so the value can't end the line or the frontmatter early.
 * U+2028 and U+2029 are escaped too, since YAML 1.1 readers treat them as line breaks.
 */
export function quoteValue(s: string): string {
  return JSON.stringify(s).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * Decode the raw text after `key:` on a frontmatter line.
 * A `"..."` value is read with JSON string rules. Files written before quoteValue
 * existed escaped only `"`, so a value JSON can't read falls back to that older rule.
 * Unquoted values come back unchanged.
 */
export function decodeValue(raw: string): string {
  const val = raw.trim();
  if (val.length < 2 || !val.startsWith('"') || !val.endsWith('"')) return val;
  try {
    const parsed = JSON.parse(val);
    if (typeof parsed === 'string') return parsed;
  } catch {}
  return val.slice(1, -1).replace(/\\"/g, '"');
}

/** Read the `key: value` lines of a document's frontmatter. Returns null if it has none. */
export function parseFrontmatterFields(content: string): Record<string, string> | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;
  const meta: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      meta[line.slice(0, idx).trim()] = decodeValue(line.slice(idx + 1));
    }
  }
  return meta;
}
