'use strict';

/**
 * Тонкий клиент неофициального API Яндекс Музыки.
 * Все сетевые запросы идут через Chromium-стек Electron (net.fetch),
 * чтобы не упираться в антибот-защиту и CORS.
 */

const crypto = require('node:crypto');
const { net } = require('electron');

const API_BASE = 'https://api.music.yandex.net';
const DESKTOP_CLIENT = 'YandexMusicDesktopAppWindows/5.95.0';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 YaBrowser/25.6.0.0 Safari/537.36';
const SIGN_KEY_DESKTOP = 'kzqU4XhfCaY6B6JTHODeq5';
const SIGN_KEY_DEFAULT = 'p93jhgh689SBReK6ghtw62';
const SIGN_SALT = 'XGRlBW9FXlekgbPrRHuSiA';
const CODECS = ['flac', 'flac-mp4', 'aac-mp4', 'he-aac-mp4', 'aac', 'he-aac', 'mp3'];

class YmError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'YmError';
    this.code = code;
    this.status = status;
  }
}

/* ------------------------------------------------------------------ */
/*  HTTP                                                               */
/* ------------------------------------------------------------------ */

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await net.fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR' || /ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/.test(String(err.message)))) {
      throw new YmError('TIMEOUT', 'Яндекс Музыка отвечает слишком долго. Попробуйте ещё раз.');
    }
    throw new YmError('NETWORK', 'Нет соединения с Яндекс Музыкой. Проверьте интернет.');
  } finally {
    clearTimeout(timer);
  }
}

function mapHttpError(status, body) {
  let apiMessage = '';
  try {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    apiMessage = parsed?.errorDescription || parsed?.message || parsed?.error || '';
    if (typeof apiMessage === 'object') apiMessage = apiMessage.message || '';
  } catch {
    /* тело не JSON — например, HTML-заглушка */
  }
  if (status === 401) {
    return new YmError('AUTH_EXPIRED', 'Токен истёк или недействителен. Обновите access token в настройках.', status);
  }
  if (status === 403) {
    return new YmError('FORBIDDEN', 'Яндекс Музыка отклонила запрос. Возможно, для трека нужна подписка Плюс или он недоступен в вашем регионе.', status);
  }
  if (status === 404) {
    return new YmError('NOT_FOUND', 'Ничего не найдено: возможно, трек или подборка удалены.', status);
  }
  if (status === 400) {
    return new YmError('BAD_REQUEST', apiMessage ? `Некорректный запрос: ${apiMessage}` : 'Некорректный запрос к API.', status);
  }
  if (status === 429) {
    return new YmError('RATE_LIMIT', 'Слишком много запросов. Подождите немного и повторите.', status);
  }
  return new YmError('API_ERROR', `Сервис ответил ошибкой ${status}${apiMessage ? `: ${apiMessage}` : ''}.`, status);
}

async function request(token, endpoint, options = {}) {
  const { method = 'GET', query, form, auth = false, timeout = 15000, headers = {} } = options;
  const url = new URL(endpoint.startsWith('http') ? endpoint : API_BASE + endpoint);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
  }
  const reqHeaders = {
    'User-Agent': USER_AGENT,
    'X-Yandex-Music-Client': DESKTOP_CLIENT,
    'Accept-Language': 'ru',
    Accept: 'application/json',
    ...headers,
  };
  if (auth) {
    if (!token) throw new YmError('AUTH_REQUIRED', 'Подключите Яндекс Музыку, чтобы продолжить.');
    reqHeaders.Authorization = `OAuth ${token}`;
  }
  const init = { method, headers: reqHeaders };
  if (form) {
    reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(form).toString();
  }
  const res = await fetchWithTimeout(url.toString(), init, timeout);
  const text = await res.text();
  if (!res.ok) throw mapHttpError(res.status, text);
  if (!text) return null;
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new YmError('BAD_RESPONSE', 'Сервис вернул неожиданный ответ. Попробуйте ещё раз.');
  }
  return json && Object.prototype.hasOwnProperty.call(json, 'result') ? json.result : json;
}

/* ------------------------------------------------------------------ */
/*  Нормализация данных                                                */
/* ------------------------------------------------------------------ */

function coverUrl(uri, size = 400) {
  if (!uri) return '';
  let value = String(uri).trim();
  if (!value) return '';
  if (value.startsWith('//')) value = 'https:' + value;
  if (!/^https?:\/\//i.test(value)) value = 'https://' + value;
  return value.replace('%%', `${size}x${size}`);
}

function artistNames(list) {
  if (!Array.isArray(list)) return '';
  return list.map((a) => a && a.name).filter(Boolean).join(', ');
}

function normalizeArtists(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((a) => a && a.name)
    .map((a) => ({ id: a.id != null ? String(a.id) : '', name: String(a.name) }));
}

function normalizeTrack(raw, fallback = {}) {
  if (!raw || typeof raw !== 'object' || !raw.title) return null;
  const album = Array.isArray(raw.albums) && raw.albums[0] ? raw.albums[0] : null;
  const coverUri = raw.coverUri || (album && album.coverUri) || raw.ogImage || fallback.coverUri || '';
  const artists = normalizeArtists(raw.artists);
  const fallbackArtist = fallback.artistName || '';
  const names = artists.length ? artists.map((a) => a.name).join(', ') : fallbackArtist || 'Неизвестный исполнитель';
  const id = raw.id != null ? raw.id : raw.realId;
  if (id == null) return null;
  return {
    id: String(id),
    albumId: album && album.id != null ? String(album.id) : fallback.albumId != null ? String(fallback.albumId) : null,
    title: String(raw.title),
    artists,
    artistNames: names,
    album: album?.title || fallback.albumTitle || '',
    cover: coverUrl(coverUri, 400),
    coverLarge: coverUrl(coverUri, 800),
    durationMs: Number(raw.durationMs) || 0,
    explicit:
      raw.explicit === true ||
      raw.contentWarning === 'explicit' ||
      raw.contentWarning === 'explicit-lyrics' ||
      raw.contentWarning === 'explicit-cover',
    available: raw.available !== false,
    previewDurationMs: Number(raw.previewDurationMs) || 0,
  };
}

function normalizeAlbum(raw) {
  if (!raw || raw.id == null) return null;
  return {
    id: String(raw.id),
    type: 'album',
    title: raw.title || 'Без названия',
    subtitle: artistNames(raw.artists) || 'Альбом',
    artists: normalizeArtists(raw.artists),
    cover: coverUrl(raw.coverUri || raw.cover?.uri || raw.ogImage, 600),
    year: raw.year || null,
    trackCount: raw.trackCount || raw.track_count || 0,
  };
}

function normalizePlaylist(raw, fallbackUid) {
  if (!raw || raw.kind == null) return null;
  const ownerUid = raw.owner?.uid ?? raw.uid ?? fallbackUid;
  const coverUri = raw.cover?.uri || raw.ogImage || raw.coverUri || '';
  return {
    id: `${ownerUid}:${raw.kind}`,
    uid: String(ownerUid),
    kind: String(raw.kind),
    type: 'playlist',
    title: raw.title || 'Плейлист',
    subtitle: raw.owner?.name || 'Плейлист',
    ownerName: raw.owner?.name || '',
    cover: coverUrl(coverUri, 600),
    trackCount: raw.trackCount || raw.track_count || 0,
    description: raw.description || '',
  };
}

function normalizeArtist(raw) {
  if (!raw || raw.id == null) return null;
  return {
    id: String(raw.id),
    name: raw.name || 'Исполнитель',
    cover: coverUrl(raw.cover?.uri || raw.ogImage || '', 400),
  };
}

function normalizeStatus(result) {
  const account = result?.account || {};
  const plus = result?.plus || {};
  const fullName = account.displayName || account.fullName || account.login || 'Слушатель';
  return {
    uid: account.uid != null ? String(account.uid) : '',
    login: account.login || '',
    name: fullName,
    firstName: String(fullName).split(/\s+/)[0] || fullName,
    avatar: account.avatarId ? `https://avatars.yandex.net/get-yapic/${account.avatarId}/islands-200` : '',
    hasPlus: Boolean(plus.hasPlus ?? result?.hasPlus ?? account.hasPlus ?? false),
    plusTier: plus.tier || (plus.hasPlus ? 'plus' : ''),
    email: account.email || '',
  };
}

/* ------------------------------------------------------------------ */
/*  Публичные методы                                                   */
/* ------------------------------------------------------------------ */

async function accountStatus(token) {
  const result = await request(token, '/account/status', { auth: true });
  return normalizeStatus(result);
}

async function getChart(token) {
  const result = await request(token, '/landing3/chart', {});
  const chart = result?.chart || {};
  const rawTracks = Array.isArray(chart.tracks) ? chart.tracks : [];
  const tracks = rawTracks
    .map((entry, index) => {
      const raw = entry?.track || entry;
      const track = normalizeTrack(raw, { coverUri: chart.cover?.uri });
      if (!track) return null;
      return {
        ...track,
        rank: entry?.chart?.position ?? index + 1,
        progress: entry?.chart?.progress || null,
        shift: entry?.chart?.shift ?? null,
      };
    })
    .filter(Boolean);
  return {
    type: 'chart',
    id: 'chart',
    title: result?.title || 'Чарт недели',
    description: result?.chartDescription || '',
    subtitle: 'Яндекс Музыка',
    cover: coverUrl(chart.cover?.uri, 800) || tracks[0]?.coverLarge || '',
    durationMs: chart.durationMs || tracks.reduce((sum, t) => sum + t.durationMs, 0),
    trackCount: tracks.length,
    tracks,
  };
}

async function getNewReleases(token) {
  const result = await request(token, '/landing3/new-releases', {});
  const list = Array.isArray(result?.newReleases) ? result.newReleases : [];
  const ids = list
    .slice(0, 12)
    .map((item) => (item && typeof item === 'object' ? item.id : item))
    .filter((id) => id != null);
  if (!ids.length) return [];
  const albums = await request(token, '/albums', {
    method: 'POST',
    form: { 'album-ids': ids.join(',') },
  });
  if (!Array.isArray(albums)) return [];
  return albums.map(normalizeAlbum).filter(Boolean);
}

async function getNewPlaylists(token) {
  const result = await request(token, '/landing3/new-playlists', {});
  const list = Array.isArray(result?.newPlaylists) ? result.newPlaylists : [];
  const ids = list
    .slice(0, 12)
    .map((item) => (item && typeof item === 'object' && item.kind != null ? `${item.uid}:${item.kind}` : null))
    .filter(Boolean);
  if (!ids.length) return [];
  const playlists = await request(token, '/playlists/list', {
    method: 'POST',
    form: { 'playlist-ids': ids.join(',') },
  });
  if (!Array.isArray(playlists)) return [];
  return playlists.map((p) => normalizePlaylist(p)).filter(Boolean);
}

let homeCache = { at: 0, data: null };
let chartCache = { at: 0, data: null };

async function getChartCached(token, force = false) {
  if (force) chartCache = { at: 0, data: null };
  if (chartCache.data && Date.now() - chartCache.at < 5 * 60 * 1000) return chartCache.data;
  const data = await getChart(token);
  chartCache = { at: Date.now(), data };
  return data;
}

async function getHome(token, force = false) {
  if (force) {
    homeCache = { at: 0, data: null };
    chartCache = { at: 0, data: null };
  }
  if (homeCache.data && Date.now() - homeCache.at < 5 * 60 * 1000) return homeCache.data;
  const tasks = [
    getChartCached(token).then((chart) => ({ key: 'chart', value: chart })),
    getNewReleases(token).then((albums) => ({ key: 'albums', value: albums })),
    getNewPlaylists(token).then((playlists) => ({ key: 'playlists', value: playlists })),
  ];
  const settled = await Promise.allSettled(tasks);
  const data = { chart: null, albums: [], playlists: [] };
  let firstError = null;
  for (const item of settled) {
    if (item.status === 'fulfilled') data[item.value.key] = item.value.value;
    else if (!firstError) firstError = item.reason;
  }
  if (!data.chart && !data.albums.length && !data.playlists.length) {
    throw firstError || new YmError('API_ERROR', 'Не удалось загрузить главную страницу.');
  }
  homeCache = { at: Date.now(), data };
  return data;
}

async function search(token, { query, page = 0 } = {}) {
  const text = String(query || '').trim();
  const empty = { query: text, page, tracks: [], albums: [], playlists: [], artists: [], total: 0 };
  if (!text) return empty;
  const result = await request(token, '/search', {
    query: { text, type: 'all', page, nocorrect: 'false', 'playlist-in-best': 'true' },
  });
  const tracks = (result?.tracks?.results || []).map((t) => normalizeTrack(t)).filter(Boolean);
  const albums = (result?.albums?.results || []).map((a) => normalizeAlbum(a)).filter(Boolean);
  const playlists = (result?.playlists?.results || []).map((p) => normalizePlaylist(p)).filter(Boolean);
  const artists = (result?.artists?.results || []).map((a) => normalizeArtist(a)).filter(Boolean);
  return { query: text, page, tracks, albums, playlists, artists, total: Number(result?.tracks?.total) || tracks.length };
}

async function getAlbum(token, id) {
  if (id == null || id === '') throw new YmError('BAD_REQUEST', 'Не указан альбом.');
  const a = await request(token, `/albums/${encodeURIComponent(id)}/with-tracks`, {});
  const coverUri = a?.coverUri || a?.cover?.uri || a?.ogImage || '';
  const tracks = [];
  const volumes = Array.isArray(a?.volumes) ? a.volumes : [];
  for (const volume of volumes) {
    if (!Array.isArray(volume)) continue;
    for (const raw of volume) {
      const track = normalizeTrack(raw, { coverUri, albumTitle: a?.title, albumId: a?.id });
      if (track) {
        if (!track.albumId) track.albumId = String(a.id);
        tracks.push(track);
      }
    }
  }
  const artists = normalizeArtists(a?.artists);
  return {
    type: 'album',
    id: String(a.id),
    title: a.title || 'Альбом',
    subtitle: artists.map((x) => x.name).join(', ') || 'Альбом',
    artists,
    cover: coverUrl(coverUri, 600),
    coverLarge: coverUrl(coverUri, 900),
    description: '',
    genre: a.genre || '',
    year: a.year || null,
    releaseDate: a.releaseDate || '',
    durationMs: tracks.reduce((sum, t) => sum + t.durationMs, 0),
    trackCount: tracks.length,
    tracks,
  };
}

async function getPlaylist(token, { uid, kind }) {
  if (uid == null || kind == null) throw new YmError('BAD_REQUEST', 'Не указан плейлист.');
  const p = await request(token, `/users/${encodeURIComponent(uid)}/playlists/${encodeURIComponent(kind)}`, {});
  const coverUri = p?.cover?.uri || p?.ogImage || p?.coverUri || '';
  const tracks = [];
  const entries = Array.isArray(p?.tracks) ? p.tracks : [];
  for (const entry of entries) {
    const raw = entry?.track || entry;
    const track = normalizeTrack(raw, { coverUri });
    if (track) tracks.push(track);
  }
  return {
    type: 'playlist',
    id: `${uid}:${kind}`,
    uid: String(uid),
    kind: String(kind),
    title: p?.title || 'Плейлист',
    subtitle: p?.owner?.name || 'Плейлист',
    ownerName: p?.owner?.name || '',
    cover: coverUrl(coverUri, 600),
    coverLarge: coverUrl(coverUri, 900),
    description: p?.description || '',
    durationMs: p?.durationMs || tracks.reduce((sum, t) => sum + t.durationMs, 0),
    trackCount: tracks.length,
    tracks,
  };
}

async function getUserPlaylists(token, uid) {
  const result = await request(token, `/users/${encodeURIComponent(uid)}/playlists/list`, { auth: true });
  const list = Array.isArray(result) ? result : [];
  return list
    .map((p) => normalizePlaylist(p, uid))
    .filter(Boolean)
    .map((p) => ({ ...p, subtitle: p.trackCount ? `${p.trackCount} ${plural(p.trackCount, 'трек', 'трека', 'треков')}` : 'Плейлист' }));
}

async function getLikes(token, uid) {
  const result = await request(token, `/users/${encodeURIComponent(uid)}/likes/tracks`, {
    auth: true,
    query: { 'if-modified-since-revision': 0 },
  });
  console.error('[likes-debug]', JSON.stringify(result).slice(0, 800));
  const rawEntries = Array.isArray(result?.library?.tracks) ? result.library.tracks : Array.isArray(result?.tracks) ? result.tracks : [];
  const rawIds = rawEntries.map((entry) => entry?.track?.id ?? entry?.id ?? entry?.trackId ?? entry).filter((x) => x != null).slice(0, 3).map(String);
  if (rawIds.length) {
    try {
      const bulk = await request(token, '/tracks', { method: 'POST', auth: true, form: { 'track-ids': rawIds.join(',') } });
      console.error('[likes-bulk-post]', Array.isArray(bulk) ? `array ${bulk.length} ${JSON.stringify(bulk[0]).slice(0, 500)}` : JSON.stringify(bulk).slice(0, 800));
    } catch (e) {
      console.error('[likes-bulk-post-err]', e.code, e.message);
    }
    try {
      const rich = await request(token, `/users/${encodeURIComponent(uid)}/likes/tracks`, { auth: true, query: { rich: 'true' } });
      const rt = rich?.library?.tracks || rich?.tracks || [];
      console.error('[likes-rich]', Array.isArray(rt) ? `len ${rt.length} ${JSON.stringify(rt[0]).slice(0, 500)}` : JSON.stringify(rich).slice(0, 500));
    } catch (e) {
      console.error('[likes-rich-err]', e.code, e.message);
    }
  }
  const entries = result?.library?.tracks || result?.tracks || [];
  const tracks = entries
    .map((entry) => normalizeTrack(entry?.track || entry))
    .filter(Boolean);
  return { tracks, ids: tracks.map((t) => t.id) };
}

async function toggleLike(token, uid, { trackId, like }) {
  if (trackId == null || trackId === '') throw new YmError('BAD_REQUEST', 'Не указан трек.');
  const action = like ? 'add-multiple' : 'remove';
  await request(token, `/users/${encodeURIComponent(uid)}/likes/tracks/${action}`, {
    method: 'POST',
    auth: true,
    form: { 'track-ids': String(trackId) },
  });
  return { trackId: String(trackId), liked: Boolean(like) };
}

/* ------------------------------------------------------------------ */
/*  Получение прямой ссылки на аудио                                   */
/* ------------------------------------------------------------------ */

const urlCache = new Map(); // key -> { url, preview, at, quality }

function signFileInfo(trackId, quality, codecs, transport, key = SIGN_KEY_DESKTOP) {
  const ts = Math.floor(Date.now() / 1000);
  const message = `${ts}${trackId}${quality}${codecs.join('')}${transport}`;
  const sign = crypto.createHmac('sha256', key).update(message).digest('base64').slice(0, -1);
  return { ts, sign };
}

function parseDownloadXml(xml) {
  const pick = (tag) => {
    const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
    return match ? match[1].trim() : '';
  };
  const host = pick('host');
  const path = pick('path');
  const ts = pick('ts');
  const s = pick('s');
  if (!host || !path || !ts || !s) return null;
  const sign = crypto.createHash('md5').update(SIGN_SALT + path.slice(1) + s).digest('hex');
  return `https://${host}/get-mp3/${sign}/${ts}${path}`;
}

function pickDownloadInfo(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const scored = list
    .filter((item) => item && item.downloadInfoUrl)
    .map((item) => {
      const bitrate = Number(item.bitrateInKbps || item.bitrate_in_kbps || 0);
      const codec = String(item.codec || '').toLowerCase();
      const preview = Boolean(item.preview);
      let score = bitrate;
      if (codec === 'mp3') score += 8;
      if (preview) score -= 10000;
      return { ...item, _score: score, _preview: preview };
    })
    .sort((a, b) => b._score - a._score);
  return scored[0] || null;
}

async function resolveViaDownloadInfo(token, trackId) {
  const info = await request(token, `/tracks/${encodeURIComponent(trackId)}/download-info`, { auth: true });
  const best = pickDownloadInfo(info);
  if (!best) throw new YmError('UNAVAILABLE', 'Для этого трека нет доступного аудио.');
  const res = await fetchWithTimeout(best.downloadInfoUrl, { headers: { 'User-Agent': USER_AGENT } }, 12000);
  if (!res.ok) throw new YmError('UNAVAILABLE', 'Не удалось получить ссылку на аудио.');
  const xml = await res.text();
  const url = parseDownloadXml(xml);
  if (!url) throw new YmError('UNAVAILABLE', 'Сервис вернул ссылку неизвестного формата.');
  return { url, preview: best._preview, quality: best.codec || 'mp3' };
}

async function resolveViaSignedFileInfo(token, trackId, endpoint = '/get-file-info') {
  const quality = 'hq';
  const transport = 'raw';
  const { ts, sign } = signFileInfo(trackId, quality, CODECS, transport);
  const result = await request(token, endpoint, {
    auth: true,
    query: {
      ts,
      trackId,
      quality,
      codecs: CODECS.join(','),
      transports: transport,
      sign,
    },
    headers: { 'X-Yandex-Music-Client': DESKTOP_CLIENT },
  });
  const info = result?.download_info || result;
  const urls = Array.isArray(info?.urls) ? info.urls : [];
  const url = info?.url || urls[0];
  if (!url) throw new YmError('UNAVAILABLE', 'Не удалось получить ссылку на аудио.');
  return { url, preview: false, quality: info?.codec || 'hq' };
}

async function resolveTrackUrl(token, { id, albumId } = {}) {
  if (!id) throw new YmError('BAD_REQUEST', 'Не указан трек.');
  if (!token) throw new YmError('AUTH_REQUIRED', 'Подключите Яндекс Музыку, чтобы слушать треки.');
  const key = `${id}:${albumId || ''}`;
  const cached = urlCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
    return { url: cached.url, preview: cached.preview, quality: cached.quality, cached: true };
  }

  const candidates = [];
  if (albumId) candidates.push(`${id}:${albumId}`);
  candidates.push(String(id));

  let lastError = null;
  for (const candidate of candidates) {
    try {
      const data = await resolveViaDownloadInfo(token, candidate);
      urlCache.set(key, { ...data, at: Date.now() });
      return data;
    } catch (err) {
      if (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REQUIRED' || err.code === 'TIMEOUT' || err.code === 'NETWORK') throw err;
      lastError = err;
    }
  }

  for (const candidate of candidates) {
    for (const endpoint of ['/get-file-info', '/resources/v2/file-info']) {
      try {
        const data = await resolveViaSignedFileInfo(token, candidate, endpoint);
        urlCache.set(key, { ...data, at: Date.now() });
        return data;
      } catch (err) {
        if (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REQUIRED' || err.code === 'TIMEOUT' || err.code === 'NETWORK') throw err;
        lastError = err;
      }
    }
  }

  throw lastError || new YmError('UNAVAILABLE', 'Трек сейчас недоступен для прослушивания.');
}

function invalidateTrackUrl({ id, albumId } = {}) {
  urlCache.delete(`${id}:${albumId || ''}`);
}

function plural(n, one, few, many) {
  const abs = Math.abs(Number(n)) || 0;
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

module.exports = {
  YmError,
  accountStatus,
  getHome,
  search,
  getAlbum,
  getPlaylist,
  getUserPlaylists,
  getLikes,
  toggleLike,
  resolveTrackUrl,
  invalidateTrackUrl,
  getChartCached,
  coverUrl,
};
