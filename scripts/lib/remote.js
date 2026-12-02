import axios from 'axios';
import { getActiveProxyUrl, setupProxy } from './proxy.js';

const DEFAULT_REMOTE_BASES = [
  'https://raw.githubusercontent.com/sss-SUNSET/daily-ai-pulse/master/data',
  'https://sss-sunset.github.io/daily-ai-pulse/data'
];

/**
 * Validate that a parsed summary object has at least one news item across categories
 */
export function getSummaryItemCount(parsed) {
  if (!parsed || typeof parsed.categories !== 'object' || parsed.categories === null) {
    return 0;
  }
  return Object.values(parsed.categories).reduce(
    (sum, cat) => sum + (Array.isArray(cat?.items) ? cat.items.length : 0),
    0
  );
}

function getRemoteCandidateUrls(dateStr) {
  const bases = [];
  if (process.env.REMOTE_DATA_BASE_URL) {
    bases.push(process.env.REMOTE_DATA_BASE_URL.replace(/\/+$/, ''));
  }
  for (const b of DEFAULT_REMOTE_BASES) {
    if (!bases.includes(b)) bases.push(b);
  }
  const cacheBust = `t=${Date.now()}`;
  return bases.map(base => `${base}/${dateStr}.json?${cacheBust}`);
}

/**
 * Try fetching today's already-generated summary JSON from remote (GitHub raw / Pages)
 */
export async function fetchRemoteDailyData(dateStr) {
  const urls = getRemoteCandidateUrls(dateStr);

  for (const url of urls) {
    try {
      const response = await axios.get(url, {
        timeout: 12000,
        headers: {
          'Accept': 'application/json',
          'Cache-Control': 'no-cache',
          'User-Agent': 'DailyAI-Pulse-Local-Mailer/1.0'
        },
        validateStatus: status => status === 200
      });

      const parsed = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
      const itemCount = getSummaryItemCount(parsed);
      if (itemCount > 0) {
        return { found: true, data: parsed, itemCount, sourceUrl: url.split('?')[0] };
      }
    } catch {
      // 404 (not generated yet) or transient network error — try next mirror
    }
  }

  return { found: false, data: null, itemCount: 0, sourceUrl: null };
}

/**
 * Compute deadline timestamp (sendAt - bufferMinutes in Asia/Shanghai) for waiting on cloud JSON
 */
function getRemoteCutoffMs(dateStr, sendAt, bufferMinutes) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(sendAt || '').trim());
  if (!match) return 0;
  const hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return 0;

  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const sendTargetMs = new Date(`${dateStr}T${hh}:${mm}:00+08:00`).getTime();
  return sendTargetMs - bufferMinutes * 60 * 1000;
}

/**
 * Attempt to reuse cloud-generated daily summary JSON.
 * If sendAt is provided (e.g. 08:00) and we are before (sendAt - bufferMinutes),
 * polls every pollIntervalMs until either cloud JSON appears or the cutoff is reached.
 */
export async function waitForRemoteDailyData(
  dateStr,
  { sendAt = null, bufferMinutes = 10, pollIntervalMs = 2 * 60 * 1000 } = {}
) {
  const cutoffMs = sendAt ? getRemoteCutoffMs(dateStr, sendAt, bufferMinutes) : 0;
  let attempt = 0;

  while (true) {
    attempt++;
    if (attempt > 1 && !getActiveProxyUrl()) {
      await setupProxy();
    }

    console.log(`☁️ [Remote] Checking cloud summary for ${dateStr} (Check #${attempt})...`);
    const remote = await fetchRemoteDailyData(dateStr);

    if (remote.found) {
      console.log(`☁️ [Remote] Reusing cloud summary for ${dateStr} (${remote.itemCount} items from ${remote.sourceUrl}). Skipping local scraping & LLM!`);
      return remote;
    }

    const remainingWaitMs = cutoffMs - Date.now();
    if (remainingWaitMs <= 0) {
      if (attempt === 1) {
        console.log(`☁️ [Remote] Cloud summary for ${dateStr} is not available yet. Falling back to local aggregation.`);
      } else {
        console.log(`☁️ [Remote] Reached local fallback cutoff (${bufferMinutes}m before ${sendAt}). Switching to local aggregation so email stays on time.`);
      }
      return remote;
    }

    const sleepMs = Math.min(pollIntervalMs, remainingWaitMs);
    const sleepSecs = Math.ceil(sleepMs / 1000);
    console.log(`⏳ [Remote] Cloud summary for ${dateStr} not ready yet. Waiting ${sleepSecs}s before next check (local fallback at -${bufferMinutes}m)...`);
    await new Promise(resolve => setTimeout(resolve, sleepMs));
  }
}
