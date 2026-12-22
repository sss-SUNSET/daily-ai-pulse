import axios from 'axios';
import { parseStringPromise } from 'xml2js';
import { refreshGlobalProxyAgent } from './proxy.js';

function decodeHtmlEntities(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

export function isGoogleRedirectLink(url) {
  return Boolean(url && url.includes('news.google.com/rss/articles/'));
}

/**
 * Attempt offline Base64 decoding for legacy/direct Google News RSS URLs
 */
function tryOfflineDecodeGoogleUrl(googleRssUrl) {
  try {
    const match = googleRssUrl.match(/\/articles\/([A-Za-z0-9_-]+)/);
    if (!match) return null;
    const base64Str = match[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(base64Str, 'base64').toString('latin1');
    if (decoded.includes('AU_yqL')) {
      return null; // Encrypted format requires online batchexecute
    }
    const urlMatch = decoded.match(/https?:\/\/[^\s"<>\\^\x00-\x1f\x7f-\xff]+/);
    if (urlMatch && !urlMatch[0].includes('news.google.com')) {
      return urlMatch[0];
    }
  } catch {
    // Ignore offline decode errors
  }
  return null;
}

/**
 * Decodes Google News RSS redirect URLs using offline Base64 check + batchexecute endpoint with retries
 */
export async function decodeGoogleNewsUrl(googleRssUrl) {
  if (!isGoogleRedirectLink(googleRssUrl)) {
    return googleRssUrl;
  }

  // 1. Fast path: try offline Base64 decode first
  const offlineUrl = tryOfflineDecodeGoogleUrl(googleRssUrl);
  if (offlineUrl) {
    return offlineUrl;
  }

  // 2. Online batchexecute decode with automatic retry & connection refresh
  const maxRetries = 3;
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await axios.get(googleRssUrl, {
        timeout: 8000,
        headers: {
          'User-Agent': ua,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9'
        }
      });

      let reqPayloadStr = null;
      const cwizMatch = response.data.match(/<c-wiz[^>]+data-p="([^"]+)"/);
      if (cwizMatch) {
        const dataP = decodeHtmlEntities(cwizMatch[1]);
        const obj = JSON.parse(dataP.replace('%.@.', '["garturlreq",'));
        reqPayloadStr = JSON.stringify([...obj.slice(0, -6), ...obj.slice(-2)]);
      } else {
        const idMatch = response.data.match(/data-n-a-id="([^"]+)"/);
        const tsMatch = response.data.match(/data-n-a-ts="([^"]+)"/);
        const sgMatch = response.data.match(/data-n-a-sg="([^"]+)"/);
        if (idMatch && tsMatch && sgMatch) {
          reqPayloadStr = JSON.stringify([
            'garturlreq',
            [['en-US', 'US', ['FINANCE_TOP_INDICES', 'WEB_TEST_1_0_0'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'en-US', 'US', 1, [2, 4, 8], 1, 1, '655000234', 0, 0, null, 0],
            idMatch[1],
            Number(tsMatch[1]),
            sgMatch[1]
          ]);
        }
      }

      if (!reqPayloadStr) {
        return googleRssUrl;
      }

      const payload = {
        'f.req': JSON.stringify([[
          ['Fbv4je', reqPayloadStr, 'null', 'generic']
        ]])
      };

      const postResponse = await axios.post(
        'https://news.google.com/_/DotsSplashUi/data/batchexecute',
        new URLSearchParams(payload).toString(),
        {
          timeout: 8000,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'User-Agent': ua,
            'Referer': 'https://news.google.com/'
          }
        }
      );

      const cleanData = postResponse.data.replace(/^\)\]\}'\s*/, '');
      const lines = cleanData.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('[[')) continue;
        const parsedBatch = JSON.parse(trimmed);
        const arrayString = parsedBatch?.[0]?.[2];
        if (arrayString) {
          const articleUrl = JSON.parse(arrayString)[1];
          if (articleUrl && articleUrl.startsWith('http')) {
            return articleUrl;
          }
        }
      }

      return googleRssUrl;
    } catch (error) {
      if (attempt < maxRetries) {
        refreshGlobalProxyAgent();
        await new Promise(r => setTimeout(r, attempt * 1000));
      } else {
        console.warn(`[Scraper] Failed to decode Google News URL (${maxRetries} attempts): ${googleRssUrl}. Error: ${error.message}`);
        return googleRssUrl;
      }
    }
  }
  return googleRssUrl;
}

function cleanVideoTitle(title) {
  if (!title) return '';
  return title
    .replace(/（视频）/g, '')
    .replace(/\[视频\]/g, '')
    .replace(/【视频】/g, '')
    .replace(/\(视频\)/g, '')
    .replace(/\(Video\)/g, '')
    .replace(/\[Video\]/g, '')
    .replace(/视频：/g, '')
    .replace(/视频\|/g, '')
    .trim();
}

export function isVideoNews(title, link) {
  const titleLower = (title || '').toLowerCase();
  const videoPatterns = ['（视频）', '[视频]', '【视频】', '(视频)', '(video)', '[video]', '视频：', '视频|'];
  if (videoPatterns.some(p => titleLower.includes(p))) {
    return true;
  }

  // Google News RSS redirect URLs are random base64 tokens; never substring-match them.
  if (!link || isGoogleRedirectLink(link)) {
    return false;
  }

  const urlLower = link.toLowerCase();
  const videoHosts = [
    'youtube.com', 'youtu.be', 'bilibili.com', 'v.news.cn',
    'v.xinhuanet.com', 'v.qq.com', 'youku.com', 'iqiyi.com', 'vimeo.com'
  ];
  if (videoHosts.some(host => urlLower.includes(host))) {
    return true;
  }

  return /\/(videos?|v)\//i.test(urlLower);
}

/**
 * Check whether a candidate replacement title actually refers to the same story.
 */
export function isTitleSimilar(originalTitle, candidateTitle) {
  const stripSource = (t) => (t || '').replace(/\s*[-–—|]\s*[^-–—|]+$/, '').trim().toLowerCase();
  const a = stripSource(originalTitle);
  const b = stripSource(candidateTitle);
  if (!a || !b) return false;

  const tokenize = (s) => {
    const words = s.match(/[a-z0-9]{3,}/g) || [];
    const cjkChars = s.match(/[\u4e00-\u9fff]/g) || [];
    const cjkBigrams = [];
    for (let i = 0; i < cjkChars.length - 1; i++) {
      cjkBigrams.push(cjkChars[i] + cjkChars[i + 1]);
    }
    return new Set([...words, ...cjkBigrams]);
  };

  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return false;

  let overlap = 0;
  for (const tok of setA) {
    if (setB.has(tok)) overlap++;
  }
  const minSize = Math.min(setA.size, setB.size);
  return overlap >= 2 && overlap / minSize >= 0.35;
}

export async function findTextAlternativeForVideo(title, lang = 'zh-CN') {
  const query = cleanVideoTitle(title);
  if (!query) return null;
  const ceid = lang === 'zh-CN' ? 'CN:zh-Hans' : 'US:en';
  const gl = lang === 'zh-CN' ? 'CN' : 'US';
  const hl = lang === 'zh-CN' ? 'zh-CN' : 'en-US';

  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;

  try {
    const response = await axios.get(url, {
      timeout: 30000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    const result = await parseStringPromise(response.data);
    const items = result?.rss?.channel?.[0]?.item || [];

    for (const item of items) {
      const itemTitle = item.title?.[0];
      const itemLink = item.link?.[0];
      if (!itemTitle || !itemLink) continue;

      if (!isVideoNews(itemTitle, itemLink) && isTitleSimilar(query, itemTitle)) {
        return {
          title: itemTitle,
          link: itemLink,
          pubDate: item.pubDate?.[0],
          source: item.source?.[0]?._ || item.source?.[0] || 'Google News',
          description: item.description ? item.description[0].replace(/<[^>]*>/g, '') : '',
          origin: 'Google News',
          type: 'news'
        };
      }
    }
    return null;
  } catch (error) {
    console.warn(`[Scraper] Search alternative failed for "${title}": ${error.message}`);
    return null;
  }
}
