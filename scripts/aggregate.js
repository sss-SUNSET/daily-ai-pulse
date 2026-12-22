import fs from 'fs/promises';
import path from 'path';
import dotenv from 'dotenv';
import { sendSummaryEmail } from './mailer.js';
import { setupProxy } from './lib/proxy.js';
import { decodeGoogleNewsUrl, isGoogleRedirectLink } from './lib/googleNews.js';
import { gatherAllNews } from './lib/scrapers.js';
import { summarizeWithAI } from './lib/summarizer.js';
import { getBeijingDateStr, waitUntilBeijingTime } from './lib/time.js';
import { getSummaryItemCount, waitForRemoteDailyData } from './lib/remote.js';

dotenv.config();

// Allow internal/corporate TLS inspection certificates if present
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

await setupProxy();

const DATA_DIR = path.resolve('data');
await fs.mkdir(DATA_DIR, { recursive: true });

/**
 * Check if a valid non-empty daily summary JSON already exists for dateStr (YYYY-MM-DD)
 */
async function hasValidDailyData(dateStr) {
  const filePath = path.join(DATA_DIR, `${dateStr}.json`);
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    const itemCount = getSummaryItemCount(parsed);
    if (itemCount > 0) {
      return { exists: true, filePath, data: parsed, itemCount };
    }
  } catch {
    // File does not exist or invalid JSON
  }
  return { exists: false, filePath, data: null, itemCount: 0 };
}

const EVENT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'about', 'after', 'amid',
  'new', 'model', 'models', 'release', 'releases', 'released', 'launch', 'launches', 'launched',
  'announce', 'announces', 'announced', 'says', 'said', 'report', 'reports', 'news', 'update', 'updates',
  '人工智能', '大模型', '发布', '宣布', '推出', '最新', '更新', '报道', '消息', '称其', '今日'
]);

function extractEventTokens(title) {
  const withoutSource = (title || '').replace(/\s*[-–—|]\s*[^-–—|]+$/, '').trim().toLowerCase();
  const words = (withoutSource.match(/[a-z0-9]{2,}/g) || []).filter(w => w !== 'ai' && !EVENT_STOPWORDS.has(w));
  const cjkChars = withoutSource.match(/[\u4e00-\u9fff]/g) || [];
  const bigrams = [];
  for (let i = 0; i < cjkChars.length - 1; i++) {
    const bg = cjkChars[i] + cjkChars[i + 1];
    if (!EVENT_STOPWORDS.has(bg)) bigrams.push(bg);
  }
  return new Set([...words, ...bigrams]);
}

function areSameEvent(normA, tokensA, normB, tokensB) {
  if (normA && normB && normA === normB) return true;
  if (tokensA.size < 2 || tokensB.size < 2) return false;

  let overlap = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) overlap++;
  }
  const union = tokensA.size + tokensB.size - overlap;
  const minSize = Math.min(tokensA.size, tokensB.size);
  return (overlap >= 3 && union > 0 && overlap / union >= 0.42) || (overlap >= 4 && overlap / minSize >= 0.65);
}

function shouldReplaceRepresentative(existing, candidate) {
  const existingIsRedirect = isGoogleRedirectLink(existing.link);
  const candidateIsRedirect = isGoogleRedirectLink(candidate.link);
  if (existingIsRedirect && !candidateIsRedirect) return true;
  if (!existingIsRedirect && candidateIsRedirect) return false;
  if (!existing.isFocusedLab && candidate.isFocusedLab) return true;
  if (existing.isFocusedLab && !candidate.isFocusedLab) return false;
  return (candidate.description || '').length > (existing.description || '').length;
}

/**
 * Deduplicate and cluster similar news items, counting distinct sources covering each event.
 * Keeps the highest-quality representative link/metadata per cluster.
 */
function deduplicateRawNews(allRaw) {
  const clusters = [];

  for (const item of allRaw) {
    if (!item || !item.title) continue;
    const norm = item.title.toLowerCase().replace(/[\s\-_—|]+/g, '').slice(0, 35);
    const tokens = extractEventTokens(item.title);
    const sourceKey = (item.source || item.origin || '').toLowerCase().trim() || 'unknown';

    let matched = null;
    for (const cluster of clusters) {
      if (areSameEvent(cluster.norm, cluster.tokens, norm, tokens)) {
        matched = cluster;
        break;
      }
    }

    if (!matched) {
      clusters.push({
        norm,
        tokens,
        item: { ...item },
        sources: new Set([sourceKey])
      });
    } else {
      matched.sources.add(sourceKey);
      if (shouldReplaceRepresentative(matched.item, item)) {
        matched.item = { ...item };
        matched.norm = norm;
        matched.tokens = tokens;
      }
    }
  }

  return clusters.map(cluster => ({
    ...cluster.item,
    mentionCount: Math.max(1, cluster.sources.size)
  }));
}

const CHANNEL_QUOTAS = [
  ['focused_zh', 14],
  ['focused_en', 14],
  ['openai', 5],
  ['ithome', 8],
  ['general_zh', 6],
  ['general_en', 6],
  ['hacker_news', 6],
  ['github', 6]
];

/**
 * Select up to maxTotal deduplicated items using per-channel quotas with backfill,
 * so high-volume early channels do not starve HN / GitHub / English general feeds.
 */
function selectBalancedNews(uniqueItems, maxTotal = 65) {
  const buckets = new Map();
  for (const item of uniqueItems) {
    const key = item.channel || item.type || 'other';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }

  const selected = [];
  const leftovers = [];
  const selectedCounts = new Map();

  for (const [key, quota] of CHANNEL_QUOTAS) {
    const items = buckets.get(key) || [];
    const take = items.slice(0, quota);
    selected.push(...take);
    selectedCounts.set(key, `${take.length}/${items.length}`);
    if (items.length > quota) {
      leftovers.push(...items.slice(quota));
    }
    buckets.delete(key);
  }

  for (const [key, items] of buckets.entries()) {
    leftovers.push(...items);
    selectedCounts.set(key, `0/${items.length}`);
  }

  if (selected.length < maxTotal && leftovers.length > 0) {
    const backfill = leftovers.slice(0, maxTotal - selected.length);
    selected.push(...backfill);
    for (const item of backfill) {
      const key = item.channel || item.type || 'other';
      const total = uniqueItems.filter(x => (x.channel || x.type || 'other') === key).length;
      const cur = selected.filter(x => (x.channel || x.type || 'other') === key).length;
      selectedCounts.set(key, `${cur}/${total}`);
    }
  }

  return { selected: selected.slice(0, maxTotal), selectedCounts };
}

/**
 * Run a single full aggregation pipeline cycle
 */
async function runOnce(options = {}) {
  const dateStr = getBeijingDateStr();
  const startTime = new Date().toLocaleTimeString();
  console.log(`\n========================================`);
  console.log(`🤖 DailyAI Pulse | Pipeline Starting at ${startTime} for: ${dateStr}`);
  console.log(`========================================`);

  try {
    // 1. Gather, deduplicate, and balance news across all channels
    const allRaw = await gatherAllNews();
    const uniqueRaw = deduplicateRawNews(allRaw);
    const { selected: cappedRawData, selectedCounts } = selectBalancedNews(uniqueRaw, 65);
    const quotaSummary = Array.from(selectedCounts.entries()).map(([k, v]) => `${k}:${v}`).join(', ');
    console.log(`[Scraper] Aggregated ${cappedRawData.length} balanced unique items (from ${uniqueRaw.length} unique / ${allRaw.length} total). Quotas -> ${quotaSummary}`);
    const multiSource = cappedRawData
      .filter(x => (x.mentionCount || 1) >= 2)
      .sort((a, b) => b.mentionCount - a.mentionCount)
      .slice(0, 5);
    if (multiSource.length > 0) {
      console.log(`[Scraper] Multi-source clusters: ${multiSource.map(x => `[${x.mentionCount} sources] ${x.title.slice(0, 45)}`).join(' | ')}`);
    }

    if (cappedRawData.length === 0) {
      console.warn('[Warning] No raw news fetched in this attempt.');
      return { success: false, error: 'No raw news items fetched' };
    }

    // 2. Perform AI summary, deduplication, and hotness evaluation
    const summaryData = await summarizeWithAI(cappedRawData, { requireLLM: options.requireLLM });
    if (!summaryData) {
      return { success: false, error: 'AI summarization returned empty result' };
    }

    // 2.5 Decode Google News redirect URLs only for final selected items
    console.log('[Scraper] Decoding Google News links for final selected items...');
    if (summaryData && summaryData.categories) {
      for (const catKey of Object.keys(summaryData.categories)) {
        const cat = summaryData.categories[catKey];
        if (cat && cat.items) {
          for (const item of cat.items) {
            if (isGoogleRedirectLink(item.link)) {
              console.log(`[Scraper] Decoding final link: "${item.title}"`);
              item.link = await decodeGoogleNewsUrl(item.link);
              await new Promise(resolve => setTimeout(resolve, 350));
            }
          }
        }
      }
    }

    // 3. Save summarized output to JSON file
    const filePath = path.join(DATA_DIR, `${dateStr}.json`);
    await fs.writeFile(filePath, JSON.stringify(summaryData, null, 2), 'utf-8');
    console.log(`[Success] Saved summarized output to: ${filePath}`);

    // 4. Send email if runOnce was invoked directly with email enabled
    if (options.email !== false) {
      const emailSent = await sendSummaryEmail(summaryData, dateStr);
      if (!emailSent) {
        console.error('[Mailer] Email delivery was not successful in this cycle.');
        return { success: false, data: summaryData, error: 'Email delivery failed' };
      }
    } else {
      console.log('[Mailer] Email delivery skipped as per options.');
    }

    console.log(`========================================`);
    console.log(`🤖 DailyAI Pulse | Pipeline Completed Successfully!`);
    console.log(`========================================\n`);

    return { success: true, data: summaryData };
  } catch (error) {
    console.error('[Error] Pipeline execution error:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Send email with dedicated retry loop without re-running scraping or LLM summarization
 */
async function deliverEmailWithRetries(summaryData, dateStr, { maxRounds = 3, delayMinutes = 2 } = {}) {
  for (let round = 1; round <= maxRounds; round++) {
    const emailSent = await sendSummaryEmail(summaryData, dateStr);
    if (emailSent) {
      return true;
    }
    if (round < maxRounds) {
      console.warn(`⚠️ [Mailer] Email delivery round ${round}/${maxRounds} failed. Retrying in ${delayMinutes} minutes...`);
      await new Promise(resolve => setTimeout(resolve, delayMinutes * 60 * 1000));
    }
  }
  console.error(`❌ [Mailer] Email delivery failed after ${maxRounds} rounds.`);
  return false;
}

/**
 * Main coordinator with configurable delayed retries, optional skip-if-exists, and scheduled email dispatch
 */
async function run(options = {}) {
  const dateStr = getBeijingDateStr();

  if (options.skipIfExists) {
    const existing = await hasValidDailyData(dateStr);
    if (existing.exists) {
      console.log(`⏭️ [Skip] Valid daily summary already exists for ${dateStr} (${existing.itemCount} items at ${existing.filePath}). Skipping aggregation.`);
      return existing.data;
    }
  }

  const maxRetries = options.retries ?? (options.isCron ? 5 : 1);
  const delayMinutes = options.retryDelayMinutes ?? 5;
  const shouldSendEmail = options.email !== false;

  let preparedData = null;

  // Phase 0: Optionally reuse cloud-generated daily JSON before falling back to local scraping & LLM
  if (options.preferRemote) {
    const remote = await waitForRemoteDailyData(dateStr, {
      sendAt: options.sendAt,
      bufferMinutes: 10
    });
    if (remote.found) {
      preparedData = remote.data;
    }
  }

  // Phase 1: Scrape, summarize, decode links, and save daily JSON (only if not already obtained from remote)
  if (!preparedData) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (attempt > 1) {
        await setupProxy();
      }

      const attemptStartTime = new Date().toLocaleTimeString();
      console.log(`\n=============================================================`);
      console.log(`🚀 [Task Coordinator] Execution Attempt ${attempt}/${maxRetries} (${attemptStartTime})`);
      console.log(`=============================================================`);

      const result = await runOnce({ ...options, email: false });

      if (result.success) {
        preparedData = result.data;
        console.log(`\n🎉 [Task Coordinator] Daily summary prepared successfully on Attempt ${attempt}/${maxRetries}.`);
        break;
      }

      if (attempt < maxRetries) {
        const nextRunTimestamp = new Date(Date.now() + delayMinutes * 60 * 1000).toLocaleTimeString();
        console.warn(`\n⚠️ [Task Coordinator] Attempt ${attempt}/${maxRetries} did not succeed (Reason: ${result.error || 'Unknown'}).`);
        console.warn(`⏳ [Task Coordinator] Waiting ${delayMinutes} minutes before restarting pipeline (Next run scheduled at ${nextRunTimestamp})...\n`);
        await new Promise(resolve => setTimeout(resolve, delayMinutes * 60 * 1000));
      } else {
        console.error(`\n❌ [Task Coordinator] All ${maxRetries} execution attempts failed. Daily task ended.`);
        if (options.isCron) {
          process.exitCode = 1;
        }
        return null;
      }
    }
  }

  // Phase 2: Optional timed wait (e.g. --send-at=08:00) and decoupled email delivery
  if (shouldSendEmail && preparedData) {
    if (options.sendAt) {
      await waitUntilBeijingTime(dateStr, options.sendAt);
    }

    const emailOk = await deliverEmailWithRetries(preparedData, dateStr, {
      maxRounds: options.isCron ? 3 : 1,
      delayMinutes: 2
    });

    if (!emailOk) {
      if (options.isCron) {
        process.exitCode = 1;
      }
      return null;
    }
  }

  return preparedData;
}

// CLI entrypoint
if (process.argv[1] && process.argv[1].endsWith('aggregate.js')) {
  const skipEmail = process.argv.includes('--no-email');
  const singleRun = process.argv.includes('--once');
  const requireLLM = process.argv.includes('--require-llm');
  const skipIfExists = process.argv.includes('--skip-if-exists');
  const preferRemote = process.argv.includes('--prefer-remote');
  const sendAtArg = process.argv.find(arg => arg.startsWith('--send-at='));
  const sendAt = sendAtArg ? sendAtArg.slice('--send-at='.length).trim() : null;
  const retries = singleRun ? 1 : 5;
  const retryDelayMinutes = 5;

  run({
    email: !skipEmail,
    isCron: true,
    retries,
    retryDelayMinutes,
    requireLLM,
    skipIfExists,
    preferRemote,
    sendAt
  });
}

export { run, runOnce, deduplicateRawNews, selectBalancedNews, decodeGoogleNewsUrl, hasValidDailyData, waitUntilBeijingTime };
