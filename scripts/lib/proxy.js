import axios from 'axios';

let activeProxyUrl = null;
let HttpsProxyAgentClass = null;
let initialEnvProxies = null;

function captureInitialEnvProxies() {
  if (initialEnvProxies !== null) return initialEnvProxies;
  initialEnvProxies = [];
  if (process.env.HTTPS_PROXY) initialEnvProxies.push(process.env.HTTPS_PROXY);
  if (process.env.HTTP_PROXY && !initialEnvProxies.includes(process.env.HTTP_PROXY)) {
    initialEnvProxies.push(process.env.HTTP_PROXY);
  }
  return initialEnvProxies;
}

function createProxyAgent(proxyUrl) {
  if (!HttpsProxyAgentClass || !proxyUrl) return null;
  return new HttpsProxyAgentClass(proxyUrl, {
    rejectUnauthorized: false,
    keepAlive: true,
    maxSockets: 10
  });
}

export function getActiveProxyUrl() {
  return activeProxyUrl;
}

export function refreshGlobalProxyAgent() {
  if (activeProxyUrl && HttpsProxyAgentClass) {
    axios.defaults.httpsAgent = createProxyAgent(activeProxyUrl);
    axios.defaults.proxy = false;
  }
}

/**
 * Configure local HTTPS proxy with smart port detection and graceful fallback.
 * Safe to call multiple times (e.g. before retry attempts if network recovers).
 */
export async function setupProxy() {
  const configuredProxies = captureInitialEnvProxies();

  // On GitHub Actions without explicit proxy env, use direct connection immediately
  if (process.env.GITHUB_ACTIONS === 'true' && configuredProxies.length === 0) {
    activeProxyUrl = null;
    axios.defaults.httpsAgent = undefined;
    axios.defaults.proxy = false;
    console.log('[Proxy] GitHub Actions environment detected. Using direct connection.');
    return null;
  }

  const candidateProxies = [...configuredProxies];

  // Common local proxy ports (Clash Verge 7900 / 7897, Clash 7890, v2rayN 10809, etc.)
  const defaultProxies = [
    'http://127.0.0.1:7900',
    'http://127.0.0.1:7897',
    'http://127.0.0.1:7890',
    'http://127.0.0.1:10809',
    'http://127.0.0.1:10808'
  ];
  for (const p of defaultProxies) {
    if (!candidateProxies.includes(p)) candidateProxies.push(p);
  }

  let workingAgent = null;
  let workingProxy = null;

  try {
    const { HttpsProxyAgent } = await import('https-proxy-agent');
    HttpsProxyAgentClass = HttpsProxyAgent;
    for (const proxyUrl of candidateProxies) {
      try {
        const agent = createProxyAgent(proxyUrl);
        await axios.get('https://news.google.com/generate_204', {
          httpsAgent: agent,
          proxy: false,
          timeout: 4000,
          validateStatus: status => status < 400
        });
        workingAgent = agent;
        workingProxy = proxyUrl;
        break;
      } catch {
        // Try next candidate
      }
    }
  } catch (err) {
    console.warn('[Proxy] Failed to load HttpsProxyAgent:', err.message);
  }

  if (workingAgent) {
    activeProxyUrl = workingProxy;
    axios.defaults.httpsAgent = workingAgent;
    axios.defaults.proxy = false;
    console.log(`[Proxy] Global HTTPS proxy verified and enabled (keepAlive): ${workingProxy}`);
  } else {
    activeProxyUrl = null;
    axios.defaults.httpsAgent = undefined;
    delete process.env.HTTPS_PROXY;
    delete process.env.https_proxy;
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.ALL_PROXY;
    delete process.env.all_proxy;
    axios.defaults.proxy = false;
    console.warn('[Proxy] No reachable proxy found. Falling back to direct connection!');
  }

  return activeProxyUrl;
}
