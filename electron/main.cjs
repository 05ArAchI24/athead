'use strict';

const { app, BrowserWindow, ipcMain, protocol, net, shell, safeStorage, nativeImage, globalShortcut, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const ym = require('./yandex.cjs');
const { createTrayController } = require('./tray.cjs');
const { createUpdater } = require('./updater.cjs');

app.setName('athead');
// Web Audio (визуализатор) должен получать разрешение на запуск без клика,
// иначе после восстановления сессии эквалайзер может молчать.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const ROOT = path.join(__dirname, '..');
const RENDERER_DIR = path.join(ROOT, 'renderer');
const PRELOAD = path.join(__dirname, 'preload.cjs');

let mainWindow = null;
let tokens = null; // { accessToken, refreshToken } — только в main-процессе
let trayController = null;
let updater = null;
let isQuitting = false;
let closeToTray = true; // настройка рендерера, по умолчанию «сворачивать в трей»
const MINI_WIDTH = 380;
const MINI_HEIGHT = 120;
let miniMode = false;
let miniSavedBounds = null;
let miniWasMaximized = false;

/* ------------------------------------------------------------------ */
/*  Хранилище токенов (DPAPI через safeStorage)                        */
/* ------------------------------------------------------------------ */

function authFilePath() {
  return path.join(app.getPath('userData'), 'auth.json');
}

// Один раз переносим сохранённый токен из старой папки Volna (DPAPI-шифрование
// привязано к пользователю Windows, поэтому файл расшифровывается как прежде).
function migrateLegacyAuth() {
  const target = authFilePath();
  try {
    if (fs.existsSync(target)) return;
    const appData = app.getPath('appData');
    for (const legacyName of ['Volna', 'volna']) {
      const legacy = path.join(appData, legacyName, 'auth.json');
      if (legacy === target || !fs.existsSync(legacy)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(legacy, target);
      return;
    }
  } catch (err) {
    console.error('[auth] Не удалось перенести старый токен:', err);
  }
}

function readTokens() {
  if (tokens) return tokens;
  try {
    const raw = JSON.parse(fs.readFileSync(authFilePath(), 'utf8'));
    let json;
    if (raw.enc && safeStorage.isEncryptionAvailable()) {
      json = safeStorage.decryptString(Buffer.from(raw.data, 'base64'));
    } else if (!raw.enc) {
      json = Buffer.from(raw.data, 'base64').toString('utf8');
    } else {
      return null;
    }
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed.accessToken === 'string' && parsed.accessToken) {
      tokens = {
        accessToken: parsed.accessToken,
        refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '',
      };
      return tokens;
    }
  } catch {
    /* файла нет или он повреждён */
  }
  return null;
}

function writeTokens(next) {
  tokens = next;
  const dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  const file = authFilePath();
  const payload = JSON.stringify(next);
  let stored;
  if (safeStorage.isEncryptionAvailable()) {
    stored = { v: 1, enc: true, data: safeStorage.encryptString(payload).toString('base64') };
  } else {
    stored = { v: 1, enc: false, data: Buffer.from(payload, 'utf8').toString('base64') };
  }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(stored), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function clearTokens() {
  tokens = null;
  try {
    fs.rmSync(authFilePath(), { force: true });
  } catch {
    /* ignore */
  }
}

function cleanToken(value) {
  let v = String(value || '').trim();
  v = v.replace(/^["']|["']$/g, '').replace(/\s+/g, '');
  v = v.replace(/^(OAuth|Bearer)\s*/i, '');
  return v;
}

function tokenTail(token) {
  return token ? token.slice(-4) : '';
}

/* ------------------------------------------------------------------ */
/*  Ошибки IPC                                                         */
/* ------------------------------------------------------------------ */

function serializeError(err) {
  return {
    code: (err && err.code) || 'ERROR',
    message: (err && err.message) || 'Что-то пошло не так. Попробуйте ещё раз.',
    status: (err && err.status) || 0,
  };
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      if (!err || !err.code) console.error(`[ipc ${channel}]`, err);
      return { ok: false, error: serializeError(err) };
    }
  });
}

function requireAccessToken() {
  const t = readTokens();
  if (!t || !t.accessToken) throw new ym.YmError('AUTH_REQUIRED', 'Подключите Яндекс Музыку, чтобы продолжить.');
  return t.accessToken;
}

/* ------------------------------------------------------------------ */
/*  Авторизация                                                        */
/* ------------------------------------------------------------------ */

async function authStatus() {
  const t = readTokens();
  if (!t || !t.accessToken) return { connected: false, tokenPresent: false };
  try {
    const account = await ym.accountStatus(t.accessToken);
    return { connected: true, account, tokenTail: tokenTail(t.accessToken), hasRefresh: Boolean(t.refreshToken) };
  } catch (err) {
    if (err.code === 'AUTH_EXPIRED' || err.code === 'FORBIDDEN' || err.code === 'BAD_REQUEST') {
      return { connected: false, tokenPresent: true, expired: true, message: err.message };
    }
    return { connected: false, tokenPresent: true, offline: true, message: err.message };
  }
}

async function authSave(input) {
  const accessToken = cleanToken(input && input.accessToken);
  const refreshToken = cleanToken(input && input.refreshToken);
  if (!accessToken) throw new ym.YmError('BAD_REQUEST', 'Вставьте access token.');
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(accessToken)) {
    throw new ym.YmError('BAD_REQUEST', 'Токен выглядит некорректно: проверьте, что скопировали его целиком.');
  }
  let account;
  try {
    account = await ym.accountStatus(accessToken);
  } catch (err) {
    if (err.code === 'AUTH_EXPIRED' || err.code === 'FORBIDDEN') {
      throw new ym.YmError('AUTH_EXPIRED', 'Токен не подошёл: Яндекс Музыка его не приняла. Проверьте, что это действующий access_token для Яндекс Музыки.');
    }
    throw err;
  }
  writeTokens({ accessToken, refreshToken });
  return { account, tokenTail: tokenTail(accessToken), hasRefresh: Boolean(refreshToken) };
}

/* ------------------------------------------------------------------ */
/*  Палитра обложки                                                    */
/* ------------------------------------------------------------------ */

const DEFAULT_PALETTE = { accent: [226, 230, 240], alt: [132, 142, 175] };
const paletteCache = new Map();
const palettePending = new Map();

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function rgbToHsl(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: h / 6, s, l };
}

function hslToRgb(h, s, l) {
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [Math.round(hue2rgb(p, q, h + 1 / 3) * 255), Math.round(hue2rgb(p, q, h) * 255), Math.round(hue2rgb(p, q, h - 1 / 3) * 255)];
}

function hueDistance(a, b) {
  const d = Math.abs(a - b);
  return Math.min(d, 1 - d);
}

function paletteFromImage(image) {
  const small = image.resize({ width: 64, height: 64, quality: 'good' });
  const size = small.getSize();
  if (!size.width || !size.height) return DEFAULT_PALETTE;
  const bitmap = small.toBitmap();

  const BUCKETS = 24;
  const buckets = Array.from({ length: BUCKETS }, () => ({
    w: 0,
    sinH: 0,
    cosH: 0,
    s: 0,
    l: 0,
  }));

  let totalPx = 0;
  let sumL = 0;
  let tintSin = 0;
  let tintCos = 0;
  let tintW = 0;

  for (let i = 0; i + 3 < bitmap.length; i += 4) {
    const b = bitmap[i];
    const g = bitmap[i + 1];
    const r = bitmap[i + 2];
    const a = bitmap[i + 3];
    if (a < 160) continue;

    const hsl = rgbToHsl(r / 255, g / 255, b / 255);
    totalPx++;
    sumL += hsl.l;

    if (hsl.l < 0.07 || hsl.l > 0.95) continue;

    if (hsl.s > 0.03) {
      const tw = hsl.s * (1 - Math.abs(hsl.l - 0.5));
      const rad = hsl.h * Math.PI * 2;
      tintSin += Math.sin(rad) * tw;
      tintCos += Math.cos(rad) * tw;
      tintW += tw;
    }

    // Серые/почти серые пиксели не пускаем в цветовые корзины,
    // чтобы чёрно-белый фон не уводил всё в жёлто-красный hue=0.
    if (hsl.s < 0.14) continue;

    const weight = Math.pow(hsl.s, 1.35) * (1 - Math.abs(hsl.l - 0.5) * 1.15);
    if (weight <= 0.012) continue;

    const idx = Math.min(BUCKETS - 1, Math.floor(hsl.h * BUCKETS));
    const bucket = buckets[idx];
    const rad = hsl.h * Math.PI * 2;
    bucket.w += weight;
    bucket.sinH += Math.sin(rad) * weight;
    bucket.cosH += Math.cos(rad) * weight;
    bucket.s += hsl.s * weight;
    bucket.l += hsl.l * weight;
  }

  if (!totalPx) return DEFAULT_PALETTE;

  const ranked = buckets
    .map((bucket) => {
      if (bucket.w <= 0) return null;
      let h = Math.atan2(bucket.sinH, bucket.cosH) / (Math.PI * 2);
      if (h < 0) h += 1;
      const s = bucket.s / bucket.w;
      const l = bucket.l / bucket.w;
      const score = bucket.w * (0.5 + s);
      return { w: bucket.w, score, h, s, l };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  const totalColorWeight = ranked.reduce((sum, x) => sum + x.w, 0);
  const top = ranked[0];

  // Ч/б или тёмная обложка без выраженного цвета — нейтральная палитра
  if (!top || totalColorWeight < 0.06 || top.s < 0.18) {
    const avgL = sumL / totalPx;
    let neutralHue = 0;
    let neutralTint = 0;
    if (tintW > 0.001) {
      neutralHue = Math.atan2(tintSin, tintCos) / (Math.PI * 2);
      if (neutralHue < 0) neutralHue += 1;
      neutralTint = clamp((tintW / totalPx) * 2.5, 0, 0.22);
    }
    const accentL = avgL < 0.28 ? 0.82 : avgL > 0.78 ? 0.72 : 0.86;
    const accent = hslToRgb(neutralHue, neutralTint, accentL);
    const alt = hslToRgb(
      (neutralHue + 0.08) % 1,
      clamp(neutralTint + 0.08, 0.06, 0.26),
      0.62
    );
    return { accent, alt };
  }

  const accent = hslToRgb(
    top.h,
    clamp(Math.max(top.s * 0.95, 0.52), 0.52, 0.88),
    clamp(top.l, 0.56, 0.72)
  );

  const alternative = ranked
    .slice(1)
    .find((bucket) => hueDistance(bucket.h, top.h) > 0.12 && bucket.w > Math.max(0.025, top.w * 0.12));

  let alt;
  if (alternative) {
    alt = hslToRgb(
      alternative.h,
      clamp(Math.max(alternative.s * 0.9, 0.45), 0.45, 0.82),
      clamp(alternative.l, 0.52, 0.64)
    );
  } else {
    const compHue = (top.h + 0.5) % 1;
    const analogHue = (top.h + 0.11) % 1;
    const altHue = hueDistance(compHue, top.h) > 0.15 ? compHue : analogHue;
    alt = hslToRgb(
      altHue,
      clamp(Math.max(top.s * 0.75, 0.42), 0.42, 0.76),
      0.58
    );
  }

  return { accent, alt };
}

/** Для палитры достаточно 200×200: не тянем и не декодируем полноразмерную обложку. */
function paletteSourceUrl(url) {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^(.*\/)(\d+)x(\d+)$/);
    if (m && Math.max(Number(m[2]), Number(m[3])) > 200) {
      u.pathname = `${m[1]}200x200`;
      return { key: u.href, fetchUrl: u.href, original: url };
    }
    return { key: url, fetchUrl: url, original: url };
  } catch {
    return { key: url, fetchUrl: url, original: url };
  }
}

async function fetchPalette(url) {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return DEFAULT_PALETTE;
  const source = paletteSourceUrl(url);
  const key = source.key;
  if (paletteCache.has(key)) return paletteCache.get(key);
  if (palettePending.has(key)) return palettePending.get(key);
  const job = (async () => {
    try {
      const load = async (target) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        let res;
        try {
          res = await net.fetch(target, { signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) return null;
        const buffer = Buffer.from(await res.arrayBuffer());
        if (buffer.length > 8 * 1024 * 1024) return null;
        const image = nativeImage.createFromBuffer(buffer);
        if (image.isEmpty()) return null;
        return paletteFromImage(image);
      };
      const small = await load(source.fetchUrl);
      if (small) return small;
      if (source.fetchUrl !== source.original) {
        const original = await load(source.original);
        if (original) return original;
      }
      return DEFAULT_PALETTE;
    } catch {
      return DEFAULT_PALETTE;
    }
  })();
  palettePending.set(key, job);
  const palette = await job;
  palettePending.delete(key);
  paletteCache.set(key, palette);
  if (paletteCache.size > 300) {
    const first = paletteCache.keys().next().value;
    paletteCache.delete(first);
  }
  return palette;
}

/* ------------------------------------------------------------------ */
/*  Протокол app://                                                    */
/* ------------------------------------------------------------------ */

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

function isAllowedAudioUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    // Ссылки на аудио, которые возвращает resolveTrackUrl: api.music.yandex.net/get-mp3/...
    if (host === 'api.music.yandex.net' && url.pathname.startsWith('/get-mp3/')) return true;
    // На случай редиректов/прямых ссылок CDN Яндекс Музыки.
    if (host === 'strm.yandex.net' || host.endsWith('.strm.yandex.net')) return true;
    return false;
  } catch {
    return false;
  }
}

// Аудио проксируется через app://athead/audio?src=..., чтобы для <audio> оно было
// same-origin: иначе Web Audio API не отдаёт данные анализатору (CORS-tainted media)
// и полоски эквалайзера не могли бы реагировать на реальный звук.
async function proxyAudio(request) {
  try {
    const reqUrl = new URL(request.url);
    const src = reqUrl.searchParams.get('src') || '';
    if (!isAllowedAudioUrl(src)) return new Response('Bad audio source', { status: 400 });

    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 YaBrowser/25.6.0.0 Safari/537.36',
      Accept: '*/*',
    };
    const range = request.headers.get('range');
    if (range) headers.Range = range;

    const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
    const upstream = await net.fetch(src, { method, headers });
    if (method === 'HEAD') {
      try {
        await upstream.body?.cancel();
      } catch {
        /* ignore */
      }
    }

    if (upstream.status !== 200 && upstream.status !== 206) {
      try {
        await upstream.body?.cancel();
      } catch {
        /* ignore */
      }
      return new Response('Audio unavailable', { status: upstream.status || 502 });
    }

    const out = new Headers();
    const contentType = upstream.headers.get('content-type') || '';
    out.set('Content-Type', /^audio\//i.test(contentType) ? contentType : 'audio/mpeg');
    for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const value = upstream.headers.get(name);
      if (value) out.set(name, value);
    }
    out.set('Cache-Control', 'no-store');
    return new Response(method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: out,
    });
  } catch {
    return new Response('Audio unavailable', { status: 502 });
  }
}

function registerAppProtocol() {
  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'athead') return new Response('Not found', { status: 404 });
      if (url.pathname === '/audio') return await proxyAudio(request);
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/' || rel === '') rel = '/index.html';
      const filePath = path.normalize(path.join(RENDERER_DIR, rel));
      if (filePath !== RENDERER_DIR && !filePath.startsWith(RENDERER_DIR + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }
      return await net.fetch(pathToFileURL(filePath).toString());
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

/* ------------------------------------------------------------------ */
/*  IPC                                                                */
/* ------------------------------------------------------------------ */

function registerIpc() {
  handle('ym:auth:status', () => authStatus());
  handle('ym:auth:save', (input) => authSave(input));
  handle('ym:auth:logout', () => {
    clearTokens();
    return { ok: true };
  });

  handle('ym:home', (force) => ym.getHome(null, Boolean(force)));
  handle('ym:chart', () => ym.getChartCached(null));
  handle('ym:search', (payload) => ym.search(null, payload || {}));
  handle('ym:album', (id) => ym.getAlbum(null, id));
  handle('ym:playlist', (payload) => ym.getPlaylist(requireAccessToken(), payload || {}));
  handle('ym:playlists:create', (payload) => ym.createPlaylist(requireAccessToken(), payload || {}));
  handle('ym:playlists:edit', (payload) => ym.editPlaylist(requireAccessToken(), payload || {}));
  handle('ym:playlists:delete', (payload) => ym.deletePlaylist(requireAccessToken(), payload || {}));
  handle('ym:playlists:add-track', (payload) => ym.addTrackToPlaylist(requireAccessToken(), payload || {}));
  handle('ym:playlists:remove-track', (payload) => ym.removeTrackFromPlaylist(requireAccessToken(), payload || {}));
  handle('ym:playlists:toggle-like', (payload) => ym.toggleLikePlaylist(requireAccessToken(), payload || {}));
  handle('ym:playlists', (uid) => ym.getUserPlaylists(requireAccessToken(), uid));
  handle('ym:likes:list', (uid) => ym.getLikes(requireAccessToken(), uid));
  handle('ym:likes:toggle', (payload) => ym.toggleLike(requireAccessToken(), payload && payload.uid, payload || {}));
  handle('ym:artist', (id) => ym.getArtist(requireAccessToken(), id));
  handle('ym:wave:start', (payload) => ym.waveStart(requireAccessToken(), payload || {}));
  handle('ym:wave:next', (payload) => ym.waveNext(requireAccessToken(), payload || {}));
  handle('ym:wave:feedback', (payload) => ym.waveFeedback(requireAccessToken(), payload || {}));
  handle('ym:track-url', (payload) => ym.resolveTrackUrl(requireAccessToken(), payload || {}));
  handle('ym:url:invalidate', (payload) => {
    ym.invalidateTrackUrl(payload || {});
    return { ok: true };
  });
  handle('ym:lyrics', (payload) => ym.getLyrics(requireAccessToken(), payload || {}));

  handle('app:palette', (url) => fetchPalette(url));
  handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, userData: app.getPath('userData') }));

  ipcMain.on('win:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.on('win:toggle-maximize', () => {
    if (!mainWindow) return;
    if (miniMode) {
      applyMiniMode(false);
      return;
    }
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('win:close', () => mainWindow && mainWindow.close());
  ipcMain.handle('win:is-maximized', () => Boolean(mainWindow && mainWindow.isMaximized()));
  ipcMain.handle('win:mini', (_event, on) => applyMiniMode(Boolean(on)));
  ipcMain.handle('win:get-state', () => ({
    mini: miniMode,
    closeToTray,
    trayAvailable: Boolean(trayController && trayController.isReady()),
    maximized: Boolean(mainWindow && mainWindow.isMaximized()),
  }));
  ipcMain.on('win:set-close-to-tray', (_event, on) => {
    closeToTray = on !== false;
  });
  ipcMain.on('win:tray-snapshot', (_event, snapshot) => {
    if (trayController && snapshot && typeof snapshot === 'object') trayController.setSnapshot(snapshot);
  });

  handle('updater:state', () => updater.getState());
  handle('updater:check', () => updater.checkNow());
  handle('updater:install', () => updater.install());

  // Таймер сна: main-процесс шлёт тики затухания и финальный сигнал, чтобы
  // таймер и плавное затухание работали и в скрытом в трей окне.
  ipcMain.on('sleep:arm', (_event, endsAt) => armSleepBridge(endsAt));
  ipcMain.on('sleep:clear', () => clearSleepBridge());
}

/* ------------------------------------------------------------------ */
/*  Таймер сна (мост из main в renderer)                               */
/* ------------------------------------------------------------------ */

let sleepFadeAtTimer = null;
let sleepEndTimer = null;
let sleepFadeInterval = null;

function clearSleepBridge() {
  if (sleepFadeAtTimer) clearTimeout(sleepFadeAtTimer);
  if (sleepEndTimer) clearTimeout(sleepEndTimer);
  if (sleepFadeInterval) clearInterval(sleepFadeInterval);
  sleepFadeAtTimer = null;
  sleepEndTimer = null;
  sleepFadeInterval = null;
}

function startSleepFadeTicks(endsAt) {
  if (sleepFadeInterval) clearInterval(sleepFadeInterval);
  sleepFadeInterval = setInterval(() => {
    if (Date.now() >= endsAt) {
      clearInterval(sleepFadeInterval);
      sleepFadeInterval = null;
      return;
    }
    sendToRenderer('sleep:drive', 'tick');
  }, 80);
  if (sleepFadeInterval.unref) sleepFadeInterval.unref();
}

function armSleepBridge(endsAt) {
  clearSleepBridge();
  const deadline = Number(endsAt);
  const now = Date.now();
  if (!Number.isFinite(deadline) || deadline <= now || deadline - now > 24 * 60 * 60 * 1000) return;
  const delay = Math.max(0, deadline - now);
  const fadeAt = deadline - 5000;
  if (fadeAt > now) {
    sleepFadeAtTimer = setTimeout(() => {
      sleepFadeAtTimer = null;
      startSleepFadeTicks(deadline);
    }, fadeAt - now);
    if (sleepFadeAtTimer.unref) sleepFadeAtTimer.unref();
  } else {
    startSleepFadeTicks(deadline);
  }
  sleepEndTimer = setTimeout(() => {
    sleepEndTimer = null;
    clearSleepBridge();
    sendToRenderer('sleep:drive', 'end');
  }, delay);
  if (sleepEndTimer.unref) sleepEndTimer.unref();
}

/* ------------------------------------------------------------------ */
/*  Окно                                                               */
/* ------------------------------------------------------------------ */

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/* ------------------------------------------------------------------ */
/*  Окно: показать / скрыть, мини-плеер                                */
/* ------------------------------------------------------------------ */

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  try {
    mainWindow.moveTop();
  } catch {
    /* ignore */
  }
}

function toggleMainWindowVisibility() {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()) {
    mainWindow.hide();
    return;
  }
  showMainWindow();
}

/** Включает/выключает мини-плеер в том же BrowserWindow (380×120, поверх всех окон). */
function applyMiniMode(on) {
  const want = Boolean(on);
  if (!mainWindow || mainWindow.isDestroyed()) return { mini: miniMode };
  if (want === miniMode) {
    if (want) showMainWindow();
    return { mini: miniMode };
  }

  if (want) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    miniWasMaximized = mainWindow.isMaximized();
    miniSavedBounds = mainWindow.getNormalBounds();
    const ref = mainWindow.getBounds();
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    if (mainWindow.isMaximized()) mainWindow.unmaximize();

    miniMode = true;
    mainWindow.setMinimumSize(320, 100);
    mainWindow.setResizable(false);
    mainWindow.setMaximizable(false);
    mainWindow.setFullScreenable(false);
    try {
      mainWindow.setAlwaysOnTop(true, 'floating');
    } catch {
      mainWindow.setAlwaysOnTop(true);
    }

    const display = screen.getDisplayMatching(ref);
    const wa = display.workArea;
    const pad = 12;
    let x = ref.x + ref.width - MINI_WIDTH - 16;
    let y = ref.y + 16;
    x = Math.min(Math.max(x, wa.x + pad), wa.x + wa.width - MINI_WIDTH - pad);
    y = Math.min(Math.max(y, wa.y + pad), wa.y + wa.height - MINI_HEIGHT - pad);
    mainWindow.setBounds({
      x: Math.round(x),
      y: Math.round(y),
      width: MINI_WIDTH,
      height: MINI_HEIGHT,
    });
    mainWindow.show();
    mainWindow.focus();
  } else {
    miniMode = false;
    try {
      mainWindow.setAlwaysOnTop(false);
    } catch {
      /* ignore */
    }
    mainWindow.setResizable(true);
    mainWindow.setMaximizable(true);
    mainWindow.setFullScreenable(true);

    const restore = miniSavedBounds || { x: 80, y: 60, width: 1380, height: 880 };
    const display = screen.getDisplayMatching(restore);
    const wa = display.workArea;
    const width = Math.min(Math.max(restore.width, 1000), wa.width);
    const height = Math.min(Math.max(restore.height, 680), wa.height);
    const x = Math.min(Math.max(restore.x, wa.x), wa.x + wa.width - width);
    const y = Math.min(Math.max(restore.y, wa.y), wa.y + wa.height - height);
    mainWindow.setBounds({ x: Math.round(x), y: Math.round(y), width, height });
    mainWindow.setMinimumSize(1000, 680);
    if (miniWasMaximized) mainWindow.maximize();
    miniSavedBounds = null;
    miniWasMaximized = false;
    mainWindow.show();
    mainWindow.focus();
  }

  sendToRenderer('win:mini', miniMode);
  if (trayController) trayController.setMini(miniMode);
  return { mini: miniMode };
}

function createWindow() {
  const iconPath = path.join(ROOT, 'assets', 'icon.png');
  let windowIcon = null;
  try {
    if (fs.existsSync(iconPath)) {
      const img = nativeImage.createFromPath(iconPath);
      if (!img.isEmpty()) windowIcon = img;
    }
  } catch {
    /* иконка не критична для запуска */
  }
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1000,
    minHeight: 680,
    frame: false,
    show: false,
    backgroundColor: '#08090c',
    title: 'athead',
    icon: windowIcon || undefined,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // В свёрнутом/скрытом окне рендерер тормозит rAF и таймеры (меньше CPU/памяти),
      // звук при этом продолжает играть в фоне.
      backgroundThrottling: true,
    },
  });

  miniMode = false;
  miniSavedBounds = null;
  miniWasMaximized = false;

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });
  mainWindow.on('maximize', () => sendToRenderer('win:maximized', true));
  mainWindow.on('unmaximize', () => sendToRenderer('win:maximized', false));
  mainWindow.on('close', (event) => {
    // «×» и Alt+F4 сворачивают в трей, пока это включено в настройках и трей доступен.
    if (!isQuitting && closeToTray && trayController && trayController.isReady()) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    miniMode = false;
    miniSavedBounds = null;
    miniWasMaximized = false;
    if (trayController) trayController.setMini(false);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://athead/')) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  mainWindow.loadURL('app://athead/index.html');
}

function registerMediaKeys() {
  const bindings = [
    ['MediaPlayPause', 'playpause'],
    ['MediaNextTrack', 'next'],
    ['MediaPreviousTrack', 'prev'],
    ['MediaStop', 'stop'],
  ];
  for (const [accelerator, action] of bindings) {
    try {
      globalShortcut.register(accelerator, () => sendToRenderer('media-key', action));
    } catch {
      /* клавиша занята другим приложением — не критично */
    }
  }
}

function registerGlobalHotkey() {
  try {
    const ok = globalShortcut.register('Control+Alt+A', () => toggleMainWindowVisibility());
    if (!ok) console.warn('[hotkey] Ctrl+Alt+A уже занят другим приложением');
  } catch (err) {
    console.warn('[hotkey] Не удалось зарегистрировать Ctrl+Alt+A:', err && err.message ? err.message : err);
  }
}

/* ------------------------------------------------------------------ */
/*  Жизненный цикл                                                     */
/* ------------------------------------------------------------------ */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('ru.athead.player');
    registerAppProtocol();
    migrateLegacyAuth();

    updater = createUpdater({
      onState: (state) => sendToRenderer('updater:status', state),
    });

    trayController = createTrayController({
      iconPath: path.join(ROOT, 'assets', 'icon.ico'),
      fallbackIconPath: path.join(ROOT, 'assets', 'icon.png'),
      onShow: () => showMainWindow(),
      onToggleVisibility: () => toggleMainWindowVisibility(),
      onToggleMini: () => applyMiniMode(!miniMode),
      onAction: (action) => sendToRenderer('media-key', action),
      onQuit: () => {
        isQuitting = true;
        app.quit();
      },
    });
    trayController.ensure();

    registerIpc();
    createWindow();
    registerMediaKeys();
    registerGlobalHotkey();
    updater.start();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (updater) updater.stop();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('will-quit', () => {
    clearSleepBridge();
    if (trayController) trayController.destroy();
    try {
      globalShortcut.unregisterAll();
    } catch {
      /* ignore */
    }
  });
}
