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

/**
 * Deduplicate raw items by normalized title similarity, preferring direct links over Google redirects
 */
function deduplicateRawNews(allRaw) {
  const seenTitleIndexMap = new Map();
  const rawData = [];

  for (const item of allRaw) {
    if (!item || !item.title) continue;
    const norm = item.title.toLowerCase().replace(/[\s\-_—|]+/g, '').slice(0, 35);
    if (!seenTitleIndexMap.has(norm)) {
      seenTitleIndexMap.set(norm, rawData.length);
      rawData.push(item);
    } else {
      const existingIdx = seenTitleIndexMap.get(norm);
      const existingItem = rawData[existingIdx];
      if (isGoogleRedirectLink(existingItem.link) && !isGoogleRedirectLink(item.link)) {
        rawData[existingIdx] = item;
      }
    }
  }

  return rawData;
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
    // 1. Gather and deduplicate news across all channels
    const allRaw = await gatherAllNews();
    const cappedRawData = deduplicateRawNews(allRaw).slice(0, 65);
    console.log(`[Scraper] Aggregated ${cappedRawData.length} unique raw items (from ${allRaw.length} total fetched across all channels).`);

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

export { run, runOnce, decodeGoogleNewsUrl, hasValidDailyData, waitUntilBeijingTime };
