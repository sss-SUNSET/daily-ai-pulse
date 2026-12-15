/**
 * Shared Asia/Shanghai (UTC+08:00) date and scheduling utilities
 */

export function getBeijingDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date);
}

/**
 * Parse a target HH:MM or HH:MM:SS time in Asia/Shanghai (UTC+08:00) for the given dateStr.
 * Returns { targetMs, formatted } or null if invalid / out of range.
 */
export function parseBeijingTargetTime(dateStr, sendAt) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(sendAt || '').trim());
  if (!match) {
    return { error: 'invalid_format' };
  }
  const hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  const second = match[3] !== undefined ? parseInt(match[3], 10) : 0;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return { error: 'out_of_range' };
  }

  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');
  const formatted = `${hh}:${mm}:${ss}`;
  const targetMs = new Date(`${dateStr}T${formatted}+08:00`).getTime();
  return { targetMs, formatted };
}

/**
 * Wait until a target HH:MM or HH:MM:SS time in Asia/Shanghai (UTC+08:00) for the given dateStr.
 * If the current time is already at or past the target time, returns immediately.
 */
export async function waitUntilBeijingTime(dateStr, sendAt) {
  const parsed = parseBeijingTargetTime(dateStr, sendAt);
  if (parsed.error === 'invalid_format') {
    console.warn(`[Scheduler] Invalid --send-at value "${sendAt}". Expected HH:MM or HH:MM:SS (e.g. 08:00 or 08:00:10). Sending immediately.`);
    return;
  }
  if (parsed.error === 'out_of_range') {
    console.warn(`[Scheduler] Out-of-range --send-at value "${sendAt}". Sending immediately.`);
    return;
  }

  const { targetMs, formatted } = parsed;
  const initialWaitMs = targetMs - Date.now();

  if (initialWaitMs <= 0) {
    console.log(`⏰ [Scheduler] Target send time ${dateStr} ${formatted} (Asia/Shanghai) has already arrived. Sending email immediately.`);
    return;
  }

  const waitMins = Math.floor(initialWaitMs / 60000);
  const waitSecs = Math.ceil((initialWaitMs % 60000) / 1000);
  console.log(`⏰ [Scheduler] Daily report is ready! Waiting ${waitMins}m ${waitSecs}s until ${dateStr} ${formatted} (Asia/Shanghai) to send email...`);

  // Sleep in short chunks (<= 30s) so wake-up stays accurate even across brief system delays
  while (true) {
    const remaining = targetMs - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 30000)));
  }

  console.log(`⏰ [Scheduler] Reached ${formatted} (Asia/Shanghai). Dispatching daily email now!`);
}
