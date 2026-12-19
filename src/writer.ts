// ABOUTME: Generates markdown files with YAML frontmatter and enforces filesystem write boundaries
// ABOUTME: Handles filename slugification, content formatting, and path validation

import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, statSync, renameSync, unlinkSync } from 'fs';
import { join, dirname, basename, extname, resolve, sep } from 'path';
import { homedir } from 'os';
import { Enclosure } from './feed';
import { oneLine, quoteValue } from './frontmatter';

const ALLOWED_WRITE_DIRS: string[] = [
  resolve(join(homedir(), '.config', 'pullread'))
];

export function setOutputPath(path: string): void {
  const resolved = resolve(path.replace(/^~/, homedir()));
  if (!ALLOWED_WRITE_DIRS.includes(resolved)) {
    ALLOWED_WRITE_DIRS.push(resolved);
  }
}

export function assertWritablePath(targetPath: string): void {
  const resolved = resolve(targetPath);
  const allowed = ALLOWED_WRITE_DIRS.some(dir =>
    resolved === dir || resolved.startsWith(dir + sep)
  );
  if (!allowed) {
    throw new Error('Write blocked: path is outside allowed directories');
  }
}

/** Reset allowed dirs to just the config dir. For testing only. */
export function resetWriteGuard(): void {
  ALLOWED_WRITE_DIRS.length = 0;
  ALLOWED_WRITE_DIRS.push(resolve(join(homedir(), '.config', 'pullread')));
}

export interface ArticleData {
  title: string;
  url: string;
  bookmarkedAt: string;
  domain: string;
  content: string;
  feed?: string;
  annotation?: string;
  enclosure?: Enclosure;
  videoEnclosure?: Enclosure;
  author?: string;
  excerpt?: string;
  thumbnail?: string;
  favicon?: string;
  lang?: string;
  categories?: string[];
  source?: string;
  commentsUrl?: string;
  commentCount?: number;
}

export function generateFilename(title: string, bookmarkedAt: string): string {
  const date = bookmarkedAt.slice(0, 10);

  let slug = title
    .replace(/^\[Private\]\s*/i, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00df/g, 'ss')
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);

  const filename = `${date}-${slug}.md`;

  return filename.length > 70
    ? filename.slice(0, 67) + '.md'
    : filename;
}

export function generateMarkdown(data: ArticleData): string {
  // Every value is either quoted with escapes or forced onto one line, so text
  // from a feed or a page can't end its line or the frontmatter early.
  const q = (s: string) => quoteValue(oneLine(s));
  const raw = (s: string | number) => oneLine(String(s));

  let frontmatter = `---
title: ${q(data.title)}
url: ${raw(data.url)}
bookmarked: ${raw(data.bookmarkedAt)}
published: ${raw(data.bookmarkedAt)}
domain: ${raw(data.domain)}`;

  if (data.feed) {
    frontmatter += `\nfeed: ${raw(data.feed)}`;
  }

  if (data.lang) {
    frontmatter += `\nlang: ${raw(data.lang)}`;
  }

  if (data.categories && data.categories.length > 0) {
    frontmatter += `\ncategories: [${data.categories.map(q).join(', ')}]`;
  }

  if (data.author) {
    frontmatter += `\nauthor: ${q(data.author)}`;
  }

  if (data.excerpt) {
    frontmatter += `\nexcerpt: ${quoteValue(data.excerpt)}`;
  }

  if (data.thumbnail) {
    frontmatter += `\nimage: ${raw(data.thumbnail)}`;
  }

  if (data.favicon) {
    frontmatter += `\nfavicon: ${raw(data.favicon)}`;
  }

  if (data.annotation) {
    frontmatter += `\nannotation: ${quoteValue(data.annotation)}`;
  }

  if (data.enclosure) {
    frontmatter += `\nenclosure_url: ${raw(data.enclosure.url)}`;
    frontmatter += `\nenclosure_type: ${raw(data.enclosure.type)}`;
    if (data.enclosure.duration) {
      frontmatter += `\nenclosure_duration: ${q(String(data.enclosure.duration))}`;
    }
  }

  if (data.videoEnclosure) {
    frontmatter += `\nvideo_enclosure_url: ${raw(data.videoEnclosure.url)}`;
    frontmatter += `\nvideo_enclosure_type: ${raw(data.videoEnclosure.type)}`;
  }

  if (data.commentsUrl) {
    frontmatter += `\ncomments_url: ${raw(data.commentsUrl)}`;
  }

  if (data.commentCount != null) {
    frontmatter += `\ncomment_count: ${raw(data.commentCount)}`;
  }

  if (data.source) {
    frontmatter += `\nsource: ${raw(data.source)}`;
  }

  frontmatter += '\n---';

  return `${frontmatter}

${data.content}
`;
}

const DATE_PREFIX_RE = /^(\d{4})-(\d{2})-\d{2}-.+\.md$/;

/** Derive YYYY/MM/filename from a date-prefixed filename. Non-dated files pass through unchanged. */
export function fileSubpath(filename: string): string {
  const m = filename.match(DATE_PREFIX_RE);
  if (!m) return filename;
  return `${m[1]}/${m[2]}/${filename}`;
}

/** Resolve a bare filename to its full path, checking dated subfolder first, then flat. */
export function resolveFilePath(outputPath: string, filename: string): string {
  const subpath = fileSubpath(filename);
  const datedPath = join(outputPath, subpath);
  if (subpath !== filename && existsSync(datedPath)) return datedPath;

  const flatPath = join(outputPath, filename);
  if (existsSync(flatPath)) return flatPath;

  // Default to dated location for new files, or flat for non-dated
  return datedPath;
}

/** Recursively list all .md files, skipping favicons/ and notebooks/ directories. */
export function listMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const SKIP = new Set(['favicons', 'notebooks']);

  function walk(current: string) {
    let entries: string[];
    try { entries = readdirSync(current); } catch { return; }
    for (const name of entries) {
      if (SKIP.has(name)) continue;
      const full = join(current, name);
      try {
        const stat = statSync(full);
        if (stat.isDirectory()) {
          walk(full);
        } else if (stat.isFile() && extname(name) === '.md') {
          results.push(full);
        }
      } catch { continue; }
    }
  }

  walk(dir);

  // Deduplicate: when the same basename exists in root and a dated subfolder,
  // keep only the subfolder version (the root copy is a stale migration leftover)
  const seen = new Map<string, string>();
  for (const fullPath of results) {
    const base = basename(fullPath);
    const existing = seen.get(base);
    if (!existing) {
      seen.set(base, fullPath);
    } else {
      // Prefer the deeper (dated subfolder) path
      const existingDepth = existing.split(sep).length;
      const currentDepth = fullPath.split(sep).length;
      if (currentDepth > existingDepth) {
        seen.set(base, fullPath);
      }
    }
  }
  return Array.from(seen.values());
}

/** Recursively list all .epub files, skipping favicons/ and notebooks/ directories. */
export function listEpubFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const SKIP = new Set(['favicons', 'notebooks']);

  function walk(current: string) {
    let entries: string[];
    try { entries = readdirSync(current); } catch { return; }
    for (const name of entries) {
      if (SKIP.has(name)) continue;
      const full = join(current, name);
      try {
        const stat = statSync(full);
        if (stat.isDirectory()) {
          walk(full);
        } else if (stat.isFile() && extname(name) === '.epub') {
          results.push(full);
        }
      } catch { continue; }
    }
  }

  walk(dir);
  return results;
}

export function writeArticle(outputPath: string, data: ArticleData): string {
  let filename = generateFilename(data.title, data.bookmarkedAt);
  let fullPath = join(outputPath, fileSubpath(filename));

  // Avoid overwriting an existing file with a different URL
  for (let i = 2; i <= 99 && existsSync(fullPath); i++) {
    filename = filename.replace(/(-\d+)?\.md$/, `-${i}.md`);
    fullPath = join(outputPath, fileSubpath(filename));
  }

  const dir = dirname(fullPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const markdown = generateMarkdown(data);
  writeFileSync(fullPath, markdown, 'utf-8');

  // Download favicon in background (non-blocking)
  if (data.domain) {
    downloadFavicon(data.domain, outputPath).catch(() => {});
  }

  return filename;
}

/** Move dated .md files from root to YYYY/MM/ subfolders. Returns count of files moved. */
export function migrateToDateFolders(outputPath: string): number {
  if (!existsSync(outputPath)) return 0;
  let moved = 0;
  let entries: string[];
  try { entries = readdirSync(outputPath); } catch { return 0; }

  for (const name of entries) {
    if (extname(name) !== '.md') continue;
    const m = name.match(DATE_PREFIX_RE);
    if (!m) continue;

    const src = join(outputPath, name);
    try { if (!statSync(src).isFile()) continue; } catch { continue; }

    const destDir = join(outputPath, m[1], m[2]);
    const dest = join(destDir, name);
    if (existsSync(dest)) {
      unlinkSync(src);
      moved++;
      continue;
    }

    if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
    renameSync(src, dest);
    moved++;
  }
  return moved;
}

export interface Notebook {
  id: string;
  title: string;
  content?: string;
  notes?: Array<{ id: string; content: string; sourceArticle?: string; createdAt: string; updatedAt: string }>;
  sources?: string[];
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

/** Export a notebook as markdown to outputPath/notebooks/{slug}.md */
export function exportNotebook(outputPath: string, notebook: Notebook): string {
  const dir = join(outputPath, 'notebooks');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  // Clean up any stale export files from previous title
  const slugify = (s: string) => s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00df/g, 'ss')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

  // Use "notebook" as the canonical filename for the single shared notebook
  const slug = 'notebook';
  const filename = `${slug}.md`;

  // Remove old file if title-based slug differs
  const oldSlug = slugify(notebook.title || notebook.id);
  if (oldSlug !== slug) {
    const oldPath = join(dir, `${oldSlug}.md`);
    try { if (existsSync(oldPath)) unlinkSync(oldPath); } catch {}
  }

  const tags = (notebook.tags && notebook.tags.length > 0)
    ? `\ntags: [${notebook.tags.map(t => `"${t}"`).join(', ')}]`
    : '';

  let body = '';
  if (notebook.notes && notebook.notes.length > 0) {
    for (const note of notebook.notes) {
      if (!note.content || !note.content.trim()) continue;
      body += note.content.trim() + '\n\n---\n\n';
    }
  }
  if (notebook.content) {
    body += notebook.content + '\n';
  }
  if (notebook.sources && notebook.sources.length > 0) {
    body += '\n## Sources\n\n';
    for (const src of notebook.sources) {
      body += `- ${src}\n`;
    }
  }

  const md = `---
title: "Notebook"
created: ${notebook.createdAt}
updated: ${notebook.updatedAt}${tags}
---

${body}`;

  writeFileSync(join(dir, filename), md, 'utf-8');
  return filename;
}

/** Remove an exported notebook markdown file */
export function removeExportedNotebook(outputPath: string, notebook: Notebook): void {
  const dir = join(outputPath, 'notebooks');
  // Remove canonical file
  const filepath = join(dir, 'notebook.md');
  try { if (existsSync(filepath)) unlinkSync(filepath); } catch {}
  // Also remove any stale title-based file
  const oldSlug = (notebook.title || notebook.id)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00df/g, 'ss')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  if (oldSlug !== 'notebook') {
    const oldPath = join(dir, `${oldSlug}.md`);
    try { if (existsSync(oldPath)) unlinkSync(oldPath); } catch {}
  }
}

/** Download a site's favicon and save it locally for privacy */
export async function downloadFavicon(domain: string, outputPath: string): Promise<void> {
  const faviconDir = join(outputPath, 'favicons');
  const faviconPath = join(faviconDir, domain + '.png');
  if (existsSync(faviconPath)) return;

  if (!existsSync(faviconDir)) {
    mkdirSync(faviconDir, { recursive: true });
  }

  // Try the site's own /favicon.ico first, then fall back to Google's service.
  // If the domain has a subdomain (e.g. feeds.npr.org), also try the root domain.
  const sources = [
    `https://${domain}/favicon.ico`,
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`,
  ];

  const parts = domain.split('.');
  const rootDomain = parts.length > 2 ? parts.slice(-2).join('.') : null;
  if (rootDomain) {
    sources.push(
      `https://${rootDomain}/favicon.ico`,
      `https://www.google.com/s2/favicons?domain=${encodeURIComponent(rootDomain)}&sz=32`,
    );
  }

  for (const url of sources) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'PullRead/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type') || '';
      // Skip HTML error pages served as favicon
      if (contentType.includes('text/html')) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 10) continue;
      writeFileSync(faviconPath, buf);
      return;
    } catch {
      continue;
    }
  }
}

/** Check if an article's markdown content qualifies for repair (short body, has url, not feed-sourced, not already attempted). */
export function needsRepair(content: string): boolean {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!fmMatch) return false;

  const meta: Record<string, string> = {};
  for (const line of fmMatch[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      meta[key] = val;
    }
  }

  if (!meta.url) return false;
  if (meta.source === 'feed') return false;
  if (meta.repairAttempted === 'true') return false;

  const body = fmMatch[2];
  return body.trim().length < 200;
}

/** Batch-mark all short extracted articles as repairAttempted so the repair loop skips them. */
export function markShortExtractedArticles(outputPath: string): number {
  const files = listMarkdownFiles(outputPath);
  let marked = 0;
  for (const filePath of files) {
    const content = readFileSync(filePath, 'utf-8');
    if (content.includes('repairAttempted:')) continue;
    if (!needsRepair(content)) continue;
    markRepairAttempted(filePath);
    marked++;
  }
  return marked;
}

/** Add repairAttempted: true to an article's YAML frontmatter. */
export function markRepairAttempted(filePath: string): void {
  assertWritablePath(filePath);
  const content = readFileSync(filePath, 'utf-8');
  if (content.includes('repairAttempted:')) return;
  const updated = content.replace(/\n---\n/, '\nrepairAttempted: true\n---\n');
  writeFileSync(filePath, updated, 'utf-8');
}
