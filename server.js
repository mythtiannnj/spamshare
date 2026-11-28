'use strict';

/**
 * ShareBoost Pro - Server v2.1
 * Node.js 18+ required
 *
 * Changelog vs v2.0:
 *  - FIXED: "Unable to resolve post ID" — now tries 4 strategies:
 *      1. Direct numeric extraction from URL
 *      2. Follow redirects (fb.watch / share/p links)
 *      3. Facebook mobile HTML scrape (og:url meta)
 *      4. traodoisub fallback resolver
 *  - Detailed diagnostic logs at every step
 *  - Better error messages that tell the user what to do
 *  - Concurrency-safe session snapshots
 *  - All previous v2.0 upgrades retained
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 5000;
const NODE_ENV = process.env.NODE_ENV || 'development';

/* ------------------------------------------------------------------ */
/*  CONFIG                                                            */
/* ------------------------------------------------------------------ */
const CONFIG = Object.freeze({
  RATE_LIMIT_WINDOW: 60_000,
  MAX_REQUESTS_PER_WINDOW: 30,
  REQUEST_TIMEOUT: 30_000,
  RETRY_ATTEMPTS: 3,
  RETRY_DELAY: 2_000,
  LOG_RETENTION_DAYS: 7,
  TIKTOK_CACHE_MS: 30_000,
  MAX_SESSIONS_PER_USER: 5,
  MAX_AMOUNT: 10_000,
  MIN_AMOUNT: 1,
  ENFORCED_DELAY_SEC: 2,
  SESSION_SNAPSHOT_PATH: path.join(__dirname, 'logs', 'sessions.json'),
  UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
});

/* ------------------------------------------------------------------ */
/*  STORES                                                            */
/* ------------------------------------------------------------------ */
const sessions = new Map();
const activeTimers = new Map();
const rateLimitMap = new Map();
const sessionLogs = new Map();
let tiktokCache = { data: null, ts: 0 };

/* ------------------------------------------------------------------ */
/*  UTILITIES                                                         */
/* ------------------------------------------------------------------ */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const genId = () => crypto.randomBytes(16).toString('hex');

function clampAmount(n) {
  const v = parseInt(n, 10);
  if (Number.isNaN(v) || v < CONFIG.MIN_AMOUNT || v > CONFIG.MAX_AMOUNT) return null;
  return v;
}

async function fetchWithRetry(url, options = {}, attempts = CONFIG.RETRY_ATTEMPTS) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.REQUEST_TIMEOUT);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (i < attempts - 1) await sleep(CONFIG.RETRY_DELAY);
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------------ */
/*  LOGGER                                                            */
/* ------------------------------------------------------------------ */
class Logger {
  static async log(sessionId, action, data = {}) {
    const entry = { ts: new Date().toISOString(), sessionId, action, data };
    if (!sessionLogs.has(sessionId)) sessionLogs.set(sessionId, []);
    const arr = sessionLogs.get(sessionId);
    arr.push(entry);
    if (arr.length > 500) arr.splice(0, arr.length - 500);

    if (arr.length % 50 === 0) {
      this._persist(sessionId).catch((e) =>
        console.error('[Logger] persist failed:', e.message)
      );
    }
    if (NODE_ENV !== 'production') {
      console.log(`[${action}] ${sessionId.slice(0, 8)}`, data);
    }
  }

  static async _persist(sessionId) {
    const logs = sessionLogs.get(sessionId);
    if (!logs) return;
    await fsp.mkdir('logs', { recursive: true });
    const file = path.join('logs', `session_${sessionId}_${Date.now()}.json`);
    await fsp.writeFile(file, JSON.stringify(logs.slice(-200), null, 2));
  }

  static getLogs(sessionId) {
    return sessionLogs.get(sessionId) || [];
  }
}

/* ------------------------------------------------------------------ */
/*  RATE LIMITER                                                      */
/* ------------------------------------------------------------------ */
class RateLimiter {
  static check(key) {
    const now = Date.now();
    const entry = rateLimitMap.get(key);

    if (!entry || now > entry.resetTime) {
      rateLimitMap.set(key, { count: 1, resetTime: now + CONFIG.RATE_LIMIT_WINDOW });
      return { allowed: true, remaining: CONFIG.MAX_REQUESTS_PER_WINDOW - 1 };
    }
    if (entry.count >= CONFIG.MAX_REQUESTS_PER_WINDOW) {
      return { allowed: false, remaining: 0, resetIn: entry.resetTime - now };
    }
    entry.count++;
    return { allowed: true, remaining: CONFIG.MAX_REQUESTS_PER_WINDOW - entry.count };
  }

  static getKey(req) {
    return req.headers['x-session-id'] || req.ip || 'anonymous';
  }
}

/* ------------------------------------------------------------------ */
/*  POST ID RESOLUTION — the whole reason for this rewrite            */
/* ------------------------------------------------------------------ */

/**
 * Extracts a numeric Facebook post/story/video/reel ID directly from a URL.
 * Returns null if the URL isn't already canonical.
 */
function extractIdFromUrl(url) {
  if (!url) return null;

  // Try the common canonical patterns first
  const patterns = [
    /story_fbid=(\d+)/i,
    /[?&]fbid=(\d+)/i,
    /\/posts\/(\d+)/i,
    /\/permalink\/(\d+)/i,
    /\/videos\/(\d+)/i,
    /\/reel\/(\d+)/i,
    /\/photo\/?\?fbid=(\d+)/i,
    /\/photo\.php\?fbid=(\d+)/i,
    /\/story\.php\?story_fbid=(\d+)/i,
    /\/share\/p\/([A-Za-z0-9]+)/i, // not numeric — handled separately below
  ];

  for (const re of patterns) {
    const m = url.match(re);
    if (m && m[1] && /^\d+$/.test(m[1])) return m[1];
  }
  return null;
}

/**
 * Follows redirects (fb.watch, share/p/, m.facebook.com/story.php, etc.)
 * and returns the final URL. Returns the original URL if resolution fails.
 */
async function followRedirects(url) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'user-agent': CONFIG.UA,
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(15_000),
    });
    return res.url || url;
  } catch (err) {
    console.warn('[followRedirects] failed:', err.message);
    return url;
  }
}

/**
 * Scrapes a Facebook post page for og:url or canonical link,
 * then extracts the post ID from it.
 */
async function scrapeFacebookForId(url) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'user-agent': CONFIG.UA,
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      console.warn('[scrapeFacebookForId] HTTP', res.status);
      return null;
    }

    const html = await res.text();

    // 1) og:url meta (most reliable)
    let m = html.match(/<meta\s+property="og:url"\s+content="([^"]+)"/i);
    if (m) {
      const id = extractIdFromUrl(m[1]);
      if (id) {
        console.log('[scrapeFacebookForId] ✅ og:url →', id);
        return id;
      }
    }

    // 2) canonical link
    m = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i);
    if (m) {
      const id = extractIdFromUrl(m[1]);
      if (id) {
        console.log('[scrapeFacebookForId] ✅ canonical →', id);
        return id;
      }
    }

    // 3) post_id / story_fbid inside inline JSON blobs
    m = html.match(/"post_id"\s*:\s*"(\d+)"/);
    if (m) {
      console.log('[scrapeFacebookForId] ✅ post_id JSON →', m[1]);
      return m[1];
    }
    m = html.match(/"story_fbid"\s*:\s*"(\d+)"/);
    if (m) {
      console.log('[scrapeFacebookForId] ✅ story_fbid JSON →', m[1]);
      return m[1];
    }

    return null;
  } catch (err) {
    console.warn('[scrapeFacebookForId] failed:', err.message);
    return null;
  }
}

/**
 * Final fallback: traodoisub resolver API.
 */
async function resolveViaTraodoisub(url) {
  try {
    const res = await fetchWithRetry('https://id.traodoisub.com/api.php', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': CONFIG.UA,
        origin: 'https://id.traodoisub.com',
        referer: 'https://id.traodoisub.com/',
      },
      body: `link=${encodeURIComponent(url)}`,
    });

    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      console.warn('[traodoisub] non-JSON response:', text.slice(0, 200));
      return null;
    }

    if (data.error) {
      console.warn('[traodoisub] API error:', data.error);
      return null;
    }
    if (data.id && /^\d+$/.test(String(data.id))) {
      console.log('[traodoisub] ✅ resolved →', data.id);
      return String(data.id);
    }
    return null;
  } catch (err) {
    console.warn('[traodoisub] failed:', err.message);
    return null;
  }
}

/**
 * MAIN resolver — tries strategies in order until one works.
 * Returns { id, source } on success, or throws a descriptive error.
 */
async function getPostID(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new PostIdError('URL is empty or invalid', 'EMPTY_URL');
  }

  let url = rawUrl.trim();

  // 1) Already canonical?
  let id = extractIdFromUrl(url);
  if (id) {
    console.log('[getPostID] ✅ direct extract →', id);
    return { id, source: 'direct' };
  }

  // 2) Follow redirects and retry extraction
  console.log('[getPostID] following redirects for:', url);
  const resolvedUrl = await followRedirects(url);
  if (resolvedUrl !== url) {
    console.log('[getPostID] redirect →', resolvedUrl);
    id = extractIdFromUrl(resolvedUrl);
    if (id) {
      console.log('[getPostID] ✅ post-redirect extract →', id);
      return { id, source: 'redirect' };
    }
    url = resolvedUrl;
  }

  // 3) Scrape the page itself
  console.log('[getPostID] scraping page HTML...');
  id = await scrapeFacebookForId(url);
  if (id) {
    return { id, source: 'scrape' };
  }

  // 4) Last resort: traodoisub
  console.log('[getPostID] falling back to traodoisub...');
  id = await resolveViaTraodoisub(url);
  if (id) {
    return { id, source: 'traodoisub' };
  }

  // All strategies failed — throw descriptive error
  throw new PostIdError(
    'Unable to resolve post ID. The URL may be private, deleted, friends-only, ' +
      'a "share/p/" link that Facebook blocks bots from, or a profile URL without a post. ' +
      'Please use the canonical post URL (e.g. https://www.facebook.com/username/posts/1234567890).',
    'UNRESOLVABLE'
  );
}

class PostIdError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'PostIdError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/*  FACEBOOK HELPERS                                                  */
/* ------------------------------------------------------------------ */
async function getAccessToken(cookie) {
  const headers = {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
    cookie,
    referer: 'https://www.facebook.com/',
    'user-agent': CONFIG.UA,
  };

  try {
    const res = await fetchWithRetry(
      'https://business.facebook.com/content_management',
      { headers },
      CONFIG.RETRY_ATTEMPTS
    );
    const html = await res.text();
    const match = html.match(/"accessToken":"([^"]+)"/);
    return match?.[1] || null;
  } catch (err) {
    console.error('[getAccessToken]', err.message);
    return null;
  }
}

async function convertCookie(cookie) {
  try {
    if (typeof cookie === 'string') {
      let parsed;
      try {
        parsed = JSON.parse(cookie);
      } catch {
        if (cookie.includes('=')) return cookie;
        throw new Error('Cookie string has no "=" — not a valid cookie header');
      }
      if (!Array.isArray(parsed)) throw new Error('Cookie JSON must be an array');
      return appstateToCookieString(parsed);
    }
    if (Array.isArray(cookie)) return appstateToCookieString(cookie);
    throw new Error('Cookie must be array or JSON string');
  } catch (err) {
    console.error('[convertCookie]', err.message);
    return null;
  }
}

function appstateToCookieString(arr) {
  const sb = arr.find((c) => c.key === 'sb');
  if (!sb) throw new Error("Appstate missing 'sb' key — invalid appstate JSON");
  return `sb=${sb.value}; ${arr
    .filter((c) => c.key !== 'sb')
    .map((c) => `${c.key}=${c.value}`)
    .join('; ')}`;
}

/* ------------------------------------------------------------------ */
/*  EXPRESS MIDDLEWARE                                                */
/* ------------------------------------------------------------------ */
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use((req, res, next) => {
  req.id = crypto.randomBytes(6).toString('hex');
  req._start = Date.now();
  res.setHeader('X-Request-Id', req.id);
  res.on('finish', () => {
    if (NODE_ENV !== 'test') {
      const ms = Date.now() - req._start;
      console.log(`${req.method} ${req.originalUrl} → ${res.statusCode} (${ms}ms) [${req.id}]`);
    }
  });
  next();
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', etag: true }));

/* ------------------------------------------------------------------ */
/*  TIKTOK                                                            */
/* ------------------------------------------------------------------ */
async function fetchRandomTikTok() {
  try {
    const res = await fetchWithRetry(
      'https://betadash-shoti-yazky.vercel.app/shotizxx?apikey=shipazu'
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data?.shotiurl) return { success: true, video: { url: data.shotiurl } };
    throw new Error('Missing shotiurl in response');
  } catch (err) {
    console.error('[TikTok]', err.message);
    return { success: false, error: err.message };
  }
}

/* ------------------------------------------------------------------ */
/*  API ROUTES — SESSIONS                                             */
/* ------------------------------------------------------------------ */
app.get('/api/sessions/summary', (req, res) => {
  const list = Array.from(sessions.values()).map((s) => ({
    sessionId: s.sessionId,
    postId: s.postId,
    status: s.status,
    sharedCount: s.count,
    targetAmount: s.target,
    url: s.url,
    startTime: s.startTime,
  }));

  const totals = { totalShares: 0, activeSessions: 0, completedSessions: 0, totalSessions: list.length };
  for (const s of list) {
    totals.totalShares += s.sharedCount || 0;
    if (s.status === 'running') totals.activeSessions++;
    if (s.status === 'completed') totals.completedSessions++;
  }
  res.json({ success: true, sessions: list, totals });
});

app.get('/api/total', (req, res) => {
  const data = Array.from(sessions.values()).map((s) => ({
    sessionId: s.sessionId,
    url: s.url,
    sharedCount: s.count,
    targetAmount: s.target,
    postId: s.postId,
    status: s.status,
    progress: ((s.count / s.target) * 100).toFixed(2),
    startTime: s.startTime,
    estimatedCompletion: s.estimatedCompletion,
    error: s.error || null,
  }));
  res.json({ success: true, activeSessions: sessions.size, sessions: data, timestamp: new Date().toISOString() });
});

app.get('/api/session/:sessionId', (req, res) => {
  const s = sessions.get(req.params.sessionId);
  if (!s) return res.status(404).json({ success: false, error: 'Session not found' });
  const { cookies, accessToken, ...safe } = s;
  res.json({ success: true, session: safe });
});

app.get('/api/session/:sessionId/logs', (req, res) => {
  const logs = Logger.getLogs(req.params.sessionId);
  res.json({ success: true, sessionId: req.params.sessionId, logs, totalLogs: logs.length });
});

app.delete('/api/session/:sessionId', async (req, res) => {
  const { sessionId } = req.params;
  if (!sessions.has(sessionId)) return res.status(404).json({ success: false, error: 'Session not found' });
  await stopSharing(sessionId);
  sessions.delete(sessionId);
  res.json({ success: true, message: 'Session stopped' });
});

/* ------------------------------------------------------------------ */
/*  API ROUTES — TIKTOK                                               */
/* ------------------------------------------------------------------ */
app.get('/api/tiktok/random', async (req, res) => {
  const now = Date.now();
  if (tiktokCache.data && now - tiktokCache.ts < CONFIG.TIKTOK_CACHE_MS) {
    return res.json(tiktokCache.data);
  }
  const result = await fetchRandomTikTok();
  if (result.success) {
    tiktokCache = { data: result, ts: now };
    return res.json(result);
  }
  res.json({
    success: true,
    video: {
      url: 'https://v16m.tiktokcdn-us.com/5df5e84d2402e0ba15dfa7680934a925/6a1af973/video/tos/alisg/tos-alisg-pve-0037c001/ogfjIIpt4fwX0siphQCyEjV6APFvDOAeUbDgbE/?a=1233&bti=OUBzOTg7QGo6OjZAL3AjLTAzYCMxNDNg&&bt=1105&ft=kLx3-yt4ZZo0PDFqad3aQ9ATU~j6JE.C~&mime_type=video_mp4',
    },
  });
});

/* ------------------------------------------------------------------ */
/*  API ROUTES — SHARE                                                */
/* ------------------------------------------------------------------ */
function parseShareRequest(payload) {
  const { cookie, link, url, amount, delay } = payload;
  const linkValue = link || url;
  if (!cookie) return { error: 'cookie required' };
  if (!linkValue) return { error: 'link/url required' };

  const shareAmount = clampAmount(amount);
  if (!shareAmount) return { error: `amount must be ${CONFIG.MIN_AMOUNT}–${CONFIG.MAX_AMOUNT}` };

  let shareDelay = CONFIG.ENFORCED_DELAY_SEC;
  if (delay) {
    const d = parseInt(delay, 10);
    if (!Number.isNaN(d) && d > 0) shareDelay = d;
  }
  return { cookie, link: linkValue, amount: shareAmount, delay: shareDelay };
}

async function startSession({ cookie, link, amount, delay }, req, res) {
  const rlKey = RateLimiter.getKey(req);
  const limit = RateLimiter.check(rlKey);
  if (!limit.allowed) {
    return res.status(429).json({ success: false, error: 'Rate limit exceeded', retryIn: limit.resetIn });
  }

  const userSessions = Array.from(sessions.values()).filter(
    (s) => s.ownerKey === rlKey && s.status === 'running'
  );
  if (userSessions.length >= CONFIG.MAX_SESSIONS_PER_USER) {
    return res.status(429).json({
      success: false,
      error: `Max ${CONFIG.MAX_SESSIONS_PER_USER} concurrent sessions per user`,
    });
  }

  const cookies = await convertCookie(cookie);
  if (!cookies) {
    return res.status(400).json({ success: false, error: 'Invalid cookie format. Provide appstate JSON array or a raw cookie header string.' });
  }

  const sessionId = genId();
  try {
    const result = await share(cookies, link, amount, delay, sessionId, rlKey);
    res.json({
      success: true,
      sessionId: result.sessionId,
      link,
      amount,
      delay,
      postId: result.postId,
      postIdSource: result.postIdSource,
      estimatedCompletion: result.estimatedCompletion,
      message: `Sharing started (${delay}s interval)`,
      rateLimitRemaining: limit.remaining,
    });
  } catch (err) {
    if (err instanceof PostIdError) {
      return res.status(400).json({ success: false, error: err.message, code: err.code });
    }
    console.error('[share]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

app.post('/api/submit', async (req, res) => {
  const parsed = parseShareRequest({ ...req.body, link: req.body.url });
  if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
  parsed.delay = CONFIG.ENFORCED_DELAY_SEC;
  await startSession(parsed, req, res);
});

app.get('/api/share', async (req, res) => {
  const cookieHeader = req.headers.cookie || req.headers['x-cookie'];
  if (!cookieHeader) {
    return res.status(400).json({ success: false, error: 'Cookies required via Cookie or x-cookie header' });
  }
  const parsed = parseShareRequest({ ...req.query, cookie: cookieHeader });
  if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
  await startSession(parsed, req, res);
});

app.get('/ap/share', async (req, res) => {
  const parsed = parseShareRequest(req.query);
  if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
  await startSession(parsed, req, res);
});

/* ------------------------------------------------------------------ */
/*  API ROUTES — HEALTH / METRICS                                     */
/* ------------------------------------------------------------------ */
app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    env: NODE_ENV,
    version: '2.1.0',
    node: process.version,
    uptime: process.uptime(),
    memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    activeSessions: sessions.size,
    timestamp: new Date().toISOString(),
    endpoints: {
      ap_share: '/ap/share?cookie=...&link=...&amount=...&delay=2',
      api_share: '/api/share?link=...&amount=... (cookie via header)',
      submit: 'POST /api/submit',
      sessions: '/api/sessions/summary',
      logs: '/api/session/:sessionId/logs',
      tiktok: '/api/tiktok/random',
      metrics: '/api/metrics',
      resolve: 'POST /api/resolve { url } — test the post-ID resolver',
    },
  });
});

app.get('/api/metrics', (req, res) => {
  let totalShares = 0, running = 0, completed = 0, failed = 0;
  for (const s of sessions.values()) {
    totalShares += s.count || 0;
    if (s.status === 'running') running++;
    else if (s.status === 'completed') completed++;
    else if (s.status === 'failed') failed++;
  }
  res.json({
    success: true,
    sessions: { total: sessions.size, running, completed, failed },
    shares: { total: totalShares },
    rateLimited: rateLimitMap.size,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

/**
 * Diagnostic endpoint — test the resolver without starting a full share.
 * POST /api/resolve { "url": "https://..." }
 */
app.post('/api/resolve', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ success: false, error: 'url required' });
  try {
    const result = await getPostID(url);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message,
      code: err.code || 'UNKNOWN',
    });
  }
});

/* ------------------------------------------------------------------ */
/*  CORE: share()                                                     */
/* ------------------------------------------------------------------ */
async function share(cookies, url, amount, interval, sessionId, ownerKey) {
  const { id: postId, source: postIdSource } = await getPostID(url);

  const accessToken = await getAccessToken(cookies);
  if (!accessToken) {
    throw new Error('Unable to resolve access token. Your cookie may be expired or invalid. Re-export your appstate from facebook.com.');
  }

  const start = Date.now();
  const estComplete = new Date(start + amount * interval * 1000).toISOString();

  const session = {
    sessionId,
    ownerKey,
    url,
    postId,
    postIdSource,
    count: 0,
    target: amount,
    status: 'running',
    startTime: new Date().toISOString(),
    estimatedCompletion: estComplete,
    error: null,
    cookies,
    accessToken,
    interval,
  };
  sessions.set(sessionId, session);

  await Logger.log(sessionId, 'session_started', { url, amount, interval, postId, postIdSource });

  let sharedCount = 0;
  let consecutiveErrors = 0;

  const sharePost = async () => {
    if (!sessions.has(sessionId)) return;

    try {
      const res = await fetch(
        `https://graph.facebook.com/me/feed?link=https://m.facebook.com/${postId}&published=0&access_token=${accessToken}`,
        {
          method: 'POST',
          headers: {
            accept: '*/*',
            cookie: cookies,
            'user-agent': CONFIG.UA,
          },
          signal: AbortSignal.timeout(CONFIG.REQUEST_TIMEOUT),
        }
      );

      if (res.ok) {
        sharedCount++;
        consecutiveErrors = 0;
        const s = sessions.get(sessionId);
        if (s) {
          s.count = sharedCount;
          s.status = sharedCount >= amount ? 'completed' : 'running';
        }
        await Logger.log(sessionId, 'share_success', { count: sharedCount, total: amount });

        if (sharedCount >= amount) {
          await stopSharing(sessionId);
          await Logger.log(sessionId, 'session_completed', { totalShared: sharedCount });
        }
      } else {
        throw new Error(`Facebook HTTP ${res.status}`);
      }
    } catch (err) {
      consecutiveErrors++;
      await Logger.log(sessionId, 'share_error', { error: err.message, consecutiveErrors });

      if (consecutiveErrors >= 5) {
        await stopSharing(sessionId);
        const s = sessions.get(sessionId);
        if (s) {
          s.status = 'failed';
          s.error = `Stopped after ${consecutiveErrors} consecutive errors: ${err.message}`;
        }
        await Logger.log(sessionId, 'session_stopped_due_to_errors', { errorCount: consecutiveErrors });
      }
    }
  };

  const intervalTimer = setInterval(sharePost, interval * 1000);
  const timeoutTimer = setTimeout(() => {
    const s = sessions.get(sessionId);
    if (s && s.count < amount) {
      stopSharing(sessionId);
      s.status = 'timeout';
      s.error = 'Session timed out before completion';
    }
  }, amount * interval * 1000 + 60_000);

  activeTimers.set(sessionId, { intervalTimer, timeoutTimer });

  return { sessionId, postId, postIdSource, estimatedCompletion: estComplete };
}

async function stopSharing(sessionId) {
  const t = activeTimers.get(sessionId);
  if (t) {
    clearInterval(t.intervalTimer);
    clearTimeout(t.timeoutTimer);
    activeTimers.delete(sessionId);
  }
  await Logger.log(sessionId, 'session_stopped', {});
}

/* ------------------------------------------------------------------ */
/*  HTML ROUTES                                                       */
/* ------------------------------------------------------------------ */
const pages = ['index', 'logs', 'api-docs', 'tutorial', 'profile', '404', '500', 'dashboard'];
for (const name of pages) {
  app.get(`/${name}.html`, (req, res, next) => {
    const file = path.join(__dirname, 'public', `${name}.html`);
    res.sendFile(file, (err) => (err ? next() : undefined));
  });
}
app.get('/', (req, res) => res.redirect('/index.html'));

/* ------------------------------------------------------------------ */
/*  404 & 500                                                         */
/* ------------------------------------------------------------------ */
app.use((req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/ap/')) {
    return res.status(404).json({ success: false, error: 'Endpoint not found', path: req.path, requestId: req.id });
  }
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'), (err) => {
    if (err) res.status(404).send('404 Not Found');
  });
});

app.use((err, req, res, _next) => {
  console.error(`[ERROR][${req.id}]`, err);
  if (req.path.startsWith('/api/') || req.path.startsWith('/ap/')) {
    return res.status(500).json({
      success: false,
      error: 'Internal server error',
      message: NODE_ENV === 'production' ? 'Server error' : err.message,
      requestId: req.id,
    });
  }
  res.status(500).sendFile(path.join(__dirname, 'public', '500.html'), (e) => {
    if (e) res.status(500).send('500 Internal Server Error');
  });
});

/* ------------------------------------------------------------------ */
/*  BACKGROUND JOBS                                                    */
/* ------------------------------------------------------------------ */
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions.entries()) {
    const age = now - new Date(s.startTime).getTime();
    const done = ['completed', 'failed', 'timeout'].includes(s.status);
    if (done && age > 24 * 3600 * 1000) {
      sessions.delete(id);
      sessionLogs.delete(id);
    }
  }
  for (const [k, v] of rateLimitMap.entries()) {
    if (now > v.resetTime) rateLimitMap.delete(k);
  }
}, 3600 * 1000).unref();

setInterval(async () => {
  try {
    await fsp.mkdir('logs', { recursive: true });
    const snapshot = Array.from(sessions.values()).map(({ cookies, accessToken, ...rest }) => rest);
    await fsp.writeFile(CONFIG.SESSION_SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2));
  } catch (e) {
    console.error('[snapshot]', e.message);
  }
}, 5 * 60 * 1000).unref();

/* ------------------------------------------------------------------ */
/*  GRACEFUL SHUTDOWN                                                  */
/* ------------------------------------------------------------------ */
let server;
function shutdown(signal) {
  console.log(`\n${signal} received – shutting down…`);
  for (const [id] of activeTimers) stopSharing(id).catch(() => {});
  server.close(() => {
    console.log('HTTP server closed');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

/* ------------------------------------------------------------------ */
/*  START                                                             */
/* ------------------------------------------------------------------ */
async function start() {
  await fsp.mkdir('logs', { recursive: true });
  server = app.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════════════════════════════╗
║           SHAREBOOST PRO  ·  v2.1  (PostID Fix)               ║
╠══════════════════════════════════════════════════════════════╣
║  🚀  Port       : ${String(PORT).padEnd(42)}║
║  🌐  Dashboard  : http://localhost:${PORT}/index.html         ║
║  🧪  Test ID    : POST /api/resolve { "url": "..." }          ║
║  📊  Health     : http://localhost:${PORT}/api/health         ║
║  📈  Metrics    : http://localhost:${PORT}/api/metrics        ║
╚══════════════════════════════════════════════════════════════╝
`);
  });
}

if (require.main === module) start();
module.exports = { app, start, getPostID };