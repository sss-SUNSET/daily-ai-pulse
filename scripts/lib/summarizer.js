import axios from 'axios';
import https from 'https';
import { isGoogleRedirectLink } from './googleNews.js';
import { getActiveProxyUrl } from './proxy.js';

const SYSTEM_PROMPT = `你是一个专业的 AI 领域资深科技分析师和主编。请对提供的新闻候选数据进行提炼分析：
1. **去重与合并**：将多份报道的同一个事件合并为一个，并在 item 中标注对应源新闻的 "id"（整数数字）。
2. **分类**：将新闻分别归入四个板块：
   - \`industry\` (行业巨头 & 产业动态)：包括微软、OpenAI、Google、Meta、Nvidia、阿里、腾讯、字节跳动等巨头动态，商业合作，收购与投融资，算力基础设施。
   - \`research\` (前沿研究 & 核心模型)：最新的大语言模型、多模态模型、推理模型发布，核心算法论文，架构突破与基准测试。
   - \`opensource\` (开源生态 & 开发工具)：GitHub 热门 AI 项目，开源权重与代码，开发框架，Agent 工具链。
   - \`ethics\` (社会伦理 & 热点讨论)：AI 安全性，伦理争议，版权与政策监管，社区深度话题。
3. **翻译与摘要**：全部输出为中文。为每个条目编写 1-2 句极其精炼、易懂、突出核心要点的中文摘要。
4. **热度评估 (1-100)**：综合考量曝光度、多源印证与突破性，给出一个 1-100 的热度指数。若候选条目带有 \`"mentions": N\`（N >= 2），表示已预合并了 N 家不同媒体的同事件报道，应明显提高其热度；Hacker News 条目的 \`pts/comments\` 与 GitHub 的 \`★stars\` 也应作为客观热度参考。
5. **最高优先级跟踪偏好（国内外核心大模型与前沿实验室，候选 JSON 中带 \`"focus": true\` 的条目已由重点实验室渠道预筛选）**：
   - **国外核心阵营**：OpenAI (GPT/Sora/o1/Canvas)、Google (Gemini/Gemma)、Anthropic (Claude/Artifacts)、Meta (Llama)、xAI (Grok)、Mistral、Cursor、Perplexity 等；
   - **国内核心阵营**：DeepSeek (深度求索/Janus)、月之暗面 (Kimi)、MiniMax (Mimo/稀宇科技)、智谱 AI (GLM/CogVideo)、阿里 (通义千问/Qwen)、腾讯 (混元)、字节跳动 (豆包)、百度 (文心)、阶跃星辰 (StepFun)、百川智能等；
   - **核心重点事件**：只要出现上述国内外重点厂商/实验室的**新模型发布、多模态（视觉/语音/视频/端到端）API/功能上线、推理模型突破、开源模型权重、AI Agent（智能体）重磅更新**，必须**优先保留并大幅提升热度值（90-100）**，且确保在 \`overview\` (今日速览) 中第一条或置顶呈现！
6. **强一致性要求**：在 \`overview\` (今日最值得关注的 top 3 核心洞察或趋势) 中提到的所有事件，**必须且只能**在下方 \`categories\` 对应的某个分类 items 中有相对应的具体卡片。绝不允许在速览中提及但下方卡片缺失！
7. **严格时效性准则**：必须只收录过去 24-36 小时内最新发生的科技突发与发布。如果某条候选新闻属于陈旧历史资讯（如数周或数月前的历史事件），绝对不可收录进今日速览或分类列表中！

请严格返回符合以下 Schema 的标准 JSON 格式：
{
  "overview": [
    "今日最值得关注的 top 3 核心洞察或趋势（中文，每条一行）"
  ],
  "categories": {
    "industry": {
      "title": "行业巨头 & 产业动态",
      "items": [
        { "id": 0, "title": "合并提炼后的新闻标题", "summary": "1-2句的核心中文摘要", "hotness": 95 }
      ]
    },
    "research": {
      "title": "前沿研究 & 核心模型",
      "items": []
    },
    "opensource": {
      "title": "开源生态 & 开发工具",
      "items": []
    },
    "ethics": {
      "title": "社会伦理 & 热点讨论",
      "items": []
    }
  }
}`;

/**
 * Calibrate LLM-assigned hotness using objective cross-source mentions and community metrics.
 */
export function calibrateHotness(llmScore, original) {
  let score = Number(llmScore);
  if (!Number.isFinite(score)) score = 60;
  score = Math.round(Math.max(1, Math.min(100, score)));

  if (!original) return score;

  const mentions = Math.max(1, Number(original.mentionCount) || 1);
  if (mentions >= 2) {
    score += Math.min(8, (mentions - 1) * 2);
  }

  if (original.type === 'hacker_news' && typeof original.points === 'number') {
    if (original.points >= 500) score += 8;
    else if (original.points >= 200) score += 5;
    else if (original.points >= 100) score += 3;
    else if (original.points < 20) score -= 5;
  } else if (original.type === 'github' && typeof original.stars === 'number') {
    if (original.stars >= 50000) score += 6;
    else if (original.stars >= 10000) score += 4;
    else if (original.stars >= 2000) score += 2;
  }

  const isOfficial = original.channel === 'openai' || original.origin === 'OpenAI Official';
  if (original.type === 'news' && mentions === 1 && !original.isFocusedLab && !isOfficial && score > 85) {
    score -= 4;
  }

  return Math.max(1, Math.min(100, Math.round(score)));
}

/**
 * Restore original links and metadata into AI summary results using ID mapping or fuzzy title match.
 * Prioritizes direct non-Google links when multiple sources cover the same story, and calibrates hotness.
 */
export function hydrateParsedSummary(parsedData, rawData) {
  if (!parsedData || !parsedData.categories) return parsedData;

  const titleMap = new Map();
  rawData.forEach((raw) => {
    if (raw && raw.title) {
      const key = raw.title.toLowerCase().replace(/[\s\-_—|]+/g, '');
      const existing = titleMap.get(key);
      if (!existing || (isGoogleRedirectLink(existing.link) && !isGoogleRedirectLink(raw.link))) {
        titleMap.set(key, raw);
      }
    }
  });

  Object.keys(parsedData.categories).forEach(catKey => {
    const cat = parsedData.categories[catKey];
    if (cat && Array.isArray(cat.items)) {
      cat.items.forEach(item => {
        let original = null;
        if (typeof item.id === 'number' && rawData[item.id]) {
          original = rawData[item.id];
        } else if (item.title) {
          const normTitle = item.title.toLowerCase().replace(/[\s\-_—|]+/g, '');
          original = titleMap.get(normTitle);
          if (!original) {
            for (const [t, raw] of titleMap.entries()) {
              if (t.includes(normTitle) || normTitle.includes(t)) {
                original = raw;
                break;
              }
            }
          }
        }

        if (original && isGoogleRedirectLink(original.link) && original.title) {
          const normOrig = original.title.toLowerCase().replace(/[\s\-_—|]+/g, '').slice(0, 30);
          if (normOrig.length >= 8) {
            const directAlt = rawData.find(r =>
              r && r.link && !isGoogleRedirectLink(r.link) &&
              r.title && r.title.toLowerCase().replace(/[\s\-_—|]+/g, '').includes(normOrig)
            );
            if (directAlt) {
              original = directAlt;
            }
          }
        }

        if (original) {
          item.link = original.link;
          if (!item.source) {
            item.source = original.source || original.origin || 'AI News';
          }
          item.mentionCount = Math.max(1, Number(original.mentionCount) || 1);
          item.hotness = calibrateHotness(item.hotness, original);
        } else {
          if (!item.link || item.link.startsWith('#')) {
            item.link = rawData[0]?.link || 'https://news.google.com';
          }
          item.hotness = calibrateHotness(item.hotness, null);
        }
      });
    }
  });

  return parsedData;
}

/**
 * Generate a simulated summary for trial run without API key
 */
function generateFallbackSummary(rawData) {
  console.log('[AI Summarizer] Generating mock/simulated summaries for testing...');

  const result = {
    overview: [
      '今日 AI 新闻热点涵盖了 Google News、GitHub Trending 和 Hacker News 等多方渠道。',
      '由于未检测到有效的 LLM 配置，系统已自动切换至试运行模拟汇总模式。',
      '目前已成功接入联网数据源，可正常解析文章标题、链接，并依据点赞和收藏数智能计算了初始热度。'
    ],
    categories: {
      industry: { title: '行业巨头 & 产业动态', items: [] },
      research: { title: '前沿研究 & 核心模型', items: [] },
      opensource: { title: '开源生态 & 开发工具', items: [] },
      ethics: { title: '社会伦理 & 热点讨论', items: [] }
    }
  };

  rawData.forEach(item => {
    let cat = 'industry';
    const text = (item.title + ' ' + (item.description || '')).toLowerCase();

    if (text.includes('paper') || text.includes('research') || text.includes('study') || text.includes('dataset') || text.includes('math') || text.includes('science')) {
      cat = 'research';
    } else if (item.origin === 'GitHub' || text.includes('github') || text.includes('open source') || text.includes('code') || text.includes('tool') || text.includes('sdk')) {
      cat = 'opensource';
    } else if (text.includes('law') || text.includes('ethics') || text.includes('copyright') || text.includes('regulate') || text.includes('safety') || text.includes('policy')) {
      cat = 'ethics';
    }

    let hotness = 50;
    if (item.origin === 'GitHub') {
      hotness = Math.min(100, Math.floor(50 + (item.stars || 0) / 100));
    } else if (item.origin === 'Hacker News') {
      hotness = Math.min(100, Math.floor(40 + (item.points || 0) / 5));
    } else {
      hotness = Math.floor(60 + Math.random() * 30);
    }
    if ((item.mentionCount || 1) >= 2) {
      hotness = Math.min(100, hotness + Math.min(12, (item.mentionCount - 1) * 4));
    }

    let summaryText = item.description || '无详细描述。';
    if (summaryText.length > 150) {
      summaryText = summaryText.substring(0, 150) + '...';
    }

    result.categories[cat].items.push({
      title: item.title,
      summary: `[源自: ${item.origin}] ${summaryText}`,
      link: item.link,
      hotness
    });
  });

  Object.keys(result.categories).forEach(key => {
    result.categories[key].items.sort((a, b) => b.hotness - a.hotness);
    result.categories[key].items = result.categories[key].items.slice(0, 5);
  });

  return result;
}

/**
 * Prune raw scraped items to compact LLM payloads while preserving key ranking signals.
 */
export function pruneItemsForLLM(rawData) {
  const norm = (s) => (s || '').toLowerCase().replace(/[\s\-_—|.,:：]+/g, '');

  return rawData.map((item, idx) => {
    const title = item.title || '';
    const source = item.source || item.origin || '';
    const cleanDesc = (item.description || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

    const entry = { id: idx, title, source };

    // Drop snippet when empty or merely repeating the title + source (common in Google News RSS)
    const normDesc = norm(cleanDesc);
    const normTitle = norm(title);
    const isRedundant = !normDesc || (normTitle && (normDesc === normTitle || (normDesc.startsWith(normTitle) && normDesc.length <= normTitle.length + norm(source).length + 6)));
    if (!isRedundant) {
      entry.snippet = cleanDesc.slice(0, 120);
    }

    if (item.isFocusedLab) {
      entry.focus = true;
    }

    if ((item.mentionCount || 1) >= 2) {
      entry.mentions = item.mentionCount;
    }

    return entry;
  });
}

/**
 * Run the summary through LLM (OpenAI-compatible or Gemini) with Prefix Caching & ID Pruning
 */
export async function summarizeWithAI(rawData, options = {}) {
  const provider = (process.env.LLM_PROVIDER || '').toLowerCase();
  const requireLLM = Boolean(options.requireLLM);

  const prunedData = pruneItemsForLLM(rawData);

  const userPrompt = `请对以下新闻候选集进行去重、归类和提炼，必须严格输出纯 JSON：

\`\`\`json
${JSON.stringify(prunedData, null, 2)}
\`\`\``;

  if (provider === 'openai') {
    const apiKey = process.env.OPENAI_API_KEY;
    const baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
    const modelName = process.env.OPENAI_MODEL_NAME || 'gpt-4o-mini';

    if (!apiKey) {
      if (requireLLM) {
        throw new Error('OPENAI_API_KEY is not configured while --require-llm is enabled.');
      }
      console.warn('\n⚠️ [AI Summarizer] LLM_PROVIDER is set to "openai" but OPENAI_API_KEY is not configured in .env.');
      console.warn('Running in fallback mode with simulated AI summarization.\n');
      return generateFallbackSummary(rawData);
    }

    const enableThinking = process.env.ENABLE_THINKING === 'true';
    const thinkingEffort = (process.env.THINKING_EFFORT || 'low').toLowerCase();
    console.log(`[AI Summarizer] Calling OpenAI-compatible API (${baseUrl}) using model ${modelName} (Thinking Mode: ${enableThinking ? `Enabled [Effort: ${thinkingEffort}]` : 'Disabled'})...`);

    const payload = {
      model: modelName,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt }
      ]
    };

    if (enableThinking) {
      payload.thinking = { type: 'enabled' };
      payload.reasoning_effort = thinkingEffort;
    } else {
      payload.thinking = { type: 'disabled' };
      payload.temperature = 0.3;
    }

    const isDomesticOrLocal = /deepseek\.com|siliconflow\.cn|bigmodel\.cn|localhost|127\.0\.0\.1|192\.168\./i.test(baseUrl);
    const maxRetries = 4;
    const retryDelays = [5000, 10000, 15000, 20000];

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const hasProxy = Boolean(getActiveProxyUrl() || process.env.HTTPS_PROXY);
      const useProxy = (attempt % 2 === 0) && hasProxy;
      const requestConfig = {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        timeout: 180000
      };

      if (isDomesticOrLocal && !useProxy) {
        requestConfig.httpsAgent = new https.Agent({ rejectUnauthorized: false });
        requestConfig.proxy = false;
      }

      try {
        console.log(`[AI Summarizer] Sending request to ${baseUrl} (Attempt ${attempt}/${maxRetries}, Route: ${useProxy ? 'Proxy' : 'Direct'})...`);
        const response = await axios.post(`${baseUrl}/chat/completions`, payload, requestConfig);

        let text = response.data?.choices?.[0]?.message?.content;
        if (!text) {
          throw new Error(`Invalid response structure from LLM: ${JSON.stringify(response.data)}`);
        }
        text = text.replace(/```json/g, '').replace(/```/g, '').trim();

        try {
          const parsedData = JSON.parse(text);
          return hydrateParsedSummary(parsedData, rawData);
        } catch (parseError) {
          console.error('[AI Summarizer] JSON parsing error. Raw content returned by LLM was:');
          console.error(text);
          throw parseError;
        }
      } catch (error) {
        console.warn(`[AI Summarizer] Attempt ${attempt}/${maxRetries} failed: ${error.response?.data || error.message}`);
        if (attempt < maxRetries) {
          const delayMs = retryDelays[attempt - 1] || 5000;
          console.log(`[AI Summarizer] Retrying in ${delayMs / 1000}s...`);
          await new Promise(r => setTimeout(r, delayMs));
        } else {
          console.error(`[AI Summarizer] All ${maxRetries} retry attempts failed.`);
          throw new Error(`LLM API summarization failed after ${maxRetries} attempts: ${error.message}`);
        }
      }
    }
  } else if (provider === 'gemini') {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      if (requireLLM) {
        throw new Error('GEMINI_API_KEY is not configured while --require-llm is enabled.');
      }
      console.warn('\n⚠️ [AI Summarizer] LLM_PROVIDER is set to "gemini" but GEMINI_API_KEY is not configured in .env.');
      console.warn('Running in fallback mode with simulated AI summarization.\n');
      return generateFallbackSummary(rawData);
    }

    console.log('[AI Summarizer] Calling Gemini API for deduplication, hotness analysis, and summarization...');
    try {
      const { GoogleGenerativeAI } = await import('@google/generative-ai');
      const genAI = new GoogleGenerativeAI(apiKey);
      const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

      const result = await model.generateContent(`${SYSTEM_PROMPT}\n\n${userPrompt}`);
      const text = result.response.text().replace(/```json/g, '').replace(/```/g, '').trim();
      const parsedData = JSON.parse(text);
      return hydrateParsedSummary(parsedData, rawData);
    } catch (error) {
      console.error('[AI Summarizer] Error calling Gemini API:', error.message);
      throw new Error(`Gemini API summarization failed: ${error.message}`);
    }
  } else {
    if (requireLLM) {
      throw new Error('No valid LLM_PROVIDER configured while --require-llm is enabled.');
    }
    console.warn('\n⚠️ [AI Summarizer] No valid LLM_PROVIDER configured in .env (expected "openai" or "gemini").');
    console.warn('Running in fallback mode with simulated AI summarization.\n');
    return generateFallbackSummary(rawData);
  }
}
