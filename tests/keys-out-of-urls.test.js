/* Regression tests for BOT H1: the shared bot API key must never appear in a
 * URL the bot posts (Discord stores embed URLs and its proxy fetches them).
 * Images are downloaded with the key in a header and sent as attachments. */
const { after, before, beforeEach, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const BOT_KEY = 'bot-secret-key-123';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(200, 1),
]);

const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kabbak-bot-test-'));
let apiServer;
let foreignServer;
let apiRequests = [];
let foreignRequests = [];
let api;
let commands;
let discordToEmbed;

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

before(async () => {
  apiServer = await listen((req, res) => {
    apiRequests.push({ url: req.url, key: req.headers['x-api-key'] || '' });
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/v1/tarot/cards/empress') {
      return json(res, 200, { data: { card: { id: 'empress', name: 'The Empress', summary: 'Abundance.' } } });
    }
    if (url.pathname === '/api/v1/tarot/cards/empress/image') {
      return json(res, 200, { data: { found: true, assetPath: 'tarot deck/rws/the empress.png', displayName: 'The Empress' } });
    }
    if (url.pathname.startsWith('/api/v1/assets/')) {
      if (req.headers['x-api-key'] !== BOT_KEY) return json(res, 401, { error: 'api_key_required' });
      if (url.pathname.endsWith('/big.png')) {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(Buffer.concat([PNG, Buffer.alloc(300_000)]));
      }
      if (url.pathname.endsWith('/page.png')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(`<html>${'x'.repeat(100)}</html>`);
      }
      if (url.pathname.endsWith('/redirect.png')) {
        res.writeHead(302, { location: `http://127.0.0.1:${foreignServer.address().port}/steal.png` });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(PNG);
    }
    return json(res, 404, { error: 'not_found' });
  });
  foreignServer = await listen((req, res) => {
    foreignRequests.push({ url: req.url, key: req.headers['x-api-key'] || '' });
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(PNG);
  });

  process.env.KABBAK_API_URL = `http://127.0.0.1:${apiServer.address().port}/api/v1`;
  process.env.KABBAK_API_KEY = BOT_KEY;
  process.env.KABBAK_USER_STORE = path.join(storeDir, 'users.json');
  process.env.KABBAK_ATTACHMENT_MAX_BYTES = '100000';
  process.env.KABBAK_API_429_MAX_RETRIES = '0';
  api = require('../lib/kabbak-api');
  commands = require('../lib/commands');
});

after(async () => {
  await new Promise((resolve) => apiServer.close(resolve));
  await new Promise((resolve) => foreignServer.close(resolve));
  fs.rmSync(storeDir, { recursive: true, force: true });
});

beforeEach(() => {
  apiRequests = [];
  foreignRequests = [];
});

describe('asset URLs', () => {
  test('buildAssetUrl never adds the key, even when asked to', () => {
    const plain = api.buildAssetUrl('tarot deck/rws/the empress.png');
    const asked = api.buildAssetUrl('tarot deck/rws/the empress.png', { includeKey: true });
    for (const url of [plain, asked]) {
      assert.ok(!url.includes(BOT_KEY), url);
      assert.ok(!/apikey=/i.test(url), url);
      assert.match(url, /\/api\/v1\/assets\/tarot%20deck\/rws\/the%20empress\.png$/);
    }
  });

  test('urlHasCredential spots key-bearing URLs', () => {
    assert.equal(api.urlHasCredential('https://x.test/a.png?apiKey=abc'), true);
    assert.equal(api.urlHasCredential('https://x.test/a.png?key=abc'), true);
    assert.equal(api.urlHasCredential('https://user:pw@x.test/a.png'), true);
    assert.equal(api.urlHasCredential('https://x.test/a.png?w=200'), false);
    assert.equal(api.urlHasCredential('attachment://card.png'), false);
  });
});

describe('image attachments', () => {
  test('downloads with the key in a header and names the file by type', async () => {
    const attachment = await api.fetchImageAttachment(api.buildAssetUrl('decks/a.png'), 'The Card!');
    assert.equal(attachment.name, 'the-card.png');
    assert.equal(attachment.contentType, 'image/png');
    assert.ok(attachment.buffer.equals(PNG));
    assert.equal(apiRequests.length, 1);
    assert.equal(apiRequests[0].key, BOT_KEY);
    assert.ok(!apiRequests[0].url.includes(BOT_KEY));
  });

  test('never sends the key to another origin', async () => {
    const foreign = `http://127.0.0.1:${foreignServer.address().port}/img.png`;
    const attachment = await api.fetchImageAttachment(foreign, 'x');
    assert.ok(attachment);
    assert.equal(foreignRequests.length, 1);
    assert.equal(foreignRequests[0].key, '');
  });

  test('does not follow a redirect while carrying the key', async () => {
    const attachment = await api.fetchImageAttachment(api.buildAssetUrl('decks/redirect.png'), 'x');
    assert.equal(attachment, null);
    assert.equal(foreignRequests.length, 0);
  });

  test('oversized and non-image responses are skipped', async () => {
    assert.equal(await api.fetchImageAttachment(api.buildAssetUrl('decks/big.png'), 'x'), null);
    assert.equal(await api.fetchImageAttachment(api.buildAssetUrl('decks/page.png'), 'x'), null);
    assert.deepEqual(await api.imageAttachmentExtras(api.buildAssetUrl('decks/big.png'), 'x'), {});
  });

  test('imageAttachmentExtras returns an attachment:// reference', async () => {
    const extras = await api.imageAttachmentExtras(api.buildAssetUrl('decks/a.png'), 'card');
    assert.equal(extras.imageUrl, 'attachment://card.png');
    assert.equal(extras.attachment.name, 'card.png');
  });
});

describe('/kabbak tarot card', () => {
  test('sends the card image as an attachment and no URL carries the key', async () => {
    const result = await commands.dispatch({ userId: 'discord:1', group: 'tarot', subcommand: 'card', args: { name: 'empress' } });
    const payload = Array.isArray(result) ? result[0] : result;
    assert.equal(payload.title, 'The Empress');
    assert.equal(payload.imageUrl, 'attachment://card.png');
    assert.ok(payload.attachment?.buffer?.equals(PNG));
    assert.ok(!JSON.stringify({ ...payload, attachment: null }).includes(BOT_KEY));
    for (const request of apiRequests) {
      assert.ok(!request.url.includes(BOT_KEY), request.url);
      assert.ok(!/apikey=/i.test(request.url), request.url);
    }
    assert.ok(apiRequests.some((request) => request.url.startsWith('/api/v1/assets/') && request.key === BOT_KEY));
  });

  test('a personal key is used for the card image, not the shared bot key', async () => {
    const personal = 'personal-key-987';
    const image = await api.resolveCardImage('empress', '', personal);
    apiRequests = [];
    await api.fetchImageAttachment(image.url, 'card', personal);
    const asset = apiRequests.find((request) => request.url.startsWith('/api/v1/assets/'));
    assert.equal(asset?.key, personal);
    assert.ok(!asset.url.includes(personal));
  });
});

describe('Discord embeds', () => {
  test('key-bearing image URLs are dropped; attachments are sent as files', () => {
    const { toEmbed, dispatchPayload } = require('../platforms/discord').__test;
    const leaky = toEmbed({ title: 'x', imageUrl: `https://api.test/assets/a.png?apiKey=${BOT_KEY}` }).toJSON();
    assert.equal(leaky.image, undefined);
    const safe = toEmbed({ title: 'x', imageUrl: 'https://api.test/assets/a.png' }).toJSON();
    assert.equal(safe.image.url, 'https://api.test/assets/a.png');

    const payload = dispatchPayload({
      type: 'card',
      title: 'The Empress',
      imageUrl: 'attachment://card.png',
      attachment: { name: 'card.png', buffer: PNG, contentType: 'image/png' },
    });
    assert.equal(payload.files.length, 1);
    assert.equal(payload.files[0].name, 'card.png');
    assert.equal(payload.embeds[0].toJSON().image.url, 'attachment://card.png');
  });
});
