/**
 * Shared Asia/Shanghai (UTC+08:00) date and scheduling utilities
 */

export function getBeijingDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date);
}

/**
 * Wait until a target HH:MM time in Asia/Shanghai (UTC+08:00) for the given dateStr.
 * If the current time is already at or past the target time, returns immediately.
 */
export async function waitUntilBeijingTime(dateStr, sendAt) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(sendAt || '').trim());
  if (!match) {
    console.warn(`[Scheduler] Invalid --send-at value "${sendAt}". Expected HH:MM (e.g. 08:00). Sending immediately.`);
    return;
  }
  const hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    console.warn(`[Scheduler] Out-of-range --send-at value "${sendAt}". Sending immediately.`);
    return;
  }

  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const targetMs = new Date(`${dateStr}T${hh}:${mm}:00+08:00`).getTime();
  const initialWaitMs = targetMs - Date.now();

  if (initialWaitMs <= 0) {
    console.log(`⏰ [Scheduler] Target send time ${dateStr} ${hh}:${mm} (Asia/Shanghai) has already arrived. Sending email immediately.`);
    return;
  }

  const waitMins = Math.floor(initialWaitMs / 60000);
  const waitSecs = Math.ceil((initialWaitMs % 60000) / 1000);
  console.log(`⏰ [Scheduler] Daily report is ready! Waiting ${waitMins}m ${waitSecs}s until ${dateStr} ${hh}:${mm}:00 (Asia/Shanghai) to send email...`);

  // Sleep in short chunks (<= 30s) so wake-up stays accurate even across brief system delays
  while (true) {
    const remaining = targetMs - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 30000)));
  }

  console.log(`⏰ [Scheduler] Reached ${hh}:${mm} (Asia/Shanghai). Dispatching daily email now!`);
}
