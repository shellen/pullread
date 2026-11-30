// ABOUTME: CLI entry point for PullRead
// ABOUTME: Syncs RSS and Atom feeds to markdown files

import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'fs';
import { join, basename, dirname, resolve } from 'path';
import { homedir } from 'os';
import { fetchFeed, FeedEntry } from './feed';
import { fetchAndExtract, FetchOptions, shouldSkipUrl, isBinaryUrl, classifyFetchError, htmlToMarkdown } from './extractor';
import { writeArticle, listMarkdownFiles, resolveFilePath, setOutputPath, needsRepair, markRepairAttempted, markShortExtractedArticles } from './writer';
import { Storage } from './storage';
import { startViewer, reprocessFile, parseFrontmatter, listFiles } from './viewer';
import { summarizeText, loadLLMConfig } from './summarizer';
import { autotagBatch } from './autotagger';
import { parseBookmarksHtml, bookmarksToEntries } from './bookmarks';

// Default paths for standalone binary
const DEFAULT_CONFIG_DIR = join(homedir(), '.config', 'pullread');
const DEFAULT_DB_PATH = join(DEFAULT_CONFIG_DIR, 'pullread.db');
const DEFAULT_CONFIG_PATH = join(DEFAULT_CONFIG_DIR, 'feeds.json');

const SYNC_PROGRESS_PATH = join(DEFAULT_CONFIG_DIR, '.sync-progress');
const FEED_STATUS_PATH = join(DEFAULT_CONFIG_DIR, 'feed-status.json');

interface FeedStatus {
  ok: boolean;
  lastSync: string;
  entries?: number;
  error?: string;
}

function loadFeedStatus(): Record<string, FeedStatus> {
  if (!existsSync(FEED_STATUS_PATH)) return {};
  try {
    return JSON.parse(readFileSync(FEED_STATUS_PATH, 'utf-8'));
  } catch {
    return {};
  }
}

function saveFeedStatus(status: Record<string, FeedStatus>): void {
  try {
    writeFileSync(FEED_STATUS_PATH, JSON.stringify(status, null, 2));
  } catch {}
}

interface SyncProgress {
  status: 'syncing';
  feed: string;
  feedIndex: number;
  totalFeeds: number;
  saved: number;
  failed: number;
  startedAt: string;
  // Stamped by writeSyncProgress() on every write, so call sites don't set it.
  updatedAt?: string;
}

function writeSyncProgress(progress: SyncProgress): void {
  try {
    progress.updatedAt = new Date().toISOString();
    writeFileSync(SYNC_PROGRESS_PATH, JSON.stringify(progress));
  } catch {}
}

function clearSyncProgress(): void {
  try {
    if (existsSync(SYNC_PROGRESS_PATH)) unlinkSync(SYNC_PROGRESS_PATH);
  } catch {}
}

// Allow overriding via command line args: --config-path and --data-path
function getPaths(): { configPath: string; dbPath: string } {
  const args = process.argv;
  const configIndex = args.indexOf('--config-path');
  const dataIndex = args.indexOf('--data-path');

  const configPath = configIndex !== -1 && args[configIndex + 1]
    ? args[configIndex + 1]
    : DEFAULT_CONFIG_PATH;

  const dbPath = dataIndex !== -1 && args[dataIndex + 1]
    ? args[dataIndex + 1]
    : DEFAULT_DB_PATH;

  return { configPath, dbPath };
}

const { configPath: CONFIG_PATH, dbPath: DB_PATH } = getPaths();

interface Config {
  outputPath: string;
  feeds: { [name: string]: string };
  useBrowserCookies?: boolean;
  maxAgeDays?: number;
}

function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) {
    console.error('Error: feeds.json not found. Copy feeds.json.example to feeds.json and configure.');
    process.exit(1);
  }

  try {
    const content = readFileSync(CONFIG_PATH, 'utf-8');
    const config = JSON.parse(content);

    if (!config.outputPath) {
      console.error('Error: feeds.json missing "outputPath"');
      process.exit(1);
    }

    if (!config.feeds || Object.keys(config.feeds).length === 0) {
      console.error('Error: feeds.json missing "feeds" or no feeds configured');
      process.exit(1);
    }

    return {
      outputPath: config.outputPath.replace(/^~/, process.env.HOME || ''),
      feeds: config.feeds,
      useBrowserCookies: config.useBrowserCookies || false,
      maxAgeDays: config.maxAgeDays,
    };
  } catch (err) {
    console.error('Error: Could not parse feeds.json:', err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

/** Load config for the viewer, tolerating empty feeds for onboarding */
function loadOrBootstrapConfig(): Config {
  const configDir = dirname(CONFIG_PATH);
  const defaultOutputPath = join(homedir(), 'Documents', 'PullRead');

  if (!existsSync(CONFIG_PATH)) {
    mkdirSync(configDir, { recursive: true });
    mkdirSync(defaultOutputPath, { recursive: true });

    const defaultConfig = {
      outputPath: '~/Documents/PullRead',
      feeds: {},
    };
    writeFileSync(CONFIG_PATH, JSON.stringify(defaultConfig, null, 2));
    console.log(`First run: created ${CONFIG_PATH}`);

    return {
      outputPath: defaultOutputPath,
      feeds: {},
      useBrowserCookies: false,
    };
  }

  try {
    const content = readFileSync(CONFIG_PATH, 'utf-8');
    const config = JSON.parse(content);
    const outputPath = config.outputPath
      ? config.outputPath.replace(/^~/, process.env.HOME || '')
      : defaultOutputPath;

    return {
      outputPath,
      feeds: config.feeds || {},
      useBrowserCookies: config.useBrowserCookies || false,
      maxAgeDays: config.maxAgeDays,
    };
  } catch {
    return {
      outputPath: defaultOutputPath,
      feeds: {},
      useBrowserCookies: false,
    };
  }
}

async function syncFeed(
  feedName: string,
  feedUrl: string,
  storage: Storage,
  outputPath: string,
  retryFailed: boolean,
  fetchOptions: FetchOptions = {},
  progress?: SyncProgress,
  maxAgeDays?: number
): Promise<{ success: number; failed: number; feedError?: string }> {
  console.log(`\nSyncing ${feedName}...`);

  let entries: FeedEntry[];
  try {
    entries = await fetchFeed(feedUrl);
    console.log(`  Found ${entries.length} entries`);
  } catch (err) {
    const feedError = `Failed to fetch feed: ${err instanceof Error ? err.message : err}`;
    console.error(`  Error fetching feed: ${err instanceof Error ? err.message : err}`);
    return { success: 0, failed: 0, feedError };
  }

  // Filter out entries older than maxAgeDays
  if (maxAgeDays) {
    const cutoff = Date.now() - maxAgeDays * 86400000;
    const before = entries.length;
    entries = entries.filter(e => {
      const ts = new Date(e.updatedAt).getTime();
      return !isNaN(ts) && ts >= cutoff;
    });
    const skipped = before - entries.length;
    if (skipped > 0) console.log(`  Skipped ${skipped} entries older than ${maxAgeDays} days`);
  }

  let urlsToProcess: string[] = [];

  if (retryFailed) {
    urlsToProcess = storage.getFailedUrls();
    urlsToProcess.forEach(url => storage.clearFailed(url));
  }

  const newEntries = entries.filter(e =>
    !storage.isProcessed(e.url) || urlsToProcess.includes(e.url)
  );

  if (newEntries.length === 0) {
    console.log('  No new entries');
    return { success: 0, failed: 0 };
  }

  console.log(`  Processing ${newEntries.length} new entries`);

  let success = 0;
  let failed = 0;

  for (const entry of newEntries) {
    try {
      const titlePreview = entry.title.slice(0, 50);
      console.log(`    ${titlePreview}${entry.title.length > 50 ? '...' : ''}`);

      // Check if URL should be skipped before attempting fetch
      const skipReason = shouldSkipUrl(entry.url);
      if (skipReason) {
        console.log(`      Skipped: ${skipReason}`);
        storage.markFailed(entry.url, skipReason);
        failed++;
        continue;
      }

      // Skip binary file URLs (audio, video, image) that lack enclosure metadata
      if (!entry.enclosure && isBinaryUrl(entry.url)) {
        console.log(`      Skipped: Binary file URL (${entry.url})`);
        storage.markFailed(entry.url, 'Binary file URL, not extractable');
        failed++;
        continue;
      }

      let content: string;
      let title = entry.title;
      let author: string | undefined;
      let excerpt: string | undefined;
      let thumbnail: string | undefined;
      let lang: string | undefined;
      let source: string | undefined;

      if (entry.enclosure && /^(audio|video)\//.test(entry.enclosure.type || '')) {
        // Prefer feed HTML content over the short annotation for podcasts
        if (entry.contentHtml) {
          content = htmlToMarkdown(entry.contentHtml, entry.url);
          source = 'feed';
        } else {
          content = entry.annotation || 'No description available.';
        }
      } else if (entry.contentHtml) {
        // Feed has content — use it directly, skip extraction
        content = htmlToMarkdown(entry.contentHtml, entry.url);
        author = entry.author;
        thumbnail = entry.thumbnail;
        source = 'feed';
      } else {
        // No feed content — extract from URL
        let article = await fetchAndExtract(entry.url, fetchOptions);

        // Retry once if extraction returned suspiciously short content
        if (article && article.markdown.length < 200) {
          console.log(`      Short content (${article.markdown.length} chars), retrying after delay...`);
          await new Promise(r => setTimeout(r, 3_000));
          const retry = await fetchAndExtract(entry.url, fetchOptions);
          if (retry && retry.markdown.length > article.markdown.length) {
            article = retry;
          }
        }

        // After retry, if still short, mark failed so --retry-failed picks it up
        if (article && article.markdown.length < 200) {
          console.log(`      Still short (${article.markdown.length} chars), marking failed`);
          storage.markFailed(entry.url, `Content too short (${article.markdown.length} chars)`);
          failed++;
          continue;
        }

        if (!article?.markdown) {
          console.log(`      Skipped: Could not extract content`);
          storage.markFailed(entry.url, 'No extractable content');
          failed++;
          continue;
        }

        content = article.markdown;
        title = article.title || entry.title;
        author = entry.author || article.byline;
        excerpt = article.excerpt;
        thumbnail = article.thumbnail || entry.thumbnail;
        lang = article.lang;
        source = 'extracted';

        // Throttle between extraction requests to avoid rate limiting
        await new Promise(r => setTimeout(r, 2_000));
      }

      const filename = writeArticle(outputPath, {
        title,
        url: entry.url,
        bookmarkedAt: entry.updatedAt,
        domain: entry.domain,
        content,
        feed: feedName,
        annotation: entry.annotation,
        enclosure: entry.enclosure,
        videoEnclosure: entry.videoEnclosure,
        author,
        excerpt,
        thumbnail,
        lang,
        categories: entry.categories,
        source,
        commentsUrl: entry.commentsUrl,
        commentCount: entry.commentCount,
      });

      storage.markProcessed({
        url: entry.url,
        title,
        bookmarkedAt: entry.updatedAt,
        outputFile: filename
      });

      console.log(`      Saved: ${filename}`);
      success++;
      if (progress) { progress.saved = success; writeSyncProgress(progress); }

    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Try to extract HTTP status from error message for classification
      const statusMatch = message.match(/: (\d{3})$/);
      const status = statusMatch ? parseInt(statusMatch[1], 10) : undefined;
      const label = classifyFetchError(err, status);
      console.log(`      Failed: ${label} — ${message}`);
      storage.markFailed(entry.url, message);
      failed++;
      if (progress) { progress.failed = failed; writeSyncProgress(progress); }
    }
  }

  return { success, failed };
}

async function sync(feedFilter?: string, retryFailed = false): Promise<void> {
  const config = loadConfig();
  const feedNames = Object.keys(config.feeds);

  if (feedFilter && !config.feeds[feedFilter]) {
    console.error(`Error: Feed "${feedFilter}" not found in feeds.json`);
    console.error(`Available feeds: ${feedNames.join(', ')}`);
    process.exit(1);
  }

  // Ensure config directory exists for database
  const configDir = join(DB_PATH, '..');
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }

  // Ensure output directory exists
  if (!existsSync(config.outputPath)) {
    mkdirSync(config.outputPath, { recursive: true });
  }

  setOutputPath(config.outputPath);

  const storage = new Storage(DB_PATH, config.outputPath);

  try {
    let totalSuccess = 0;
    let totalFailed = 0;

    const feedsToSync = feedFilter
      ? { [feedFilter]: config.feeds[feedFilter] }
      : config.feeds;

    const fetchOptions: FetchOptions = {
      useBrowserCookies: config.useBrowserCookies
    };

    if (config.useBrowserCookies) {
      console.log('Browser cookies enabled - using Chrome login sessions');
    }

    const feedEntries = Object.entries(feedsToSync);
    const progress: SyncProgress = {
      status: 'syncing',
      feed: '',
      feedIndex: 0,
      totalFeeds: feedEntries.length,
      saved: 0,
      failed: 0,
      startedAt: new Date().toISOString(),
    };
    writeSyncProgress(progress);

    const feedStatus = loadFeedStatus();

    for (let i = 0; i < feedEntries.length; i++) {
      const [name, url] = feedEntries[i];
      progress.feed = name;
      progress.feedIndex = i + 1;
      writeSyncProgress(progress);
      const { success, failed, feedError } = await syncFeed(name, url, storage, config.outputPath, retryFailed, fetchOptions, progress, config.maxAgeDays);
      totalSuccess += success;
      totalFailed += failed;

      const now = new Date().toISOString();
      if (feedError) {
        feedStatus[name] = { ok: false, lastSync: now, error: feedError };
      } else {
        feedStatus[name] = { ok: true, lastSync: now, entries: success };
      }
      saveFeedStatus(feedStatus);
    }

    // Process inbox items (saved from URL scheme, share extension, services menu)
    const inboxPath = join(homedir(), '.config', 'pullread', 'inbox.json');
    if (existsSync(inboxPath)) {
      try {
        const inboxData = JSON.parse(readFileSync(inboxPath, 'utf-8'));
        if (Array.isArray(inboxData) && inboxData.length > 0) {
          console.log(`\nProcessing ${inboxData.length} inbox items...`);
          for (const item of inboxData) {
            if (!item.url) continue;
            if (storage.isProcessed(item.url)) {
              console.log(`  Skipping (already saved): ${item.url}`);
              continue;
            }
            try {
              const article = await fetchAndExtract(item.url, fetchOptions);
              if (!article) {
                console.log(`  Failed: ${item.url} (no content)`);
                totalFailed++;
                continue;
              }
              const domain = new URL(item.url).hostname.replace(/^www\./, '');
              const filename = writeArticle(config.outputPath, {
                title: article.title || item.title || item.url,
                url: item.url,
                bookmarkedAt: item.addedAt || new Date().toISOString(),
                domain,
                content: article.markdown,
                feed: 'inbox',
                author: article.byline,
                excerpt: article.excerpt,
                lang: article.lang,
              });
              storage.markProcessed({ url: item.url, title: article.title || item.url, bookmarkedAt: item.addedAt, outputFile: filename });
              console.log(`  Saved: ${filename}`);
              totalSuccess++;
            } catch (err) {
              console.log(`  Failed: ${item.url} — ${err instanceof Error ? err.message : err}`);
              totalFailed++;
            }
          }
          // Clear inbox after processing
          writeFileSync(inboxPath, '[]');
        }
      } catch {}
    }

    // Mark accumulated short extracted articles so the repair loop skips them
    const bulkMarked = markShortExtractedArticles(config.outputPath);
    if (bulkMarked > 0) console.log(`  Marked ${bulkMarked} short articles as repair-attempted`);

    // Post-sync repair: re-extract articles with suspiciously short content
    const MAX_REPAIRS_PER_SYNC = 10;
    const REPAIR_TIME_BUDGET_MS = 120_000; // 2 minutes max for repairs
    const repairStart = Date.now();
    const allArticles = listMarkdownFiles(config.outputPath);
    let repaired = 0;
    let repairAttempts = 0;
    for (const filePath of allArticles) {
      if (repairAttempts >= MAX_REPAIRS_PER_SYNC) break;
      if (Date.now() - repairStart > REPAIR_TIME_BUDGET_MS) {
        console.log(`  Repair time budget exceeded (${Math.round(REPAIR_TIME_BUDGET_MS / 1000)}s), stopping`);
        break;
      }
      const fileContent = readFileSync(filePath, 'utf-8');
      if (!needsRepair(fileContent)) continue;
      repairAttempts++;
      console.log(`  Repairing: ${basename(filePath)}`);
      const result = await reprocessFile(filePath);
      if (result.ok) repaired++;
      markRepairAttempted(filePath);
      await new Promise(r => setTimeout(r, 2_000));
    }
    if (repaired > 0) console.log(`  Repaired ${repaired} short articles`);

    console.log(`\nDone: ${totalSuccess} saved, ${totalFailed} failed`);

    // Auto-tag newly synced articles if enabled in settings
    if (totalSuccess > 0) {
      try {
        const settingsPath = join(homedir(), '.config', 'pullread', 'settings.json');
        const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf-8')) : {};
        if (settings.autoTag === true) {
          const llmConfig = loadLLMConfig();
          if (llmConfig) {
            console.log('\nAuto-tagging new articles...');
            const { tagged, skipped, failed: tagFailed } = await autotagBatch(config.outputPath, { config: llmConfig });
            console.log(`  Tagged: ${tagged}, skipped: ${skipped}, failed: ${tagFailed}`);
          }
        }
      } catch (err) {
        console.log(`  Auto-tagging failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Background research extraction
    {
      const researchSettings = existsSync(join(homedir(), '.config', 'pullread', 'settings.json'))
        ? JSON.parse(readFileSync(join(homedir(), '.config', 'pullread', 'settings.json'), 'utf-8'))
        : {};
      if (researchSettings.researchAutoExtract !== false) {
        try {
          const { getResearchPDS, runBackgroundExtraction, closeResearchPDS } = await import('./research');
          const researchPds = getResearchPDS();
          const stats = await runBackgroundExtraction(researchPds, config.outputPath);
          if (stats.extracted > 0) {
            console.log(`  Research: extracted ${stats.extracted} articles (${stats.skipped} skipped, ${stats.errors} errors)`);
          }
          closeResearchPDS();
        } catch (err) {
          console.log(`  Research extraction skipped: ${err instanceof Error ? err.message : err}`);
        }
      }
    }

  } finally {
    clearSyncProgress();
    storage.close();
  }
}

const args = process.argv.slice(2);
const command = args[0];

if (command === 'sync') {
  const retryFailed = args.includes('--retry-failed');
  const feedIndex = args.indexOf('--feed');
  const feedFilter = feedIndex !== -1 ? args[feedIndex + 1] : undefined;

  sync(feedFilter, retryFailed).catch(err => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
} else if (command === 'view') {
  const config = loadOrBootstrapConfig();
  const portIndex = args.indexOf('--port');
  const port = portIndex !== -1 && args[portIndex + 1]
    ? parseInt(args[portIndex + 1], 10)
    : 7777;
  const openBrowser = !process.argv.includes('--no-open');
  startViewer(config.outputPath, port, openBrowser);
} else if (command === 'preview-rundown') {
  // Render the email roundup (curation + AI editorial note + HTML) to a file
  // without sending any email or needing a running viewer. Handy for verifying
  // the rundown summary locally. Use --out to set the path (default: rundown-preview.html).
  const config = loadOrBootstrapConfig();
  const outIndex = args.indexOf('--out');
  const outPath = outIndex !== -1 && args[outIndex + 1]
    ? resolve(args[outIndex + 1].replace(/^~/, process.env.HOME || ''))
    : resolve('rundown-preview.html');

  (async () => {
    const { buildRoundup, filterByLookback, loadEmailConfig } = await import('./email');
    const cfg = loadEmailConfig();
    // --days N widens the window for a preview (e.g. when nothing was saved today).
    const daysIndex = args.indexOf('--days');
    const days = daysIndex !== -1 ? parseInt(args[daysIndex + 1], 10) : NaN;
    if (days > 0) cfg.lookbackDays = days;
    let library = { total: 0, newest: '', inWindow: 0 };
    const fetchArticles = async () => {
      const all = listFiles(config.outputPath, true);
      const inWindow = filterByLookback(all, cfg.lookbackDays);
      library = { total: all.length, newest: all.map(a => a.bookmarked || '').filter(Boolean).sort().pop() || '', inWindow: inWindow.length };
      return inWindow;
    };
    const result = await buildRoundup(cfg, fetchArticles, undefined, { outputPath: config.outputPath });

    writeFileSync(outPath, result.html);
    console.log(`Library: ${config.outputPath} — ${library.total} article${library.total === 1 ? '' : 's'}${library.newest ? `, newest saved ${library.newest.slice(0, 10)}` : ''}`);
    console.log(`Articles in last ${cfg.lookbackDays} day${cfg.lookbackDays === 1 ? '' : 's'}: ${library.inWindow} (${result.articles.length} in the email)`);
    console.log(`Editorial note: ${result.summary ?? (result.articles.length === 0 ? '(none — no articles in the window)' : '(none — no LLM configured, or the intro failed its checks; see [email] lines above)')}`);
    if (result.summaryCredit) console.log(`Summary by: ${result.summaryCredit}`);
    const o = result.oneRead;
    if (o) {
      const sig = Object.entries(o.signals).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`).join(', ');
      console.log(`Today's one read: ${o.pick ? `"${o.pick.article.title}" (${o.pick.article.domain}) — ${o.pick.why} [score ${o.pick.score.toFixed(1)}]` : '(none — no article matched your interests)'}`);
      console.log(`  Interest profile: ${sig || 'no signals found'}${o.topInterests.length ? `; strongest: ${o.topInterests.join(', ')}` : ''}`);
      for (const r of o.runnersUp) console.log(`  runner-up [${r.score.toFixed(1)}]: ${r.title.slice(0, 80)} (${r.terms.join(', ')})`);
      for (const [kind, words] of Object.entries(o.bySource)) if (words.length) console.log(`    from ${kind}: ${words.join(', ')}`);
      if (o.evidence.length) {
        console.log('  Why the pick matched (each word, and the signals it came from):');
        for (const e of o.evidence) {
          console.log(`    "${e.term}" ${e.grounded ? '(counts as an interest)' : '(not an interest on its own)'}`);
          for (const f of e.from) console.log(`      ${f.kind}${f.at ? ` ${f.at}` : ''}: ${f.text}`);
        }
      }
      console.log(`  Skipped as already seen: ${o.skipped.copies} of today's articles (you've read, favorited or noted them, or a copy), plus ${o.skipped.olderCopies} matching older articles; ${o.skipped.seen} seen articles checked`);
      console.log(`  Reading history: ${o.readCount} article${o.readCount === 1 ? '' : 's'} opened (skipped)${o.readCount === 0 ? ' — open Pull Read once so it can send your history' : ''}`);
      if (o.history.length) {
        const opened = o.history.filter(h => h.opened).length;
        console.log(`  Recent picks: ${opened} of ${o.history.length} opened`);
        for (const h of o.history) console.log(`    ${h.date} ${h.finished ? 'finished' : h.opened ? 'opened  ' : 'not yet '} ${h.title.slice(0, 80)}`);
      }
      if (o.sampleNotes.length) {
        console.log('  Sample notes (longest, middle, shortest):');
        for (const n of o.sampleNotes) console.log(`    ${n}`);
      }
    } else if (!cfg.oneRead) {
      console.log("Today's one read: off");
    }
    const r = result.report;
    if (r) {
      console.log(`Wider news: ${r.panelFeeds ? `${r.panelFeedsReached.length} of ${r.panelFeeds} outlets reached (${r.panelHeadlines} headlines); ${r.widelyCovered} widely covered, ${r.beyondFeeds} added beyond your feeds` : 'off'}`);
      if (r.panelFeeds && r.panelFeedsReached.length < r.panelFeeds) {
        console.log(`  Reached: ${r.panelFeedsReached.join(', ') || 'none'}`);
      }
      if (r.biggestPanelStories.length) {
        console.log('  Most-covered panel stories (widely covered needs 3+ outlets across 2+ leans):');
        for (const st of r.biggestPanelStories) {
          console.log(`    ${st.sources.length} outlet${st.sources.length === 1 ? '' : 's'} (${st.sources.join(', ')}): ${st.title.slice(0, 90)}`);
          for (const t of st.titles.slice(1, 6)) console.log(`        · ${t.slice(0, 100)}`);
        }
      }
      console.log(`Story grouping: ${r.storyGroups} stories; model grouping ${r.modelGrouping}${r.merges.length ? `, merged ${r.merges.join('; ')}` : ''}`);
    }
    console.log(`Wrote preview to ${outPath}`);
    if (library.inWindow === 0) {
      console.log(`Note: no articles saved in the last ${cfg.lookbackDays} day${cfg.lookbackDays === 1 ? '' : 's'}, so there's no intro. Try --days ${Math.max(3, cfg.lookbackDays * 2)}.`);
    }
    // Open resources (research DB, etc.) can keep the event loop alive — exit explicitly.
    process.exit(0);
  })().catch(err => {
    console.error('Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
} else if (command === 'summarize') {
  const config = loadConfig();
  const batchMode = args.includes('--batch');
  const minSizeIndex = args.indexOf('--min-size');
  const minSize = minSizeIndex !== -1 && args[minSizeIndex + 1]
    ? parseInt(args[minSizeIndex + 1], 10)
    : 500; // minimum character count to summarize

  const llmConfig = loadLLMConfig();
  if (!llmConfig) {
    console.error('Error: No LLM API key configured.');
    console.error('Add your key via the viewer settings or create ~/.config/pullread/settings.json:');
    console.error('  { "llm": { "provider": "anthropic", "apiKey": "sk-...", "model": "claude-sonnet-4-5-20250929" } }');
    process.exit(1);
  }

  (async () => {
    const allPaths = listMarkdownFiles(config.outputPath);

    let summarized = 0;
    let skipped = 0;

    for (const fullPath of allPaths) {
      const file = basename(fullPath);
      const filePath = fullPath;
      const content = readFileSync(filePath, 'utf-8');

      // Check if already has summary
      const hasSummary = /^summary: /m.test(content.split('---')[1] || '');
      if (hasSummary && batchMode) {
        skipped++;
        continue;
      }

      // Get article body (strip frontmatter)
      const match = content.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/);
      const body = match ? match[1] : content;

      if (body.length < minSize) {
        skipped++;
        continue;
      }

      if (!batchMode && !hasSummary) {
        skipped++;
        continue;
      }

      const titleMatch = content.match(/^title: "?(.*?)"?\s*$/m);
      const title = titleMatch ? titleMatch[1].slice(0, 50) : file;

      try {
        process.stdout.write(`  ${title}...`);
        const result = await summarizeText(body, llmConfig);

        // Write summary to frontmatter
        const fmMatch = content.match(/^(---\n)([\s\S]*?)(\n---)([\s\S]*)$/);
        if (fmMatch) {
          let fm = fmMatch[2].replace(/\nsummary: ".*?"$/m, '').replace(/\nsummary: .*$/m, '');
          fm = fm.replace(/\nsummaryProvider: .*$/m, '').replace(/\nsummaryModel: .*$/m, '');
          const escaped = result.summary.replace(/"/g, '\\"').replace(/\n/g, ' ');
          fm += `\nsummary: "${escaped}"`;
          fm += `\nsummaryProvider: ${llmConfig.provider}`;
          fm += `\nsummaryModel: ${result.model}`;
          const { writeFileSync: wf } = require('fs');
          wf(filePath, `${fmMatch[1]}${fm}${fmMatch[3]}${fmMatch[4]}`);
        }

        console.log(' done');
        summarized++;
      } catch (err) {
        console.log(` failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    console.log(`\nDone: ${summarized} summarized, ${skipped} skipped`);
  })().catch(err => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
} else if (command === 'import') {
  const filePath = args[1];
  if (!filePath) {
    console.error('Usage: pullread import <bookmarks.html>');
    process.exit(1);
  }

  if (!existsSync(filePath)) {
    console.error(`Error: File not found: ${filePath}`);
    process.exit(1);
  }

  const config = loadConfig();
  const html = readFileSync(filePath, 'utf-8');
  const bookmarks = parseBookmarksHtml(html);

  if (bookmarks.length === 0) {
    console.error('No bookmarks found in file');
    process.exit(1);
  }

  console.log(`Found ${bookmarks.length} bookmarks in ${filePath}`);

  const entries = bookmarksToEntries(bookmarks);
  const configDir = join(DB_PATH, '..');
  if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
  if (!existsSync(config.outputPath)) mkdirSync(config.outputPath, { recursive: true });

  const storage = new Storage(DB_PATH, config.outputPath);
  const fetchOptions: FetchOptions = { useBrowserCookies: config.useBrowserCookies };

  (async () => {
    let success = 0;
    let failed = 0;
    let skipped = 0;

    for (const entry of entries) {
      if (storage.isProcessed(entry.url)) {
        skipped++;
        continue;
      }

      const titlePreview = entry.title.slice(0, 50);
      process.stdout.write(`  ${titlePreview}${entry.title.length > 50 ? '...' : ''}`);

      const skipReason = shouldSkipUrl(entry.url);
      if (skipReason) {
        console.log(` — Skipped: ${skipReason}`);
        storage.markFailed(entry.url, skipReason);
        failed++;
        continue;
      }

      try {
        const article = await fetchAndExtract(entry.url, fetchOptions);
        if (!article) {
          console.log(' — No content');
          storage.markFailed(entry.url, 'No extractable content');
          failed++;
          continue;
        }

        const filename = writeArticle(config.outputPath, {
          title: article.title || entry.title,
          url: entry.url,
          bookmarkedAt: entry.updatedAt,
          domain: entry.domain,
          content: article.markdown,
          feed: 'import',
          annotation: entry.annotation,
          author: article.byline || entry.author,
          excerpt: article.excerpt,
          lang: article.lang,
        });

        storage.markProcessed({
          url: entry.url,
          title: article.title || entry.title,
          bookmarkedAt: entry.updatedAt,
          outputFile: filename
        });

        console.log(` — Saved: ${filename}`);
        success++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const statusMatch = message.match(/: (\d{3})$/);
        const status = statusMatch ? parseInt(statusMatch[1], 10) : undefined;
        const label = classifyFetchError(err, status);
        console.log(` — Failed: ${label}`);
        storage.markFailed(entry.url, message);
        failed++;
      }
    }

    storage.close();
    console.log(`\nDone: ${success} saved, ${failed} failed, ${skipped} already imported`);
  })().catch(err => {
    storage.close();
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
} else if (command === 'review') {
  const config = loadConfig();
  const daysIndex = args.indexOf('--days');
  const days = daysIndex !== -1 && args[daysIndex + 1]
    ? parseInt(args[daysIndex + 1], 10)
    : 7;

  (async () => {
    const { generateAndSaveReview, getRecentArticles } = await import('./review');
    const articles = getRecentArticles(config.outputPath, days);

    if (articles.length === 0) {
      console.log(`No articles found in the past ${days} days.`);
      process.exit(0);
    }

    console.log(`Found ${articles.length} articles from the past ${days} days`);
    console.log('Generating weekly review...');

    const result = await generateAndSaveReview(config.outputPath, days);
    if (result) {
      console.log(`\nReview saved: ${result.filename}`);
      console.log(`\n${result.review}`);
    } else {
      console.log('Failed to generate review.');
    }
  })().catch(err => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
} else if (command === 'autotag') {
  const config = loadConfig();
  const batchMode = args.includes('--batch');
  const minSizeIndex = args.indexOf('--min-size');
  const minSize = minSizeIndex !== -1 && args[minSizeIndex + 1]
    ? parseInt(args[minSizeIndex + 1], 10)
    : 500;

  const forceMode = args.includes('--force');

  if (!batchMode) {
    console.log('Usage: pullread autotag --batch [--min-size N] [--force]');
    console.log('  Auto-generates machine tags for articles missing them.');
    console.log('  --force  Re-tag all articles, even those with existing tags.');
    process.exit(0);
  }

  const llmConfig = loadLLMConfig();
  if (!llmConfig) {
    console.error('Error: No LLM API key configured.');
    console.error('Add your key via the viewer settings or create ~/.config/pullread/settings.json');
    process.exit(1);
  }

  console.log('Auto-tagging articles' + (forceMode ? ' (force mode — re-tagging all)' : '') + '...');
  autotagBatch(config.outputPath, { minSize, config: llmConfig, force: forceMode })
    .then(({ tagged, skipped, failed }) => {
      console.log(`\nDone: ${tagged} tagged, ${skipped} skipped, ${failed} failed`);
    })
    .catch(err => {
      console.error('Fatal error:', err.message);
      process.exit(1);
    });
} else {
  console.log(`Usage: pullread <command>

Commands:
  sync                    Sync all feeds
  sync --feed <name>      Sync a specific feed
  sync --retry-failed     Retry previously failed URLs
  view                    Open article viewer in browser
  view --port <number>    Use a custom port (default: 7777)
  summarize --batch       Summarize articles missing summaries
  summarize --min-size N  Skip articles under N chars (default: 500)
  autotag --batch         Generate machine tags for untagged articles
  autotag --batch --force Re-tag all articles (including already tagged)
  autotag --min-size N    Skip articles under N chars (default: 500)
  import <file.html>      Import bookmarks from HTML file (Netscape format)
  review                  Generate a weekly review of recent articles
  review --days N         Review the past N days (default: 7)
  preview-rundown         Render the email rundown to an HTML file (no email sent)
  preview-rundown --out <path>  Write the preview to a custom path
  preview-rundown --days <n>    Look back n days instead of the configured window
`);
}
