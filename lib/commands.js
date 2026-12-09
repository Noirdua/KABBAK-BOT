const crypto = require('crypto');
const userStore = require('./user-store');
const { card, truncate, cmd } = require('./cards');
const { stitchSpreadImages, listPrintTemplates } = require('./spread-stitch');
const { renderTattvaPng } = require('./tattva-image');
const { renderIChingGlyph } = require('./font-glyph');
const { getTextCatalog, resolveChoice, resolveDeck } = require('./catalog');
const {
  API_KEY,
  apiGet,
  apiPatch,
  verifyApiKey,
  resolveCardImage,
  buildAssetUrl,
  imageAttachmentExtras,
  resolveUserApiKey,
  isPersonalKey,
} = require('./kabbak-api');

// Fallback coordinates used only for the maths when the user has no location.
// Never label or describe them: a default location is not the user's and must
// not be presented (or echoed) as if it were.
const DEFAULT_LAT = -33.8688;
const DEFAULT_LON = 151.2093;
const PROFILE_LOCATION_TTL_MS = 5 * 60 * 1000;
const QUIZ_TTL_MS = 10 * 60 * 1000;

const profileLocationCache = new Map();
const pendingQuizzes = new Map();

function toOptionalNumber(value) {
  if (value === null || value === undefined || value === '') return NaN;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

async function getSavedProfileLocation(ctx = {}, { force = false } = {}) {
  if (!isPersonalKey(ctx.apiKey)) return null;
  const cacheKey = String(ctx.userId || ctx.apiKey || 'user');
  const now = Date.now();
  const cached = profileLocationCache.get(cacheKey);
  if (!force && cached && now - cached.fetchedAt < PROFILE_LOCATION_TTL_MS) {
    return cached.location;
  }
  try {
    const data = await apiGet('/profile', {}, ctx.apiKey);
    const profile = data.data || data;
    const loc = profile?.location;
    const latitude = Number(loc?.latitude ?? loc?.lat);
    const longitude = Number(loc?.longitude ?? loc?.lng ?? loc?.lon);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)
      && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180) {
      const location = { latitude, longitude, label: String(loc?.label || '').trim() };
      profileLocationCache.set(cacheKey, { location, fetchedAt: now });
      return location;
    }
    profileLocationCache.set(cacheKey, { location: null, fetchedAt: now });
  } catch (_error) {
    profileLocationCache.set(cacheKey, { location: null, fetchedAt: now });
  }
  return null;
}

function placeFromPayload(data) {
  const place = data?.data && typeof data.data === 'object' ? data.data : data;
  const latitude = Number(place?.latitude);
  const longitude = Number(place?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return {
    latitude,
    longitude,
    label: String(place.label || place.name || '').trim(),
    source: 'place',
  };
}

function isLocationLookupError(error) {
  return /country, region, city, or placeId|Unknown (country|region|city)|invalid_location|location_.*not_found/i
    .test(String(error?.message || ''));
}

async function resolvePlaceArgs(args = {}) {
  const placeId = String(args.location || args.placeId || args.place || '').trim();
  const country = String(args.country || '').trim();
  const region = String(args.region || '').trim();
  const city = String(args.city || '').trim();
  if (!placeId && !country && !region && !city) return null;

  const lookup = async (params) => {
    const data = await apiGet('/locations/resolve', params, args.apiKey);
    return placeFromPayload(data);
  };

  try {
    const direct = await lookup({ placeId, country, region, city });
    if (direct) return direct;
  } catch (error) {
    if (!isLocationLookupError(error)) throw error;
  }

  const query = placeId || city || region || country;
  const resolvedId = await resolveChoice('location', query, { country, region });
  if (resolvedId && resolvedId !== placeId) {
    try {
      const found = await lookup({ placeId: resolvedId });
      if (found) return found;
    } catch (error) {
      if (!isLocationLookupError(error)) throw error;
    }
  }

  throw new Error(`Could not find a place matching '${query}'. Try a city name, e.g. ${cmd(args, 'now Los Angeles')}.`);
}

async function resolveLocation(args = {}) {
  const explicitLat = toOptionalNumber(args.latitude);
  const explicitLon = toOptionalNumber(args.longitude);
  if (Number.isFinite(explicitLat) && Number.isFinite(explicitLon)) {
    return { latitude: explicitLat, longitude: explicitLon, label: '', source: 'command' };
  }
  try {
    const place = await resolvePlaceArgs(args);
    if (place) return place;
  } catch (_error) {
    if (args.location || args.placeId || args.country || args.region || args.city) throw _error;
  }
  const local = args.userId ? userStore.getLocation(args.userId) : null;
  if (local) return { ...local, source: 'saved' };
  const saved = await getSavedProfileLocation(args);
  if (saved) return { ...saved, source: 'profile' };
  return { latitude: DEFAULT_LAT, longitude: DEFAULT_LON, label: '', source: 'default' };
}

// Location output is a privacy surface: never print coordinates for a location
// the user saved (a public channel would then know where they live). Only a
// location the user typed in *this* command is shown in full.
function describeLocation(location, ctx = {}) {
  const coords = `${location.latitude.toFixed(4)}, ${location.longitude.toFixed(4)}`;
  if (location.source === 'command') return `${coords} (this command)`;
  if (location.source === 'place') {
    return location.label ? `${location.label} — ${coords}` : `${coords} (place)`;
  }
  if (location.source === 'saved') {
    return location.label ? `${location.label} (your saved location)` : 'your saved location';
  }
  if (location.source === 'profile') {
    return location.label ? `${location.label} (your KABBAK profile)` : 'your KABBAK profile location';
  }
  // No personal location on file: use the fallback for the maths but never
  // disclose it.
  return `not set — using the server default. Save yours with ${cmd(ctx, 'location set')}`;
}

function unwrapTarotCard(data) {
  const payload = data?.data && typeof data.data === 'object' ? data.data : data;
  if (payload?.card && typeof payload.card === 'object') {
    return { card: payload.card, relations: payload.relations || null };
  }
  return { card: payload || {}, relations: payload?.relations || null };
}

function formatHebrewLetter(letter) {
  if (!letter) return '';
  if (typeof letter === 'string') return letter;
  return [letter.char, letter.name, letter.transliteration].filter(Boolean).join(' · ');
}

function relationLabels(relations, types) {
  const wanted = new Set((Array.isArray(types) ? types : [types]).filter(Boolean));
  const groups = relations && typeof relations === 'object' ? relations : {};
  const lists = [
    groups.all,
    groups.elements,
    groups.zodiacRulership,
    groups.tetragrammaton,
    groups.cube,
    groups.iChing,
    groups.monthReferences,
    groups.base,
  ];
  const rows = lists.flatMap((list) => (Array.isArray(list) ? list : []));
  return rows
    .filter((row) => row && (!wanted.size || wanted.has(row.type)))
    .map((row) => String(row.label || row.name || row.id || '').trim())
    .filter(Boolean)
    .filter((label, index, all) => all.indexOf(label) === index);
}

function formatDateCorrespondences(relations, drawn) {
  const lines = [];
  const months = Array.isArray(relations?.monthReferences) ? [...relations.monthReferences] : [];
  months
    .sort((a, b) => (Number(a?.order) || 999) - (Number(b?.order) || 999))
    .forEach((month) => {
      const name = String(month?.name || month?.id || '').trim();
      const range = String(month?.dateRange || '').trim();
      const context = String(month?.context || '').trim();
      const parts = [];
      if (name) parts.push(name);
      if (range && range !== name) parts.push(range);
      if (context) parts.push(context);
      const line = parts.join(' · ');
      if (line && !lines.includes(line)) lines.push(line);
    });
  [
    ...relationLabels(relations, 'courtDateWindow'),
    ...relationLabels(relations, 'calendarMonth'),
    ...relationLabels({ all: drawn?.relations }, 'courtDateWindow'),
    ...relationLabels({ all: drawn?.relations }, 'calendarMonth'),
  ].forEach((label) => {
    if (label && !lines.includes(label)) lines.push(label);
  });
  return lines.slice(0, 8);
}

function cardMeaning(drawn, reversed = false) {
  const meanings = drawn?.meanings && typeof drawn.meanings === 'object' ? drawn.meanings : {};
  if (reversed) {
    return String(meanings.reversed || drawn?.meaning || drawn?.summary || '').trim();
  }
  return String(meanings.upright || drawn?.meaning || drawn?.summary || '').trim();
}

async function handleTarot(args = {}) {
  const action = args.action || 'pull';
  try {
    if (action === 'cards') {
      const q = args.card || args.q;
      const data = await apiGet('/tarot/cards', q ? { q } : {}, args.apiKey);
      const cards = data.data || data.results || data || [];
      const list = cards.slice(0, 10).map((c) => `**${c.id}** — ${c.name} (${c.arcana})`).join('\n');
      return card('Tarot Cards', list || 'No cards found.', [
        { name: 'Total', value: String(cards.length || 0), inline: true },
      ]);
    }
    if (action === 'spreads') {
      const data = await apiGet('/tarot/spreads', {}, args.apiKey);
      const payload = data.data || data;
      const spreads = Array.isArray(payload) ? payload : (Array.isArray(payload?.spreads) ? payload.spreads : []);
      const list = spreads.map((s) => {
        const positions = Array.isArray(s.positions) ? s.positions.length : (Number(s.cardCount) || 0);
        return `**${s.id}** — ${s.label || s.name || s.id} (${positions || '?'} cards)`;
      }).join('\n');
      return card('Available Spreads', list || 'None');
    }
    if (action === 'templates') {
      const list = listPrintTemplates().map((template) => (
        `**${template.id}** — ${template.name} (${template.kind}, ${template.source})`
      )).join('\n');
      return card(
        'Spread templates',
        `${list || 'None'}\n\nDrop \`.svg\` or \`.json\` files in \`templates/\` or \`storage/templates/\`. Use \`data-kabbak="card"\` image slots (and optional title/label/name/meaning text). \`atelier\` is the built-in print.`
      );
    }
    if (action === 'pull' || action === 'draw') {
      const spreadId = args.spread || 'three-card';
      const data = await apiGet(`/tarot/spreads/${encodeURIComponent(spreadId)}/pull`, args.reversed ? { reversed: true } : {}, args.apiKey);
      const spread = data.data || data;
      const positions = spread.positions || [];
      const drawnCards = await Promise.all(positions.map(async (p, i) => {
        const label = p.position?.label || p.position?.pos || p.label || 'Card';
        const drawn = unwrapTarotCard(p.card || p).card;
        const meaning = cardMeaning(drawn, Boolean(p.reversed));
        const image = drawn?.id ? await resolveCardImage(drawn.id, args.deck, args.apiKey) : null;
        return {
          index: i,
          pos: p.position?.pos || p.pos || '',
          label,
          name: image?.displayName || drawn.name || drawn.id || '?',
          reversed: Boolean(p.reversed),
          meaning,
          imageUrl: image?.url || '',
        };
      }));
      const shouldStitch = args.stitch !== false;
      if (shouldStitch) {
        const buffer = await stitchSpreadImages(drawnCards, {
          spreadId,
          title: spread.label || spread.name || spreadId,
          description: spread.description || '',
          footer: args.deck ? `Deck: ${args.deck}` : '',
          template: args.template,
          apiKey: args.apiKey,
        });
        if (buffer) {
          return card('', '', [], {
            type: 'image',
            imageOnly: true,
            imageUrl: 'attachment://spread.jpg',
            attachment: { name: 'spread.jpg', buffer, contentType: 'image/jpeg' },
          });
        }
      }
      const cardEmbeds = await Promise.all(drawnCards.map(async (entry) => card(
        `${entry.index + 1}. ${entry.label}${entry.reversed ? ' (reversed)' : ''} — ${entry.name}`,
        truncate(entry.meaning, 1500),
        [],
        { ...(await imageAttachmentExtras(entry.imageUrl, `card-${entry.index + 1}`, args.apiKey)), footer: args.deck ? `Deck: ${args.deck}` : '' }
      )));
      if (spread.description) {
        cardEmbeds.unshift(card(`Tarot: ${spread.label || spread.name || spreadId}`, spread.description));
      }
      return cardEmbeds;
    }
    return card('Tarot', 'Unknown action. Use cards, spreads, or pull.');
  } catch (e) {
    return card('Tarot Error', e.message);
  }
}

async function handleTarotCard(cardName, apiKey = API_KEY, ctx = {}) {
  try {
    const name = String(cardName || '').trim();
    if (!name) return card('Tarot Card', `Provide a card id or name, e.g. ${cmd(ctx, 'tarot card name:The Empress')}`);

    let payload = null;
    try {
      payload = unwrapTarotCard(await apiGet(`/tarot/cards/${encodeURIComponent(name)}`, {}, apiKey));
    } catch (_error) {
      payload = null;
    }
    if (!payload?.card?.name) {
      const search = await apiGet('/tarot/cards', { q: name, limit: 8 }, apiKey);
      const matches = Array.isArray(search?.data) ? search.data : [];
      const exact = matches.find((entry) => String(entry.id) === name || String(entry.name).toLowerCase() === name.toLowerCase());
      const picked = exact || matches[0];
      if (picked?.id) {
        payload = unwrapTarotCard(await apiGet(`/tarot/cards/${encodeURIComponent(picked.id)}`, {}, apiKey));
      }
    }

    const drawn = payload?.card || {};
    if (!drawn.name && !drawn.id) {
      return card('Tarot Card', `No card matched '${name}'. Try the autocomplete list.`);
    }

    const relations = payload?.relations || {};
    const typeLabel = String(relations.typeLabel || '').trim()
      || (drawn.arcana === 'Major'
        ? `Major Arcana${drawn.number != null ? ` · ${drawn.number}` : ''}`
        : ['Minor Arcana', drawn.suit, drawn.rank].filter(Boolean).join(' · '));
    const hebrew = formatHebrewLetter(drawn.hebrewLetter);
    const keywords = Array.isArray(drawn.keywords) ? drawn.keywords.filter(Boolean).join(', ') : '';
    const upright = cardMeaning(drawn, false);
    const reversed = String(drawn.meanings?.reversed || '').trim();
    const correspondences = [
      ...relationLabels(relations, 'planet'),
      ...relationLabels(relations, 'element'),
      ...relationLabels(relations, 'zodiac'),
      ...relationLabels(relations, 'sign'),
      ...relationLabels(relations, 'hebrewLetter'),
    ].slice(0, 6);

    const fields = [
      { name: 'Type', value: typeLabel || '—', inline: true },
      { name: 'Arcana', value: String(drawn.arcana || '—'), inline: true },
    ];
    if (drawn.number != null && drawn.number !== '') {
      fields.push({ name: 'Number', value: String(drawn.number), inline: true });
    }
    if (drawn.suit) fields.push({ name: 'Suit', value: String(drawn.suit), inline: true });
    if (drawn.rank) fields.push({ name: 'Rank', value: String(drawn.rank), inline: true });
    if (hebrew) fields.push({ name: 'Hebrew', value: hebrew, inline: true });
    if (keywords) fields.push({ name: 'Keywords', value: keywords, inline: false });
    if (upright) fields.push({ name: 'Upright', value: truncate(upright, 1024), inline: false });
    if (reversed) fields.push({ name: 'Reversed', value: truncate(reversed, 1024), inline: false });
    if (correspondences.length) {
      fields.push({ name: 'Correspondences', value: correspondences.join('\n'), inline: false });
    }
    const dates = formatDateCorrespondences(relations, drawn);
    if (dates.length) {
      fields.push({ name: 'Dates', value: dates.join('\n'), inline: false });
    }

    const image = drawn.id ? await resolveCardImage(drawn.id, ctx.deck, apiKey) : null;
    const imageExtras = image?.url ? await imageAttachmentExtras(image.url, 'card', apiKey) : {};
    const footerParts = [
      drawn.id && drawn.id !== drawn.name ? String(drawn.id) : '',
      ctx.deck ? `deck ${ctx.deck}` : '',
    ].filter(Boolean);
    return card(
      drawn.name || name,
      truncate(drawn.summary || '', 1500),
      fields,
      { ...imageExtras, footer: footerParts.join(' · ') }
    );
  } catch (e) {
    return card('Tarot Card Error', e.message);
  }
}

function offsetMinutesForZone(timeZone, date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(date);
    const label = parts.find((part) => part.type === 'timeZoneName')?.value || '';
    const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(label);
    if (!match) return 0;
    const sign = match[1] === '-' ? -1 : 1;
    return sign * (Number(match[2]) * 60 + Number(match[3] || 0));
  } catch {
    return null;
  }
}

async function resolveSkyLocation(args = {}, { allowTimezone = false } = {}) {
  const zone = String(args.timezone || args.timeZone || '').trim();
  const profile = await getSavedProfileLocation(args);
  if (allowTimezone && zone) {
    const utcOffsetMinutes = offsetMinutesForZone(zone);
    if (utcOffsetMinutes == null) {
      throw new Error(`Unknown timezone '${zone}'. Type a name such as America/Los_Angeles.`);
    }
    return {
      latitude: profile?.latitude ?? 0,
      longitude: profile?.longitude ?? Math.max(-180, Math.min(180, (utcOffsetMinutes / 60) * 15)),
      utcOffsetMinutes,
    };
  }
  if (profile) return { latitude: profile.latitude, longitude: profile.longitude, utcOffsetMinutes: null };
  return null;
}

async function handleNow(args = {}) {
  try {
    const location = await resolveSkyLocation(args, { allowTimezone: true });
    if (!location) {
      return card('Now', `Connect an API key in ${cmd(args, 'config')}, or pass a timezone, e.g. ${cmd(args, 'now timezone:America/Los_Angeles')}.`);
    }
    const params = { latitude: location.latitude, longitude: location.longitude };
    if (location.utcOffsetMinutes != null) params.utcOffsetMinutes = location.utcOffsetMinutes;
    if (args.date) params.date = String(args.date);
    const data = await apiGet('/now', params, args.apiKey);
    const snap = data.data || data;
    const fields = [];
    if (snap.currentHour) {
      const ch = snap.currentHour;
      fields.push({
        name: 'Current Hour',
        value: `${ch.planet?.symbol || ''} ${ch.planet?.name || ch.planetId} (${ch.isDaylight ? 'day' : 'night'})`,
        inline: true,
      });
      if (ch.msRemaining) {
        fields.push({ name: 'Ends in', value: `${Math.floor(ch.msRemaining / 60000)} min`, inline: true });
      }
    }
    if (snap.moon) {
      const illumination = Number(snap.moon.illuminationFraction);
      const percent = Number.isFinite(illumination) ? `${(illumination * 100).toFixed(0)}%` : '?';
      fields.push({ name: 'Moon', value: `${snap.moon.phase} (${percent})`, inline: true });
    }
    if (snap.decan?.sign) {
      fields.push({
        name: 'Sun Decan',
        value: `${snap.decan.sign.symbol || ''} ${snap.decan.sign.name} Decan ${snap.decan.decan?.index || ''}`,
        inline: true,
      });
    }
    (snap.stats?.planetPositions || []).slice(0, 6).forEach((p) => {
      fields.push({
        name: p.name || p.id,
        value: `${p.symbol || ''} ${p.sign?.symbol || ''} ${p.sign?.name || ''} ${p.degreeInSign?.toFixed(1) || ''}°`,
        inline: true,
      });
    });
    const anchor = args.date ? `Date: ${String(args.date)}\n` : '';
    return card('Now Snapshot', anchor.trim(), fields);
  } catch (e) {
    return card('Now Error', e.message);
  }
}

function formatNatalPoint(point) {
  if (!point) return '--';
  const rx = point.retrograde ? ' Rx' : '';
  const house = point.house ? ` H${point.house}` : '';
  return `${point.symbol || ''} ${point.sign?.symbol || ''} ${point.sign?.name || ''} ${point.degreeLabel || ''}${rx}${house}`.trim();
}

async function handleNatal(args = {}) {
  try {
    const date = String(args.date || args.datetime || '').trim();
    if (!date) {
      return card('Natal Chart', `Provide a birth date, e.g. ${cmd(args, 'natal 1979-03-14 time:11:30')}`);
    }
    const location = await resolveSkyLocation(args);
    if (!location) {
      return card('Natal Chart', `Birth place comes from your connected API profile. Connect a key in ${cmd(args, 'config')} and set your location in the app.`);
    }
    const params = {
      latitude: location.latitude,
      longitude: location.longitude,
    };
    if (/T\d{2}:\d{2}/.test(date) || date.includes('Z')) {
      params.datetime = date;
    } else {
      params.date = date;
    }
    if (args.time) params.time = String(args.time);
    if (args.timeUnknown) params.timeUnknown = '1';
    const data = await apiGet('/astrology/natal', params, args.apiKey);
    const chart = data.data || data;
    const fields = [
      { name: 'Sun', value: formatNatalPoint(chart.points?.sun), inline: true },
      { name: 'Moon', value: formatNatalPoint(chart.points?.moon), inline: true },
      { name: 'Rising', value: formatNatalPoint(chart.points?.ascendant) || (chart.birth?.timeUnknown ? 'Needs birth time' : '--'), inline: true },
    ];
    (chart.planets || []).slice(0, 8).forEach((planet) => {
      fields.push({
        name: planet.name || planet.id,
        value: formatNatalPoint(planet),
        inline: true,
      });
    });
    const aspects = (chart.aspects || []).slice(0, 6).map((aspect) => (
      `${aspect.from?.symbol || aspect.from?.name} ${aspect.glyph || ''} ${aspect.to?.symbol || aspect.to?.name} (${aspect.orb}°)`
    ));
    if (aspects.length) {
      fields.push({ name: 'Aspects', value: aspects.join('\n'), inline: false });
    }
    const notes = (chart.notes || []).join(' ');
    return card(
      'Natal Chart',
      `${chart.birth?.date || date}${chart.birth?.time ? ` ${chart.birth.time}` : ''}${notes ? `\n${notes}` : ''}`,
      fields
    );
  } catch (e) {
    return card('Natal Error', e.message);
  }
}

async function handleCalendar(args = {}) {
  try {
    const location = await resolveSkyLocation(args);
    if (!location) {
      return card('Week Events', `Calendar events use your connected API location. Connect a key in ${cmd(args, 'config')} and set your location in the app.`);
    }
    const data = await apiGet('/calendar/week-events', {
      latitude: location.latitude,
      longitude: location.longitude,
    }, args.apiKey);
    const payload = data.data || data || {};
    const events = payload.events || [];
    const lines = events.slice(0, 12).map((e) => {
      if (e.kind === 'moon') return `🌕 ${e.moonPhase} — ${new Date(e.start).toLocaleDateString()}`;
      if (e.kind === 'planetaryHour') return `🪐 ${e.planetId} ${e.isDaylight ? '☀' : '☾'}`;
      if (e.kind === 'sun') return `☉ ${e.signId || ''}`;
      return null;
    }).filter(Boolean).slice(0, 10);
    return card('Week Events', lines.join('\n') || 'No events');
  } catch (e) {
    return card('Calendar Error', e.message);
  }
}

async function handleLocation(args = {}) {
  try {
    const action = args.action || 'view';
    if (action === 'clear') {
      userStore.clearLocation(args.userId);
      if (isPersonalKey(args.apiKey)) profileLocationCache.delete(String(args.userId || ''));
      return card('Location Cleared', `${cmd(args, 'now')} and ${cmd(args, 'calendar')} will fall back to the server default until you save a new one.`);
    }
    if (action === 'set') {
      let lat = toOptionalNumber(args.latitude);
      let lon = toOptionalNumber(args.longitude);
      let label = String(args.label || '').trim();
      const body = { latitude: lat, longitude: lon, label };
      if (args.country) body.country = String(args.country).trim();
      if (args.region) body.region = String(args.region).trim();
      if (args.city) body.city = String(args.city).trim();
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        const place = await resolvePlaceArgs(args);
        if (!place) {
          return card('Location Error', `Could not match that place. Try a city name, e.g. ${cmd(args, 'location set Los Angeles')}.`);
        }
        lat = place.latitude;
        lon = place.longitude;
        if (!label) label = place.label;
        body.latitude = lat;
        body.longitude = lon;
        body.label = label;
      }
      userStore.setLocation(args.userId, { latitude: lat, longitude: lon, label });
      if (isPersonalKey(args.apiKey)) {
        try {
          await apiPatch('/profile/location', body, args.apiKey);
          profileLocationCache.set(String(args.userId || ''), {
            location: { latitude: lat, longitude: lon, label },
            fetchedAt: Date.now(),
          });
        } catch (error) {
          return card('Location Saved', `${label ? `${label} — ` : ''}${lat.toFixed(4)}, ${lon.toFixed(4)}\n\nSaved on this chat account. Could not also update your KABBAK profile — ${String(error.message || 'profile update failed')}`);
        }
      }
      return card('Location Saved', `${label ? `${label} — ` : ''}${lat.toFixed(4)}, ${lon.toFixed(4)}\n\n${cmd(args, 'now')} and ${cmd(args, 'calendar')} will use this when you omit coordinates.`);
    }
    const location = await resolveLocation(args);
    if (location.source === 'default') {
      return card('Saved Location', `No location saved yet. ${cmd(args, 'now')} and ${cmd(args, 'calendar')} fall back to the server default.\n\nSave one with **${cmd(args, 'location set')}**.`);
    }
    return card('Saved Location', describeLocation(location, args));
  } catch (e) {
    return card('Location Error', e.message);
  }
}

function renderHexagramLines(lineDiagram) {
  const chars = String(lineDiagram || '').split('');
  if (chars.length !== 6) return '';
  const lines = chars.slice().reverse().map((ch, i) => {
    const number = 6 - i;
    const glyph = ch === '|' ? '━━━━━' : '━━ ━━';
    return `${number} ${glyph}`;
  });
  return '```\n' + lines.join('\n') + '\n```';
}

function tattvaDisplayName(entry) {
  if (!entry) return '';
  if (typeof entry.name === 'string') return entry.name;
  return String(entry.name?.en || entry.id || '').trim();
}

function parseHexColor(value) {
  const hex = String(value || '').trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return NaN;
  return Number.parseInt(hex, 16);
}

async function handleTattva(args = {}) {
  const requested = String(args.tattva || args.name || args.query || '').trim();
  try {
    if (!requested) {
      const data = await apiGet('/tattvas', {}, args.apiKey);
      const payload = data.data || data;
      const list = (Array.isArray(payload) ? payload : Object.values(payload || {}))
        .filter((entry) => entry && entry.kind === 'primary');
      const lines = list.map((entry) => {
        const name = tattvaDisplayName(entry);
        return `**${name}** — ${entry.colorName || ''} ${entry.shape || ''} · ${entry.elementName || ''}`.replace(/\s+/g, ' ').trim();
      });
      return card('Golden Dawn Tattvas', lines.join('\n') || 'No tattvas found.', [
        { name: 'Lookup', value: `${cmd(args, 'tattva tattva:akasha')} or a compound like tejas-of-vayu`, inline: false },
      ]);
    }
    const data = await apiGet(`/tattvas/${encodeURIComponent(requested)}`, {}, args.apiKey);
    const tattva = data.data || data;
    const name = tattvaDisplayName(tattva);
    const fields = [];
    if (tattva.sanskrit) fields.push({ name: 'Sanskrit', value: String(tattva.sanskrit), inline: true });
    if (tattva.elementName) fields.push({ name: 'Element', value: String(tattva.elementName), inline: true });
    if (tattva.shape) fields.push({ name: 'Shape', value: String(tattva.shape), inline: true });
    if (tattva.colorName) fields.push({ name: 'Color', value: String(tattva.colorName), inline: true });
    if (tattva.tanmatra) fields.push({ name: 'Tanmatra', value: String(tattva.tanmatra), inline: true });
    if (tattva.quality) fields.push({ name: 'Quality', value: String(tattva.quality), inline: true });
    if (tattva.kind === 'compound') {
      const parts = [tattva.childId, tattva.parentId].filter(Boolean);
      if (parts.length) fields.push({ name: 'Compound', value: `${tattva.childId} on ${tattva.parentId}`, inline: false });
    }
    const color = parseHexColor(tattva.color);
    let attachment = null;
    try {
      const catalogData = await apiGet('/tattvas', {}, args.apiKey);
      const catalogPayload = catalogData.data || catalogData;
      const catalog = {};
      (Array.isArray(catalogPayload) ? catalogPayload : Object.values(catalogPayload || {})).forEach((entry) => {
        if (entry?.id) catalog[entry.id] = entry;
      });
      const buffer = await renderTattvaPng(tattva, catalog);
      attachment = { name: 'tattva.png', buffer, contentType: 'image/png' };
    } catch (_error) {
      attachment = null;
    }
    return card(`Tattva: ${name}`, String(tattva.summary || ''), fields, {
      ...(Number.isFinite(color) ? { color } : {}),
      imageUrl: attachment ? 'attachment://tattva.png' : '',
      attachment,
    });
  } catch (error) {
    return card('Tattva', error.message || 'Could not look up that tattva.');
  }
}

async function handleIChingDraw(args = {}) {
  try {
    const spreadId = args.spread || 'three-card';
    const spreadData = await apiGet(`/tarot/spreads/${encodeURIComponent(spreadId)}/pull`, {}, args.apiKey);
    const spread = spreadData.data || spreadData;
    const positions = Array.isArray(spread.positions) ? spread.positions : [];
    const count = positions.length || 3;
    const numbers = [];
    while (numbers.length < count) {
      const next = 1 + Math.floor(Math.random() * 64);
      if (!numbers.includes(next)) numbers.push(next);
    }
    let deckId = String(args.deck || '').trim();
    if (!deckId) {
      const options = await apiGet('/decks/options', {}, args.apiKey);
      const decks = options.data?.decks || options.decks || [];
      const ichingDeck = decks.find((deck) => String(deck.system || '').toLowerCase() === 'iching');
      deckId = ichingDeck?.id || '';
    }
    const drawn = await Promise.all(numbers.map(async (number, index) => {
      const data = await apiGet(`/iching/hexagrams/${number}`, {}, args.apiKey);
      const hex = data.data || data;
      const position = positions[index] || {};
      const label = position.position?.label || position.label || `Hexagram ${index + 1}`;
      let imageUrl = '';
      let displayName = hex.name || `Hexagram ${number}`;
      if (deckId) {
        try {
          const image = await apiGet(`/decks/${encodeURIComponent(deckId)}/cards/resolve`, { name: String(number) }, args.apiKey);
          const info = image.data || image;
          if (info?.found && info.assetPath) imageUrl = buildAssetUrl(info.assetPath);
          if (info?.displayName) displayName = info.displayName;
        } catch (_error) {}
      }
      const meaning = [hex.judgement, hex.image].filter(Boolean).join('\n');
      return {
        index,
        pos: position.position?.pos || position.pos || '',
        label,
        name: `${number} ${displayName}`,
        reversed: false,
        meaning,
        imageUrl,
      };
    }));
    const shouldStitch = args.stitch !== false;
    if (shouldStitch) {
      const buffer = await stitchSpreadImages(drawn, {
        spreadId,
        title: `I Ching: ${spread.label || spread.name || spreadId}`,
        description: spread.description || '',
        footer: deckId ? `Deck: ${deckId}` : '',
        template: args.template,
        apiKey: args.apiKey,
      });
      if (buffer) {
        return card('', '', [], {
          type: 'image',
          imageOnly: true,
          imageUrl: 'attachment://spread.jpg',
          attachment: { name: 'spread.jpg', buffer, contentType: 'image/jpeg' },
        });
      }
    }
    return await Promise.all(drawn.map(async (entry) => card(
      `${entry.index + 1}. ${entry.label} — ${entry.name}`,
      truncate(entry.meaning, 1500),
      [],
      await imageAttachmentExtras(entry.imageUrl, `hexagram-${entry.index + 1}`, args.apiKey)
    )));
  } catch (error) {
    return card('I Ching Error', error.message || 'Could not draw that spread.');
  }
}

function handleIChingMenu() {
  return card('I Ching', 'Draw a spread with an I Ching deck, or look up one hexagram.', [], {
    type: 'iching',
    buttons: [
      { id: 'iching:menu:draw', label: 'Draw' },
      { id: 'iching:menu:hexagram', label: 'Hexagram' },
    ],
  });
}

async function handleIChing(args = {}) {
  const requested = toOptionalNumber(args.number);
  const number = Number.isFinite(requested) && requested >= 1 && requested <= 64
    ? Math.trunc(requested)
    : 1 + Math.floor(Math.random() * 64);
  try {
    const glyphPromise = renderIChingGlyph(number).catch(() => null);
    const data = await apiGet(`/iching/hexagrams/${number}`, {}, args.apiKey);
    const hex = data.data || data;
    const glyph = await glyphPromise;
    const fields = [];
    if (hex.pinyin || hex.chineseName) {
      fields.push({ name: 'Chinese', value: [hex.chineseName, hex.pinyin].filter(Boolean).join(' · '), inline: true });
    }
    fields.push({ name: 'Trigrams', value: `${hex.lowerTrigram || '?'} below · ${hex.upperTrigram || '?'} above`, inline: true });
    if (hex.planetaryInfluence) fields.push({ name: 'Planet', value: hex.planetaryInfluence, inline: true });
    if (hex.lineDiagram) {
      fields.push({ name: 'Lines', value: renderHexagramLines(hex.lineDiagram) + (hex.binary ? `Binary: ${hex.binary}` : '') });
    }
    if (Array.isArray(hex.keywords) && hex.keywords.length) {
      fields.push({ name: 'Keywords', value: hex.keywords.join(', ') });
    }
    return card(`I-Ching: ${number} ${hex.name}`, [hex.judgement, hex.image].filter(Boolean).join('\n'), fields, glyph ? {
      imageUrl: 'attachment://hexagram.png',
      attachment: { name: 'hexagram.png', buffer: glyph, contentType: 'image/png' },
    } : {});
  } catch (e) {
    try {
      const listData = await apiGet('/iching', {}, args.apiKey);
      const payload = listData.data || listData;
      const hexagrams = Array.isArray(payload?.hexagrams) ? payload.hexagrams : [];
      const sample = hexagrams.length ? `1-${hexagrams.length} (e.g. ${hexagrams[0].number} ${hexagrams[0].name})` : 'a valid number';
      return card('I-Ching', `Could not cast a hexagram (${e.message}). Try a number ${sample}.`);
    } catch {
      return card('I-Ching Error', e.message);
    }
  }
}

async function handleShem(args = {}) {
  const query = String(args.query || args.name || args.id || '').trim();
  try {
    if (!query) {
      const data = await apiGet('/kabbalah/shemhamphorash', {}, args.apiKey);
      const payload = data.data || data;
      const angels = Array.isArray(payload?.angels) ? payload.angels : [];
      const bySign = new Map();
      for (const angel of angels) {
        const sign = angel.quinance?.signName || angel.quinance?.signId || '—';
        if (!bySign.has(sign)) bySign.set(sign, []);
        bySign.get(sign).push(`${angel.number} ${angel.name?.en || angel.id}`);
      }
      return card(
        'Shem HaMephorash',
        `${angels.length} angels. Look one up with ${cmd(args, 'shem vehuiah')} or ${cmd(args, 'shem 1')}.`,
        [...bySign.entries()].slice(0, 12).map(([sign, names]) => ({ name: sign, value: names.join(', '), inline: true }))
      );
    }
    const data = await apiGet(`/kabbalah/shemhamphorash/${encodeURIComponent(query)}`, {}, args.apiKey);
    const angel = data.data || data;
    const quinance = angel.quinance || {};
    const degrees = Number.isFinite(quinance.degreeStart) ? `${quinance.degreeStart}°–${quinance.degreeEnd}°` : '';
    const fields = [
      { name: 'Shem', value: [angel.shem?.he, angel.shem?.roman].filter(Boolean).join(' · ') || '—', inline: true },
      { name: 'Choir', value: angel.choir?.name || '—', inline: true },
      { name: 'Psalm', value: angel.psalm?.citation || '—', inline: true },
      { name: 'Quinance', value: [quinance.signName, degrees, quinance.decanId].filter(Boolean).join(' · ') || '—', inline: false },
      { name: 'Tarot', value: [angel.tarot?.minorArcana, angel.tarot?.majorArcana].filter(Boolean).join(' · ') || '—', inline: false },
      { name: 'Enochian', value: (angel.enochianLetterIds || []).join(', ') || '—', inline: true },
    ];
    if (angel.planetId) fields.push({ name: 'Decan ruler', value: String(angel.planetId), inline: true });
    return card(
      `${angel.number}. ${angel.name?.he || ''} ${angel.name?.en || query}`.trim(),
      angel.shem?.suffix ? `Suffix ${angel.shem.suffixHe} (${angel.shem.suffix})` : '',
      fields
    );
  } catch (e) {
    return card('Shem HaMephorash', e.message);
  }
}

async function handleRelations(args = {}) {
  try {
    let kind = String(args.kind || '').trim().toLowerCase();
    let id = String(args.id || '').trim();
    if (!kind || !id) {
      const parts = String(args.query || '').trim().split(/\s+/).filter(Boolean);
      kind = kind || parts.shift() || '';
      id = id || parts.join(' ');
    }
    if (!kind || !id) {
      return card('Relations', `Name a kind and id, e.g. ${cmd(args, 'relations sephirah keter')}`);
    }
    const data = await apiGet(`/correspondences/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, {}, args.apiKey);
    const payload = data.data || data;
    const relations = Array.isArray(payload?.relations) ? payload.relations : [];
    const lines = relations.slice(0, 20).map((relation) => {
      const arrow = relation.direction === 'in' ? '←' : '→';
      const label = relation.label ? ` (${relation.label})` : '';
      return `${arrow} **${relation.relation}** ${relation.kind} \`${relation.id}\`${label}`;
    });
    return card(
      `${payload?.name || id}`,
      lines.join('\n') || 'No stored relations.',
      [
        { name: 'Kind', value: String(payload?.kind || kind), inline: true },
        { name: 'Id', value: String(payload?.id || id), inline: true },
        { name: 'Relations', value: String(relations.length), inline: true },
      ]
    );
  } catch (e) {
    return card('Relations Error', e.message);
  }
}

async function handleGematria(args = {}) {
  try {
    const value = toOptionalNumber(args.value);
    if (!Number.isFinite(value) || value < 0) {
      return card('Gematria', `Provide a non-negative integer value, e.g. ${cmd(args, 'gematria value:111')} (optionally language:hebrew method:gadol)`);
    }
    const language = String(args.language || '').trim().toLowerCase();
    const method = String(args.method || '').trim().toLowerCase();
    const query = { value: String(Math.trunc(value)) };
    if (language === 'hebrew' || language === 'greek') {
      query.language = language;
      if (method) query.method = method;
    }
    const data = await apiGet('/gematria/words', query, args.apiKey);
    const payload = data.data || data;
    const matches = Array.isArray(payload?.matches) ? payload.matches : [];
    const payloadLanguage = String(payload?.language || 'english').toLowerCase();
    const payloadMethod = String(payload?.method || payload?.meta?.method || '').trim();
    const dictionary = payloadLanguage === 'hebrew' || payloadLanguage === 'greek';
    const titleSuffix = dictionary
      ? ` (${payloadLanguage}${payloadMethod ? ` · ${payloadMethod}` : ''})`
      : '';
    if (!matches.length) {
      return card(`Gematria: ${Math.trunc(value)}${titleSuffix}`, dictionary
        ? 'No dictionary words match this value and method.'
        : 'No words in the index carry this value.', [
        { name: 'Value', value: String(Math.trunc(value)), inline: true },
      ]);
    }
    const lines = matches.slice(0, 15).map((m) => {
      const name = m.word || m.name || m.id;
      const transliteration = m.transliteration ? ` *(${m.transliteration})*` : '';
      const definition = m.definition ? ` — ${truncate(m.definition, 80)}` : '';
      const ciphers = Array.isArray(m.ciphers) && m.ciphers.length ? ` [${m.ciphers.map((c) => c.name).join(', ')}]` : '';
      return `**${name}**${transliteration}${definition}${ciphers}`;
    }).join('\n');
    const fields = [{ name: 'Matches', value: String(matches.length), inline: true }];
    if (payload?.meta?.source) {
      fields.push({ name: 'Source', value: String(payload.meta.source), inline: true });
    }
    return card(`Gematria: ${Math.trunc(value)}${titleSuffix}`, lines || 'No matches', fields);
  } catch (e) {
    return card('Gematria Error', e.message);
  }
}

async function handleSearch(query, ctx = {}) {
  try {
    const sourceId = String(ctx.source || '').trim();
    const workId = String(ctx.work || '').trim();
    const params = { q: query, limit: 5 };
    if (sourceId) params.sourceId = sourceId;
    if (workId) params.workId = workId;
    const data = await apiGet('/texts/search', params, ctx.apiKey);
    const payload = data.data || data;
    const results = payload?.matches || data.results || [];
    const blocks = results.map((r) => {
      const heading = `${r.reference || r.id || ''} — ${r.sourceTitle || r.sourceShortTitle || r.sourceId || ''}${r.workTitle ? ` · ${r.workTitle}` : ''}${r.sectionTitle ? ` · ${r.sectionTitle}` : ''}`;
      return `**${heading}**\n${String(r.text || r.preview || '').trim()}`;
    });
    const label = String(query || '').trim();
    const titled = label ? label.charAt(0).toUpperCase() + label.slice(1) : '';
    const scopeSource = payload?.scope?.source?.title || payload?.scope?.source?.id || sourceId;
    const scopeWork = results[0]?.workTitle || workId;
    const scopeParts = [];
    if (sourceId && scopeSource) scopeParts.push(scopeSource);
    if (workId && scopeWork) scopeParts.push(scopeWork);
    const scopeLine = scopeParts.length ? `In ${scopeParts.join(' · ')}` : '';
    return card(
      titled ? `Text Search: ${titled}` : 'Text Search',
      [results.length ? scopeLine : (scopeLine ? `No results. ${scopeLine}` : 'No results'), blocks.join('\n\n')].filter(Boolean).join('\n\n'),
      [],
      { layout: 'plain' }
    );
  } catch (e) {
    return card('Search Error', e.message);
  }
}

async function handleTextSources() {
  try {
    const catalog = await getTextCatalog();
    const sources = Array.isArray(catalog?.sources) ? catalog.sources : [];
    const lines = sources.map((source) => {
      const workCount = Array.isArray(source.works) ? source.works.length : 0;
      const verseCount = Number(source.stats?.verseCount) || 0;
      return `**${source.title}** (${source.id}) — ${workCount} work(s), ${verseCount} verses`;
    });
    return card('Text Sources', lines.join('\n') || 'No sources', [
      { name: 'Sources', value: String(sources.length), inline: true },
    ]);
  } catch (e) {
    return card('Text Sources Error', e.message);
  }
}

async function handleTextSection(args = {}) {
  const sourceId = String(args.sourceId || args.source || '').trim();
  const workId = String(args.workId || args.work || '').trim();
  const sectionId = String(args.sectionId || args.section || '').trim();
  if (!sourceId || !workId || !sectionId) {
    return card('Text', `Pick a source, work, and section, e.g. ${cmd(args, 'text section')}.`);
  }
  try {
    const data = await apiGet(
      `/texts/${encodeURIComponent(sourceId)}/works/${encodeURIComponent(workId)}/sections/${encodeURIComponent(sectionId)}`,
      {},
      args.apiKey
    );
    const payload = data.data || data;
    const verses = Array.isArray(payload?.verses) ? payload.verses : [];
    if (!verses.length) return card(payload.section?.title || sectionId, 'This section has no verses.');

    const MAX_VERSES = 6;
    const rawVerse = String(args.verse || '').trim();
    let selected = [];
    let note = '';
    if (!rawVerse) {
      selected = [verses[Math.floor(Math.random() * verses.length)]];
      note = `Random verse (section has ${verses.length}).`;
    } else {
      const rangeMatch = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(rawVerse);
      if (!rangeMatch) {
        return card(payload.section?.title || sectionId,
          `Invalid verse selector '${rawVerse}'. Use a number (e.g. verse:4) or a range (e.g. verse:3-6). This section has verses 1-${verses.length}.`);
      }
      const start = Number(rangeMatch[1]);
      const end = rangeMatch[2] ? Number(rangeMatch[2]) : start;
      if (start < 1 || end < start || start > verses.length) {
        return card(payload.section?.title || sectionId,
          `Verse range ${start}-${end} is outside this section (1-${verses.length}).`);
      }
      const endClamped = Math.min(end, verses.length);
      let chosen = verses.slice(start - 1, endClamped);
      if (chosen.length > MAX_VERSES) {
        chosen = chosen.slice(0, MAX_VERSES);
        note = `Showing the first ${MAX_VERSES} of ${endClamped - start + 1} requested verses (${MAX_VERSES} verse max).`;
      } else {
        note = end !== endClamped
          ? `Clamped to the section end (${verses.length} verses).`
          : `${chosen.length} verse${chosen.length > 1 ? 's' : ''}.`;
      }
      selected = chosen;
    }
    const body = selected.map((verse) => {
      const heading = String(verse.reference || `Verse ${verse.number ?? verse.id ?? ''}`);
      return `**${heading}**\n${String(verse.text || '').trim()}`;
    }).join('\n\n');
    return card(payload.section?.title || payload.work?.title || sectionId, [note, body].filter(Boolean).join('\n\n'), [], {
      layout: 'plain',
    });
  } catch (e) {
    return card('Text Error', e.message);
  }
}

async function handleDecks(apiKey = API_KEY) {
  try {
    const data = await apiGet('/decks/options', {}, apiKey);
    const payload = data.data || data;
    const decks = Array.isArray(payload?.decks)
      ? payload.decks
      : (Array.isArray(payload?.data?.decks) ? payload.data.decks : []);
    const labelFor = (deck) => {
      const system = String(deck.system || 'tarot').trim().toLowerCase();
      return system && system !== 'tarot' ? `${deck.label || deck.name || ''} (${system})` : (deck.label || deck.name || '');
    };
    const list = decks.map((d) => `**${d.id}** — ${labelFor(d)}`).join('\n');
    return card('Card Decks', list || 'No decks registered');
  } catch (e) {
    return card('Decks Error', e.message);
  }
}

async function handleStatus(args = {}) {
  try {
    const data = await apiGet('/health', {}, args.apiKey);
    const h = data.data || data;
    const auth = h.auth || {};
    const personal = isPersonalKey(args.apiKey);
    const record = args.userId ? userStore.getRecord(args.userId) : null;
    const fields = [
      { name: 'Service', value: h.service || 'kabbak-api', inline: true },
      { name: 'Version', value: h.version || '?', inline: true },
      { name: 'Uptime', value: `${h.uptimeSeconds || 0}s`, inline: true },
      { name: 'Your key', value: personal ? `Saved (${record?.apiKeyHint || '••••'})` : 'Using the shared bot key', inline: true },
    ];
    if (personal && (auth.name || record?.accountName)) {
      fields.push({ name: 'Account', value: auth.name || record.accountName, inline: true });
    }
    if (personal && auth.accessLevel) {
      fields.push({ name: 'Access', value: String(auth.accessLevel), inline: true });
    }
    const desc = personal
      ? 'Commands run as your KABBAK account.'
      : `Commands use the shared bot key. Save your own with **${cmd(args, 'api login')}** to use your profile and access.`;
    return card('KABBAK API Status', desc, fields);
  } catch (e) {
    return card('Status Error', e.message);
  }
}

async function handleApiStatus(ctx = {}) {
  const record = userStore.getRecord(ctx.userId);
  const personalKey = userStore.getApiKey(ctx.userId);
  if (!personalKey) {
    return card('API Key', `You do not have a saved key. Commands currently use the shared bot key.\n\nSave yours with **${cmd(ctx, 'api login')}** — the key is collected privately and never shown in chat.`, [], { ephemeral: true });
  }
  const fields = [{ name: 'Key', value: record?.apiKeyHint || '••••', inline: true }];
  if (record?.accountName) fields.push({ name: 'Account', value: record.accountName, inline: true });
  if (record?.accessLevel) fields.push({ name: 'Access', value: record.accessLevel, inline: true });
  try {
    const info = await verifyApiKey(personalKey);
    if (info.name) fields.push({ name: 'Live account', value: info.name, inline: true });
    return card('API Key', `Your key is saved and currently accepted. All ${cmd(ctx)} commands use it.`, fields, { ephemeral: true });
  } catch (e) {
    return card('API Key', `${e.message}\n\nUpdate it with **${cmd(ctx, 'api login')}**.`, fields, { ephemeral: true });
  }
}

function handleApiLogout(ctx = {}) {
  if (!userStore.hasApiKey(ctx.userId)) {
    return card('API Key', 'No saved key to remove. Commands already use the shared bot key.', [], { ephemeral: true });
  }
  userStore.clearApiKey(ctx.userId);
  profileLocationCache.delete(String(ctx.userId || ''));
  return card('Logged Out', 'Your API key was removed. Commands now use the shared bot key.\n\nYour saved location is unchanged.', [], { ephemeral: true });
}

function requestApiLogin(ctx = {}) {
  return {
    type: 'collect-secret',
    reason: 'api-login',
    title: 'Save your KABBAK API key',
    description: 'Paste your KABBAK API key. It is stored for this chat account and never shown in the room.',
    ephemeral: true,
    prefix: cmd(ctx),
  };
}

async function completeApiLogin(userId, apiKey, ctx = {}) {
  const info = await verifyApiKey(apiKey);
  userStore.setApiKey(userId, apiKey, {
    accountName: info.name,
    clientId: info.clientId,
    accessLevel: info.accessLevel,
  });
  profileLocationCache.delete(String(userId || ''));
  const loc = info.profile?.location;
  const lat = Number(loc?.latitude ?? loc?.lat);
  const lon = Number(loc?.longitude ?? loc?.lng ?? loc?.lon);
  if (Number.isFinite(lat) && Number.isFinite(lon) && !userStore.getLocation(userId)) {
    userStore.setLocation(userId, {
      latitude: lat,
      longitude: lon,
      label: String(loc?.label || '').trim(),
    });
  }
  const who = info.name ? ` as **${info.name}**` : '';
  return card(
    'API Key Saved',
    `Logged in${who}. Your key is stored for this chat account and used for every ${cmd(ctx)} command.\n\nIt is never shown in chat. Use **${cmd(ctx, 'api logout')}** to remove it, or **${cmd(ctx, 'api status')}** to check it.`,
    [],
    { ephemeral: true }
  );
}

function quizCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 5;
  return Math.max(1, Math.min(5, Math.trunc(n)));
}

async function createQuizRound(ctx = {}, categoryId, count) {
  const n = quizCount(count);
  const params = { includeAnswer: 'true', count: n };
  if (categoryId) params.categoryId = categoryId;
  const data = await apiGet('/quiz/session', params, ctx.apiKey);
  const payload = data.data || data;
  const questions = (Array.isArray(payload.questions) ? payload.questions : []).slice(0, 5).map((question) => ({
    prompt: question.prompt || question.question || question.text || 'Question',
    category: question.category || question.categoryId || categoryId || 'general',
    options: (Array.isArray(question.options) ? question.options : []).slice(0, 25),
    correctIndex: Number(question.correctIndex) || 0,
    chosenIndex: null,
  })).filter((question) => question.options.length);
  if (!questions.length) return null;
  const quizId = crypto.randomBytes(8).toString('hex');
  pendingQuizzes.set(quizId, { multi: true, questions });
  setTimeout(() => pendingQuizzes.delete(quizId), QUIZ_TTL_MS);
  return { quizId, questions };
}

function recordQuizAnswer(quizId, questionIndex, optionIndex) {
  const entry = pendingQuizzes.get(String(quizId || ''));
  const question = entry?.questions?.[Number(questionIndex)];
  if (!question) return null;
  question.chosenIndex = Number(optionIndex);
  return entry;
}

function gradeQuizRound(quizId, actorLabel = 'Someone', ctx = {}) {
  const entry = pendingQuizzes.get(String(quizId || ''));
  if (!entry?.questions) {
    return card('Quiz', `This quiz expired. Start a new one with ${cmd(ctx, 'quiz')}.`, [], { ephemeral: true });
  }
  const lines = entry.questions.map((question, index) => {
    const chosen = question.options[question.chosenIndex] || 'No answer';
    const correct = question.options[question.correctIndex] || '?';
    const ok = question.chosenIndex === question.correctIndex;
    return `${ok ? '✅' : '❌'} **${index + 1}.** ${question.prompt}\nYou: ${chosen}\nAnswer: ${correct}`;
  });
  const score = entry.questions.filter((question) => question.chosenIndex === question.correctIndex).length;
  pendingQuizzes.delete(String(quizId || ''));
  return card('Quiz results', lines.join('\n\n'), [
    { name: 'Score', value: `${score}/${entry.questions.length}` },
    { name: 'Player', value: actorLabel },
  ]);
}

function quizCardFromQuestion(q, index, total) {
  const options = Array.isArray(q?.options) ? q.options : [];
  const quizId = crypto.randomBytes(8).toString('hex');
  const buttons = options.slice(0, 5).map((option, optionIndex) => ({
    id: `quiz:${quizId}:${optionIndex}`,
    label: truncate(`${optionIndex + 1}. ${option || `Option ${optionIndex + 1}`}`, 80),
  }));
  if (options.length) {
    pendingQuizzes.set(quizId, {
      prompt: q.prompt || q.text || '',
      category: q.category || q.categoryId || 'general',
      options,
      correctIndex: Number(q.correctIndex) || 0,
    });
    setTimeout(() => pendingQuizzes.delete(quizId), QUIZ_TTL_MS);
  }
  return card(
    total > 1 ? `Quiz ${index + 1}/${total}` : 'Quiz Question',
    q.prompt || q.question || q.text || 'No question',
    [{ name: 'Category', value: q.category || q.categoryId || 'general' }],
    { type: 'quiz', quizId, footer: 'Anyone can tap an answer.', buttons }
  );
}

async function startQuiz(ctx = {}, categoryId, count) {
  try {
    const n = quizCount(count);
    const params = { includeAnswer: 'true', count: n };
    if (categoryId) params.categoryId = categoryId;
    const data = await apiGet('/quiz/session', params, ctx.apiKey);
    const payload = data.data || data;
    const questions = Array.isArray(payload.questions) ? payload.questions : [];
    if (!questions.length) {
      return card('Quiz', 'No questions available.');
    }
    return questions.map((question, index) => quizCardFromQuestion(question, index, questions.length));
  } catch (e) {
    return card('Quiz Error', e.message);
  }
}

function answerQuiz(quizId, chosenIndex, actorLabel = 'Someone', ctx = {}) {
  const entry = pendingQuizzes.get(String(quizId || ''));
  if (!entry) {
    return card('Quiz', `This quiz expired. Start a new one with ${cmd(ctx, 'quiz')}.`, [], { ephemeral: true });
  }
  const index = Number(chosenIndex);
  const isCorrect = index === entry.correctIndex;
  const chosen = entry.options[index] || '?';
  const correct = entry.options[entry.correctIndex] || '?';
  pendingQuizzes.delete(String(quizId || ''));
  return card('Quiz Question', entry.prompt || '', [
    { name: 'Category', value: entry.category },
    {
      name: isCorrect ? '✅ Correct' : '❌ Wrong',
      value: `${actorLabel} chose: ${chosen}\nCorrect answer: ${correct}`,
    },
  ]);
}

function isTextPrefix(ctx = {}) {
  return !String(ctx.prefix || '/kabbak').startsWith('/');
}

function handleQuizMenu() {
  return card('Quiz', 'Pick a category and 4 or 5 questions, then Start. Each question is a dropdown.', [], {
    type: 'quiz-menu',
    buttons: [
      { id: 'quiz:count:4', label: '4 questions' },
      { id: 'quiz:count:5', label: '5 questions' },
      { id: 'quiz:start', label: 'Start' },
    ],
  });
}

function handleTextMenu() {
  return card('Text', 'Search the library or read a section.', [], {
    type: 'text',
    buttons: [
      { id: 'text:menu:search', label: 'Search' },
      { id: 'text:menu:section', label: 'Read' },
    ],
  });
}

function handleTarotMenu(ctx = {}) {
  return card('Tarot', 'Pick an action. Draw opens a form for the spread, deck, and print options.', [], {
    type: 'tarot',
    buttons: [
      { id: 'tarot:menu:draw', label: 'Draw' },
      { id: 'tarot:menu:card', label: 'Card' },
      { id: 'tarot:menu:cards', label: 'Search' },
      { id: 'tarot:menu:templates', label: 'Templates' },
    ],
  });
}

function handleConfig(ctx = {}) {
  const visibility = userStore.getReplyVisibility(ctx.userId);
  const hasKey = userStore.hasApiKey(ctx.userId);
  return card('Config', `Reply visibility: **${visibility}**\nAPI key: ${hasKey ? 'saved' : 'not saved'}\n\nUse the buttons, or ${cmd(ctx, 'api login')} and ${cmd(ctx, 'reply private')}.`, [], {
    ephemeral: true,
    type: 'config',
    buttons: [
      { id: 'config:api:login', label: 'API login' },
      { id: 'config:api:status', label: 'API status' },
      { id: 'config:api:logout', label: 'API logout' },
      { id: 'config:reply:public', label: 'Replies public', disabled: visibility !== 'private' },
      { id: 'config:reply:private', label: 'Replies private', disabled: visibility === 'private' },
    ],
  });
}

function handleReply(ctx = {}) {
  const mode = String(ctx.mode || ctx.visibility || '').toLowerCase();
  if (mode !== 'public' && mode !== 'private') {
    const current = userStore.getReplyVisibility(ctx.userId);
    return card('Reply visibility', `Replies are **${current}** (default is public).\n${cmd(ctx, 'reply private')} — only you see them\n${cmd(ctx, 'reply public')} — show them in the channel`);
  }
  userStore.setReplyVisibility(ctx.userId, mode);
  return card(
    'Reply visibility',
    mode === 'private'
      ? 'Replies are now private. On Discord only you can see them.'
      : 'Replies are now public.'
  );
}

function handleHelp(ctx = {}) {
  const p = (path) => `**${cmd(ctx, path)}**`;
  if (isTextPrefix(ctx)) {
    return card('KABBAK', 'Menus open with buttons. Text shortcuts still work.', [
      { name: 'Settings', value: `${p('config')} — API key and public/private replies\n${p('reply private')} / ${p('reply public')}`, inline: false },
      { name: 'Readings', value: `${p('tarot')} — draw, card, search, templates\n${p('iching')} — draw a spread, or ${p('iching 24')}`, inline: false },
      { name: 'Time', value: `${p('now')} — your API location, or ${p('now timezone:America/Los_Angeles')}\n${p('calendar')}`, inline: false },
      { name: 'Library', value: `${p('text')} — search or read a section\n${p('gematria 111')}\n${p('shem vehuiah')} — 72 Shem HaMephorash angels\n${p('quiz')}`, inline: false },
    ]);
  }
  return card('KABBAK', 'Each command opens a private menu. The finished result is public unless you set replies to private.', [
    { name: 'Settings', value: `${p('config')} — API key and whether replies are public or private`, inline: false },
    { name: 'Readings', value: `${p('tarot')} — draw a spread, look up a card, or search\n${p('iching')} — same draw layouts, using an I Ching deck`, inline: false },
    { name: 'Time', value: `${p('now')} — sky snapshot from your API location, or a timezone\n${p('calendar')} — this week from that location`, inline: false },
    { name: 'Library', value: `${p('text')} — search the library or read a section\n${p('gematria')} — words for a number\n${p('shem')} — 72 Shem HaMephorash angels, joined to tarot and Enochian\n${p('quiz')} — a short round`, inline: false },
  ]);
}

async function resolveNamedArgs(group, subcommand, args = {}) {
  const next = { ...args };
  if (next.spread) next.spread = await resolveChoice('spread', next.spread);
  if (next.deck) next.deck = await resolveDeck(next.deck, group === 'iching' ? 'iching' : 'tarot');
  if (next.template) next.template = await resolveChoice('template', next.template);
  if (next.tattva) next.tattva = await resolveChoice('tattva', next.tattva);
  if (next.category) next.category = await resolveChoice('category', next.category);
  if (group === 'tarot' && subcommand === 'card' && next.name) {
    next.name = await resolveChoice('name', next.name);
  }
  if (next.source) next.source = await resolveChoice('source', next.source);
  if (next.work) next.work = await resolveChoice('work', next.work, { source: next.source });
  if (next.section) {
    next.section = await resolveChoice('section', next.section, {
      source: next.source,
      work: next.work,
    });
  }
  return next;
}

function withReplyVisibility(result, userId, args = {}) {
  const requested = String(args.visibility || args.mode || '').toLowerCase();
  const oneShot = requested === 'private' || args.private === true
    ? 'private'
    : (requested === 'public' || args.public === true ? 'public' : '');
  const mode = oneShot || userStore.getReplyVisibility(userId);
  if (mode !== 'private' || !result || result.type === 'collect-secret') return result;
  if (Array.isArray(result)) return result.map((item) => (item && typeof item === 'object' ? { ...item, ephemeral: true } : item));
  return { ...result, ephemeral: true };
}

async function routeDispatch({ userId, group = '', subcommand = '', args = {}, prefix = '/kabbak' } = {}) {
  const apiKey = resolveUserApiKey(userId);
  let resolved;
  try {
    resolved = await resolveNamedArgs(group, subcommand, args);
  } catch (error) {
    return card('Deck', error.message || 'That deck could not be used.');
  }
  const ctx = { userId, apiKey, prefix, ...resolved };
  args = resolved;
  if (group === 'api') {
    if (subcommand === 'login') return requestApiLogin(ctx);
    if (subcommand === 'status') return handleApiStatus(ctx);
    if (subcommand === 'logout') return handleApiLogout(ctx);
    return card('API', `Use **${cmd(ctx, 'api login')}** to save a key, **status** to check it, or **logout** to remove it.`);
  }
  if (group === 'tarot') {
    switch (subcommand) {
      case 'draw':
        return handleTarot({ action: 'pull', spread: args.spread, ...ctx });
      case 'card':
        return handleTarotCard(args.name, apiKey, ctx);
      case 'cards':
        return handleTarot({ action: 'cards', q: args.query, ...ctx });
      case 'spreads':
        return handleTarot({ action: 'spreads', ...ctx });
      case 'templates':
        return handleTarot({ action: 'templates', ...ctx });
      default:
        return card('Tarot', 'Pick a subcommand: draw, card, cards, spreads, or templates.');
    }
  }
  if (group === 'text') {
    if (subcommand === 'sources') return handleTextSources();
    if (subcommand === 'search') return handleSearch(args.query || '', ctx);
    if (subcommand === 'section') {
      return handleTextSection({
        sourceId: args.source,
        workId: args.work,
        sectionId: args.section,
        verse: args.verse,
        ...ctx,
      });
    }
    return card('Text', 'Pick a subcommand: search, sources, or section.');
  }
  switch (subcommand) {
    case 'help':
      return handleHelp(ctx);
    case 'config':
      return handleConfig(ctx);
    case 'tarot':
      return handleTarotMenu(ctx);
    case 'text':
      return handleTextMenu(ctx);
    case 'reply':
      return handleReply(ctx);
    case 'now':
      return handleNow({
        timezone: args.timezone,
        date: args.date,
        ...ctx,
      });
    case 'calendar':
      return handleCalendar(ctx);
    case 'iching':
      if (args.action === 'draw') return handleIChingDraw(ctx);
      if (args.number) return handleIChing({ number: args.number, ...ctx });
      return handleIChingMenu();
    case 'gematria':
      return handleGematria({ value: args.value, language: args.language, method: args.method, ...ctx });
    case 'shem':
      return handleShem({ query: args.query, ...ctx });
    case 'relations':
      return handleRelations({ query: args.query, kind: args.kind, id: args.id, ...ctx });
    case 'quiz':
      if (args.category || args.count != null) return startQuiz(ctx, args.category, args.count);
      return handleQuizMenu();
    default:
      return card('KABBAK', `Unknown subcommand — try ${cmd(ctx, 'help')} to see every command.`);
  }
}

async function dispatch(input = {}) {
  const result = await routeDispatch(input);
  return withReplyVisibility(result, input.userId, input.args || {});
}

module.exports = {
  dispatch,
  completeApiLogin,
  answerQuiz,
  createQuizRound,
  recordQuizAnswer,
  gradeQuizRound,
  requestApiLogin,
};
