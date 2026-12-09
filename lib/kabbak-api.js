const axios = require('axios');
const userStore = require('./user-store');

const API_BASE = process.env.KABBAK_API_URL || 'http://localhost:3100/api/v1';
const API_KEY = process.env.KABBAK_API_KEY || '';
const REQUEST_TIMEOUT_MS = 15000;

// 429 handling: the API rate-limits and locks out by client IP, and the bot
// usually reaches it from loopback/LAN, so it can be limited too. Retry a
// bounded number of times, waiting for Retry-After when the API sends it.
const RATE_LIMIT_MAX_RETRIES = Math.max(0, Number(process.env.KABBAK_API_429_MAX_RETRIES ?? 2) || 0);
const RATE_LIMIT_MAX_WAIT_MS = Math.max(0, Number(process.env.KABBAK_API_429_MAX_WAIT_MS ?? 5000) || 0);
const RATE_LIMIT_BASE_WAIT_MS = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Retry-After is seconds or an HTTP date. Returns ms, or null when absent/invalid.
function parseRetryAfterMs(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.ceil(Number(raw) * 1000);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

function rateLimitWaitMs(error, attempt) {
  const headers = error.response?.headers || {};
  const fromHeader = parseRetryAfterMs(headers['retry-after']);
  if (fromHeader !== null) return fromHeader;
  const reset = Number(headers['ratelimit-reset']);
  if (Number.isFinite(reset) && reset > 0) return Math.ceil(reset * 1000);
  return RATE_LIMIT_BASE_WAIT_MS * 2 ** attempt;
}

// Runs an axios request; on HTTP 429 waits and retries up to
// RATE_LIMIT_MAX_RETRIES times. Gives up (throws the 429) when the requested
// wait is longer than RATE_LIMIT_MAX_WAIT_MS, so chat replies are not stalled.
async function requestWithRateLimitRetry(send) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (error.response?.status !== 429 || attempt >= RATE_LIMIT_MAX_RETRIES) {
        throw error;
      }
      const waitMs = rateLimitWaitMs(error, attempt);
      if (waitMs > RATE_LIMIT_MAX_WAIT_MS) {
        throw error;
      }
      await sleep(waitMs);
    }
  }
}

function apiHeaders(apiKey) {
  const key = String(apiKey || API_KEY || '').trim();
  return key ? { 'x-api-key': key } : {};
}

function isPersonalKey(apiKey) {
  const key = String(apiKey || '').trim();
  const botKey = String(API_KEY || '').trim();
  return Boolean(key) && key !== botKey;
}

function resolveUserApiKey(userId) {
  return userStore.getApiKey(userId) || API_KEY;
}

function tagApiError(error, { status, code, personal } = {}) {
  error.httpStatus = Number.isInteger(status) ? status : undefined;
  error.authFailure = status === 401 || status === 403;
  error.networkFailure = code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT' || code === 'ECONNABORTED';
  error.personalKey = Boolean(personal);
  return error;
}

function friendlyApiError(err, usedPersonalKey) {
  const status = err.response?.status;
  const code = err.code;
  const errorCode = String(err.response?.data?.error || '');
  const accessDenied = status === 403 && errorCode && errorCode !== 'invalid_api_key' && errorCode !== 'api_key_required';
  if (accessDenied) {
    const msg = err.response?.data?.message || 'You do not have access to that.';
    const error = tagApiError(new Error(msg), { status, personal: usedPersonalKey });
    error.authFailure = false;
    return error;
  }
  if (status === 401 || status === 403) {
    return tagApiError(new Error(usedPersonalKey
      ? 'Your saved API key was rejected. Update it with **/kabbak api login**.'
      : 'The bot could not authenticate with KABBAK. Save your own key with **/kabbak api login**.'), { status, personal: usedPersonalKey });
  }
  if (status === 429) {
    return tagApiError(new Error('KABBAK is rate-limiting requests. Wait a moment and try again.'), { status });
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT' || code === 'ECONNABORTED') {
    return tagApiError(new Error('Could not reach the KABBAK API right now. Try again in a moment.'), { code });
  }
  const msg = err.response?.data?.message || err.response?.data?.error || err.message;
  return tagApiError(new Error(msg || 'API request failed.'), { status });
}

async function apiGet(path, params = {}, apiKey = API_KEY) {
  try {
    const res = await requestWithRateLimitRetry(() => axios.get(`${API_BASE}${path}`, {
      params,
      timeout: REQUEST_TIMEOUT_MS,
      headers: apiHeaders(apiKey),
    }));
    return res.data;
  } catch (err) {
    throw friendlyApiError(err, isPersonalKey(apiKey));
  }
}

async function apiPatch(path, body = {}, apiKey = API_KEY) {
  try {
    const res = await requestWithRateLimitRetry(() => axios.patch(`${API_BASE}${path}`, body, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: apiHeaders(apiKey),
    }));
    return res.data;
  } catch (err) {
    throw friendlyApiError(err, isPersonalKey(apiKey));
  }
}

async function verifyApiKey(apiKey) {
  const key = String(apiKey || '').trim();
  if (key.length < 4) {
    throw new Error('That does not look like an API key. Paste the full key from KABBAK.');
  }
  let payload;
  try {
    const res = await requestWithRateLimitRetry(() => axios.get(`${API_BASE}/health`, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: apiHeaders(key),
    }));
    payload = res.data?.data || res.data || {};
  } catch (err) {
    throw friendlyApiError(err, true);
  }
  const auth = payload.auth || {};
  if (auth.authenticated !== true) {
    throw new Error('That API key was not accepted. Check it and try again.');
  }
  let profile = null;
  try {
    const profRes = await requestWithRateLimitRetry(() => axios.get(`${API_BASE}/profile`, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: apiHeaders(key),
    }));
    profile = profRes.data?.data || profRes.data || null;
  } catch (_error) {
    profile = null;
  }
  return {
    name: String(auth.name || profile?.authName || profile?.displayName || '').trim(),
    clientId: String(auth.clientId || '').trim(),
    accessLevel: String(auth.accessLevel || '').trim(),
    profile,
  };
}

// Asset URLs never carry the API key. They are posted to chat platforms (Discord
// stores embed URLs in the message and its proxy fetches them), so a key in the
// query string leaks to everyone who can see the message. The bot downloads the
// bytes itself with the key in a header and uploads them as an attachment.
// `includeKey` is accepted for backwards compatibility and ignored.
function buildAssetUrl(assetPath, _options = {}) {
  let relative = String(assetPath || '').trim();
  try {
    relative = decodeURIComponent(relative);
  } catch (_error) {
    // already decoded
  }
  relative = relative.replace(/^\/+/, '').replace(/^asset\//i, '');
  if (!relative) return '';
  const encoded = relative.split(/[/\\]+/).filter(Boolean).map(encodeURIComponent).join('/');
  const base = String(API_BASE || '').replace(/\/+$/, '');
  return `${base}/assets/${encoded}`;
}

const KEY_QUERY_PARAMS = ['apikey', 'api_key', 'key', 'x-api-key', 'token', 'access_token'];

// True when a URL carries something that looks like a credential in its query.
function urlHasCredential(url) {
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.username || parsed.password) return true;
    for (const name of parsed.searchParams.keys()) {
      if (KEY_QUERY_PARAMS.includes(name.toLowerCase())) return true;
    }
    return false;
  } catch (_error) {
    return false;
  }
}

function apiOrigin() {
  try {
    return new URL(String(API_BASE || '')).origin;
  } catch (_error) {
    return '';
  }
}

// The key header is only sent to the configured API, never to other hosts an
// asset URL might point at.
function isApiUrl(url) {
  try {
    const origin = apiOrigin();
    return Boolean(origin) && new URL(String(url || '')).origin === origin;
  } catch (_error) {
    return false;
  }
}

const ASSET_MAX_BYTES = 20_000_000;
// Discord's default upload limit is 10 MB (8 MB on older servers); keep chat
// attachments under it.
const ATTACHMENT_MAX_BYTES = Math.max(
  64_000,
  Number(process.env.KABBAK_ATTACHMENT_MAX_BYTES ?? 8_000_000) || 8_000_000,
);

async function fetchAsset(url, { maxBytes = ASSET_MAX_BYTES, apiKey = API_KEY } = {}) {
  const target = String(url || '').trim();
  if (!target) throw new Error('missing asset url');
  const sendKey = isApiUrl(target);
  const res = await requestWithRateLimitRetry(() => axios.get(target, {
    responseType: 'arraybuffer',
    timeout: 30000,
    maxContentLength: maxBytes,
    maxBodyLength: maxBytes,
    // A redirect would carry the x-api-key header to wherever it points.
    maxRedirects: sendKey ? 0 : 3,
    headers: {
      ...(sendKey ? apiHeaders(apiKey) : {}),
      Accept: 'image/png,image/jpeg,image/*,*/*',
    },
  }));
  const buffer = Buffer.from(res.data || []);
  if (buffer.length < 32) throw new Error('empty asset');
  if (buffer.length > maxBytes) throw new Error('asset too large');
  const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType.includes('json') || contentType.includes('text/html')) {
    throw new Error(`asset was ${contentType || 'not an image'}`);
  }
  return { buffer, contentType };
}

async function fetchAssetBuffer(url, options = {}) {
  const { buffer } = await fetchAsset(url, options);
  return buffer;
}

const IMAGE_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

function sniffImageType(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

// Downloads an image (key in a header, API origin only) and returns a chat
// attachment `{ name, buffer, contentType }`, or null if it is missing, not an
// image, or larger than ATTACHMENT_MAX_BYTES.
async function fetchImageAttachment(url, baseName = 'image', apiKey = API_KEY) {
  if (!url) return null;
  try {
    const { buffer, contentType } = await fetchAsset(url, { maxBytes: ATTACHMENT_MAX_BYTES, apiKey });
    const type = IMAGE_EXTENSIONS[contentType] ? contentType : sniffImageType(buffer);
    if (!IMAGE_EXTENSIONS[type]) return null;
    const safeBase = String(baseName || 'image').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'image';
    return { name: `${safeBase}.${IMAGE_EXTENSIONS[type]}`, buffer, contentType: type };
  } catch (error) {
    console.warn('[api] image attachment failed:', error?.message || error);
    return null;
  }
}

// Card extras for an image: `{ imageUrl: 'attachment://…', attachment }`, or {}
// when the image can't be fetched. Never returns a key-bearing URL.
async function imageAttachmentExtras(url, baseName, apiKey = API_KEY) {
  const attachment = await fetchImageAttachment(url, baseName, apiKey);
  return attachment ? { imageUrl: `attachment://${attachment.name}`, attachment } : {};
}

async function resolveCardImage(cardId, deckId, apiKey = API_KEY) {
  try {
    const params = {};
    const deck = String(deckId || '').trim();
    if (deck) params.deckId = deck;
    const data = await apiGet(`/tarot/cards/${encodeURIComponent(cardId)}/image`, params, apiKey);
    const info = data.data || data;
    if (!info?.found) return { url: '', displayName: '' };
    return {
      url: buildAssetUrl(info.assetPath),
      displayName: String(info.displayName || '').trim(),
    };
  } catch (_error) {
    return { url: '', displayName: '' };
  }
}

async function resolveCardImageUrl(cardId, deckId) {
  const image = await resolveCardImage(cardId, deckId);
  return image.url || '';
}

function absoluteApiUrl(urlPath) {
  const value = String(urlPath || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  const base = String(API_BASE || '').replace(/\/+$/, '');
  const origin = base.replace(/\/api\/v1$/i, '');
  if (value.startsWith('/')) return `${origin}${value}`;
  return `${base}/${value.replace(/^\/+/, '')}`;
}

function fontFileUrl(file) {
  const relative = String(file || '').trim();
  if (!relative) return '';
  if (/^https?:\/\//i.test(relative) || relative.startsWith('/')) return absoluteApiUrl(relative);
  const assetPath = relative.startsWith('assets/')
    ? relative.slice('assets/'.length)
    : `fonts/${relative.replace(/^\/+/, '')}`;
  return buildAssetUrl(assetPath, { includeKey: false });
}

let fontCatalogPromise = null;

async function listFonts(apiKey = API_KEY) {
  if (!fontCatalogPromise) {
    fontCatalogPromise = apiGet('/fonts', {}, apiKey)
      .then((data) => {
        const catalog = data.data || data || {};
        const families = Array.isArray(catalog.families) ? catalog.families : [];
        return {
          ...catalog,
          families: families.map((family) => ({
            ...family,
            files: (Array.isArray(family.files) ? family.files : []).map((file) => ({
              ...file,
              absoluteUrl: fontFileUrl(file.url || file.file),
            })),
          })),
        };
      })
      .catch((error) => {
        fontCatalogPromise = null;
        throw error;
      });
  }
  return fontCatalogPromise;
}

function fontSymbol(catalog, script, group, key) {
  const families = Array.isArray(catalog?.families) ? catalog.families : [];
  const family = families.find((entry) => Array.isArray(entry?.scripts) && entry.scripts.includes(script));
  const table = family?.symbols?.[group];
  if (table && table[String(key)]) return String(table[String(key)]);
  const binary = family?.symbols?.binary;
  return binary ? String(binary[String(key)] || '') : '';
}

module.exports = {
  API_BASE,
  API_KEY,
  apiGet,
  apiPatch,
  verifyApiKey,
  buildAssetUrl,
  fetchAsset,
  fetchAssetBuffer,
  fetchImageAttachment,
  imageAttachmentExtras,
  urlHasCredential,
  isApiUrl,
  ATTACHMENT_MAX_BYTES,
  resolveCardImage,
  resolveCardImageUrl,
  resolveUserApiKey,
  isPersonalKey,
  listFonts,
  fontFileUrl,
  fontSymbol,
  absoluteApiUrl,
};
