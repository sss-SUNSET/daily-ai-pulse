import axios from 'axios';
import { parseStringPromise } from 'xml2js';
import { isVideoNews, findTextAlternativeForVideo } from './googleNews.js';

/**
 * Check if a publication date string is strictly within the last maxHours (default 36h)
 */
export function isRecentNews(dateStr, maxHours = 36) {
  if (!dateStr) return true;
  try {
    const pubTime = new Date(dateStr).getTime();
    if (isNaN(pubTime)) return true;
    const diffHours = (Date.now() - pubTime) / (1000 * 60 * 60);
    // Allow up to maxHours in the past, and allow up to 4 hours in the future for time zone differences
    return diffHours >= -4 && diffHours <= maxHours;
  } catch {
    return true;
  }
}

async function fetchGoogleNewsQuery(queryStr, lang = 'zh-CN', maxItems = 25, channelLabel = 'Google News', channelKey = 'general_zh') {
  const query = encodeURIComponent(queryStr);
  const ceid = lang === 'zh-CN' ? 'CN:zh-Hans' : 'US:en';
  const gl = lang === 'zh-CN' ? 'CN' : 'US';
  const hl = lang === 'zh-CN' ? 'zh-CN' : 'en-US';

  const url = `https://news.google.com/rss/search?q=${query}+when:1d&hl=${hl}&gl=${gl}&ceid=${ceid}`;

  try {
    console.log(`[Scraper] Fetching ${channelLabel} (${lang})...`);
    let response = null;
    for (let tryIdx = 1; tryIdx <= 2; tryIdx++) {
      try {
        response = await axios.get(url, {
          timeout: 15000,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });
        break;
      } catch (err) {
        if (tryIdx === 2) throw err;
        await new Promise(r => setTimeout(r, 2000));
      }
    }
    const result = await parseStringPromise(response.data);
    const rawItems = result?.rss?.channel?.[0]?.item || [];

    const items = rawItems.filter(item => isRecentNews(item?.pubDate?.[0], 36));
    const topItems = items.slice(0, maxItems);
    console.log(`[Scraper] Processing ${topItems.length} fresh items (out of ${rawItems.length} total) from ${channelLabel} (${lang})...`);

    const mappedItems = [];
    for (const item of topItems) {
      const originalLink = item.link[0];
      const originalTitle = item.title[0];

      if (isVideoNews(originalTitle, originalLink)) {
        console.log(`[Scraper] Detected video news: "${originalTitle}". Searching for text alternative...`);
        const textAlt = await findTextAlternativeForVideo(originalTitle, lang);
        if (textAlt) {
          console.log(`[Scraper] Successfully replaced video news with text alternative: "${textAlt.title}"`);
          mappedItems.push({ ...textAlt, isFocusedLab: channelLabel.includes('Focused'), channel: channelKey });
          continue;
        }
      }

      mappedItems.push({
        title: originalTitle,
        link: originalLink,
        pubDate: item.pubDate[0],
        source: item.source?.[0]?._ || item.source?.[0] || 'Google News',
        description: item.description ? item.description[0].replace(/<[^>]*>/g, '') : '',
        origin: 'Google News',
        type: 'news',
        isFocusedLab: channelLabel.includes('Focused'),
        channel: channelKey
      });
    }
    return mappedItems;
  } catch (error) {
    console.error(`[Scraper] Error fetching ${channelLabel} (${lang}):`, error.message);
    return [];
  }
}

async function fetchFocusedLabsNews(lang = 'zh-CN') {
  if (lang === 'zh-CN') {
    const queryZh = '("DeepSeek" OR "深度求索" OR "Kimi" OR "月之暗面" OR "智谱" OR "GLM" OR "通义千问" OR "Qwen" OR "MiniMax" OR "Mimo" OR "混元" OR "豆包" OR "阶跃星辰" OR "百川" OR "文心" OR "OpenAI" OR "Anthropic" OR "Claude" OR "Gemini" OR "Meta Llama" OR "Grok" OR "xAI" OR "Mistral") AND ("发布" OR "多模态" OR "API" OR "上线" OR "大模型" OR "开源" OR "Agent" OR "智能体" OR "推理" OR "新版本" OR "权重" OR "更新")';
    return fetchGoogleNewsQuery(queryZh, 'zh-CN', 25, 'Google News [Focused Labs]', 'focused_zh');
  }
  const queryEn = '(DeepSeek OR OpenAI OR Anthropic OR Claude OR Google OR Gemini OR Meta OR Llama OR Grok OR xAI OR Mistral OR Qwen OR MiniMax OR Kimi OR Perplexity OR Cursor) AND ("release" OR "launch" OR "model" OR "API" OR "multimodal" OR "Agent" OR "weights" OR "open source" OR "announces" OR "reasoning")';
  return fetchGoogleNewsQuery(queryEn, 'en-US', 25, 'Google News [Focused Labs]', 'focused_en');
}

async function fetchGeneralAINews(lang = 'zh-CN') {
  if (lang === 'zh-CN') {
    const queryZh = '("人工智能" OR "大模型" OR "AI Agent" OR "具身智能" OR "算力") -展会 -大赛 -嘉年华 -选拔赛';
    return fetchGoogleNewsQuery(queryZh, 'zh-CN', 20, 'Google News [General AI]', 'general_zh');
  }
  const queryEn = '("Artificial Intelligence" OR "Generative AI" OR "Large Language Model" OR "AI Agent" OR "AI infrastructure" OR "AI Safety")';
  return fetchGoogleNewsQuery(queryEn, 'en-US', 20, 'Google News [General AI]', 'general_en');
}

async function fetchOpenAINews() {
  const url = 'https://openai.com/news/rss.xml';
  try {
    console.log('[Scraper] Fetching OpenAI official news RSS...');
    const response = await axios.get(url, {
      timeout: 20000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    const result = await parseStringPromise(response.data);
    const rawItems = result.rss?.channel?.[0]?.item || [];
    const recentItems = rawItems.filter(item => isRecentNews(item?.pubDate?.[0], 36));

    console.log(`[Scraper] Found ${recentItems.length} recent OpenAI official posts (from ${rawItems.length} total history posts).`);

    return recentItems.map(item => ({
      title: item.title[0],
      link: item.link[0],
      pubDate: item.pubDate[0],
      source: 'OpenAI Blog',
      description: item.description ? item.description[0].replace(/<[^>]*>/g, '').trim() : '',
      origin: 'OpenAI Official',
      type: 'news',
      channel: 'openai'
    }));
  } catch (error) {
    console.warn('[Scraper] Error fetching OpenAI official news:', error.message);
    return [];
  }
}

async function fetchHackerNews() {
  const oneDayAgo = Math.floor(Date.now() / 1000) - 86400;
  const url = `https://hn.algolia.com/api/v1/search?query=AI&tags=story&numericFilters=created_at_i>${oneDayAgo}&hitsPerPage=15`;

  try {
    console.log('[Scraper] Fetching Hacker News AI stories...');
    const response = await axios.get(url, {
      timeout: 15000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    const hits = response.data?.hits || [];

    return hits.map(hit => ({
      title: hit.title,
      link: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
      pubDate: new Date(hit.created_at_i * 1000).toUTCString(),
      source: hit.author,
      description: `${hit.points || 0} pts / ${hit.num_comments || 0} comments`,
      points: hit.points || 0,
      comments: hit.num_comments || 0,
      origin: 'Hacker News',
      type: 'hacker_news',
      channel: 'hacker_news'
    }));
  } catch (error) {
    console.error('[Scraper] Error fetching Hacker News:', error.message);
    return [];
  }
}

async function fetchGithubTrends() {
  const oneDayAgo = new Date(Date.now() - 86400000).toISOString().split('T')[0];
  const url = `https://api.github.com/search/repositories?q=topic:llm+pushed:>${oneDayAgo}&sort=stars&order=desc&per_page=10`;

  try {
    console.log('[Scraper] Fetching Github trending AI repositories...');
    const response = await axios.get(url, {
      timeout: 15000,
      headers: {
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
      }
    });
    const items = response.data?.items || [];

    return items.map(repo => ({
      title: repo.name,
      link: repo.html_url,
      pubDate: repo.updated_at,
      source: repo.owner.login,
      description: `★${repo.stargazers_count} | ${repo.description || 'No description'}`,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      origin: 'GitHub',
      type: 'github',
      channel: 'github'
    }));
  } catch (error) {
    console.error('[Scraper] Error fetching Github Trends:', error.message);
    return [];
  }
}

async function fetchITHomeNews() {
  const url = 'https://www.ithome.com/rss/';
  try {
    console.log('[Scraper] Fetching ITHome AI news RSS...');
    const response = await axios.get(url, {
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });

    if (typeof response.data !== 'string' || !response.data.includes('<rss')) {
      return [];
    }

    const result = await parseStringPromise(response.data);
    const items = result?.rss?.channel?.[0]?.item || [];

    const aiKeywords = /AI|大模型|人工智能|GPT|DeepSeek|深度求索|Janus|智能体|Agent|算力|英伟达|Nvidia|OpenAI|Claude|Anthropic|Gemini|Gemma|Google|Kimi|月之暗面|智谱|GLM|CogVideo|豆包|通义|Qwen|混元|MiniMax|Mimo|阶跃星辰|StepFun|百川|文心|Grok|xAI|Mistral|Llama|Perplexity|Cursor|多模态|Multimodal|推理模型/i;
    const aiItems = items.filter(item => {
      const title = item.title?.[0] || '';
      const desc = item.description?.[0] || '';
      const pubDate = item.pubDate?.[0];
      return (aiKeywords.test(title) || aiKeywords.test(desc)) && isRecentNews(pubDate, 36);
    }).slice(0, 20);

    return aiItems.map(item => ({
      title: item.title[0],
      link: item.link[0],
      pubDate: item.pubDate[0],
      source: 'IT之家',
      description: item.description ? item.description[0].replace(/<[^>]*>/g, '').trim() : '',
      origin: 'IT之家',
      type: 'news',
      channel: 'ithome'
    }));
  } catch (error) {
    console.warn('[Scraper] Error fetching ITHome news:', error.message);
    return [];
  }
}

/**
 * Gather all news items across channels with retry protection against network startup jitter
 */
export async function gatherAllNews() {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      console.log(`[Scraper] Gathering news from all channels (Attempt ${attempt}/${maxAttempts})...`);
      const [focusedZh, focusedEn, generalZh, generalEn, hnStories, githubRepos, openAiNews, itHomeNews] = await Promise.all([
        fetchFocusedLabsNews('zh-CN'),
        fetchFocusedLabsNews('en-US'),
        fetchGeneralAINews('zh-CN'),
        fetchGeneralAINews('en-US'),
        fetchHackerNews(),
        fetchGithubTrends(),
        fetchOpenAINews(),
        fetchITHomeNews()
      ]);

      const allRaw = [
        ...focusedZh,
        ...focusedEn,
        ...openAiNews,
        ...(itHomeNews || []),
        ...generalZh,
        ...generalEn,
        ...hnStories,
        ...githubRepos
      ];

      if (allRaw.length >= 5) {
        return allRaw;
      }

      console.warn(`[Scraper] Only fetched ${allRaw.length} items on attempt ${attempt}. Waiting 6s before retrying...`);
    } catch (err) {
      console.warn(`[Scraper] Attempt ${attempt} failed: ${err.message}`);
    }

    if (attempt < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 6000));
    }
  }
  return [];
}
