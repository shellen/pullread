// ABOUTME: Tests that frontmatter values survive a write and read for any text
// ABOUTME: Covers generateMarkdown with every reader, older files, the browser copy, and filenames

import { oneLine, quoteValue, decodeValue, parseFrontmatterFields } from './frontmatter';
import { generateMarkdown, generateFilename, ArticleData } from './writer';
import { readFileSync } from 'fs';
import { join } from 'path';

jest.mock('./tts', () => ({}));
jest.mock('./summarizer', () => ({}));
jest.mock('./autotagger', () => ({}));
jest.mock('./extractor', () => ({ fetchAndExtract: jest.fn() }));

import { parseFrontmatter } from './viewer';

// Text that broke or changed the old frontmatter: line breaks, quotes, backslashes,
// a line that ends the frontmatter, a line that looks like another key, YAML syntax.
const HARD_STRINGS = [
  'Plain title',
  'He said "hello"',
  'Paths like C:\\',
  'C:\\Users\\name and \\"quoted\\"',
  'Line one\nurl: https://evil.example',
  'Before\n---\nafter',
  'Windows\r\nline end',
  'Tab\there',
  'key: value # not a comment',
  '- not a list',
  '[not, an, array]',
  'Ünïcödé — “curly” ✓',
  'Line\u2028separator',
  '  padded  ',
  '\\n is two characters',
];

function article(overrides: Partial<ArticleData>): ArticleData {
  return {
    title: 'Title',
    url: 'https://example.com/a',
    bookmarkedAt: '2026-12-18T10:00:00Z',
    domain: 'example.com',
    content: '# Body',
    ...overrides,
  };
}

describe('quoteValue and decodeValue', () => {
  test.each(HARD_STRINGS)('round-trips %j', (s) => {
    const quoted = quoteValue(s);
    expect(quoted).not.toMatch(/[\n\r\u2028\u2029]/);
    expect(decodeValue(quoted)).toBe(s);
  });

  test('unquoted values come back unchanged', () => {
    expect(decodeValue(' https://example.com/a?b="c" ')).toBe('https://example.com/a?b="c"');
    expect(decodeValue('["a", "b"]')).toBe('["a", "b"]');
  });
});

describe('oneLine', () => {
  test('collapses line breaks and control characters to single spaces', () => {
    expect(oneLine('a\r\n\tb\u2028c  d ')).toBe('a b c d');
  });
});

describe('generateMarkdown with the readers', () => {
  test.each(HARD_STRINGS)('title %j survives viewer, review and research readers', (title) => {
    const md = generateMarkdown(article({ title }));
    const expected = oneLine(title);

    const viewerMeta = parseFrontmatter(md);
    expect(viewerMeta.title).toBe(expected);
    expect(viewerMeta.url).toBe('https://example.com/a');
    expect(viewerMeta.domain).toBe('example.com');

    expect(parseFrontmatterFields(md)!.title).toBe(expected);
  });

  test('excerpt and annotation keep their line breaks', () => {
    const md = generateMarkdown(article({
      excerpt: 'First line\nSecond "line"\\',
      annotation: 'Note\n---\nmore',
    }));
    const meta = parseFrontmatter(md);
    expect(meta.excerpt).toBe('First line\nSecond "line"\\');
    expect(meta.annotation).toBe('Note\n---\nmore');
  });

  test('unquoted fields cannot add keys or end the frontmatter', () => {
    const md = generateMarkdown(article({
      url: 'https://example.com/a\nsource: forged',
      domain: 'example.com\n---',
      feed: 'Feed\ntitle: forged',
      author: 'Author\nurl: forged',
    }));
    const meta = parseFrontmatter(md);
    expect(meta.title).toBe('Title');
    expect(meta.source).toBeUndefined();
    expect(meta.url).toBe('https://example.com/a source: forged');
    expect(meta.domain).toBe('example.com ---');
    expect(meta.feed).toBe('Feed title: forged');
    expect(meta.author).toBe('Author url: forged');
    expect(md.split('\n').filter(l => l === '---')).toHaveLength(2);
  });

  test('categories stay a JSON array the readers can parse', () => {
    const categories = ['Tech', 'Say "hi"', 'Back\\slash', 'Two\nlines'];
    const meta = parseFrontmatter(generateMarkdown(article({ categories })));
    expect(JSON.parse(meta.categories)).toEqual(['Tech', 'Say "hi"', 'Back\\slash', 'Two lines']);
  });
});

describe('files written before this change', () => {
  // The old writer escaped only `"` and left backslashes and line breaks alone.
  test.each([
    ['title: "He said \\"hello\\""', 'He said "hello"'],
    ['title: "Paths like C:\\"', 'Paths like C:\\'],
    ['title: "Regex \\d+ and \\w"', 'Regex \\d+ and \\w'],
    ['title: Unquoted title', 'Unquoted title'],
  ])('%s reads as before', (line, expected) => {
    const meta = parseFrontmatter(`---\n${line}\nurl: https://example.com\n---\nBody`);
    expect(meta.title).toBe(expected);
  });
});

describe('browser viewer copy (viewer/02-utils.js)', () => {
  const code = readFileSync(join(__dirname, '..', 'viewer', '02-utils.js'), 'utf8');
  const browser = new Function(code + '\nreturn { decodeFrontmatterValue, yamlQuote, parseFrontmatter };')();

  test.each(HARD_STRINGS)('decodes the server encoding of %j the same way', (s) => {
    expect(browser.decodeFrontmatterValue(quoteValue(s))).toBe(decodeValue(quoteValue(s)));
  });

  test.each(HARD_STRINGS)('yamlQuote matches quoteValue(oneLine()) for %j', (s) => {
    expect(browser.yamlQuote(s)).toBe(quoteValue(oneLine(s)));
  });

  test('parses a generated article like the server does', () => {
    const md = generateMarkdown(article({ title: 'Line one\nurl: https://evil.example' }));
    expect(browser.parseFrontmatter(md).meta.title).toBe('Line one url: https://evil.example');
    expect(browser.parseFrontmatter(md).meta.url).toBe('https://example.com/a');
  });
});

describe('generateFilename', () => {
  test.each([...HARD_STRINGS, '', '!!!', 'x'.repeat(200), '[Private] Secret', 'Straße'])(
    'is short, safe and ends in .md for %j',
    (title) => {
      const name = generateFilename(title, '2026-12-18T10:00:00Z');
      expect(name.length).toBeLessThanOrEqual(70);
      expect(name).toMatch(/^2026-12-18-[a-z0-9-]*\.md$/);
    },
  );
});
