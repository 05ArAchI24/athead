'use strict';

const { app, BrowserWindow, ipcMain, protocol, net, shell, safeStorage, nativeImage, globalShortcut } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const ym = require('./yandex.cjs');

app.setName('athead');
// Web Audio (визуализатор) должен получать разрешение на запуск без клика,
// иначе после восстановления сессии эквалайзер может молчать.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const ROOT = path.join(__dirname, '..');
const RENDERER_DIR = path.join(ROOT, 'renderer');
const PRELOAD = path.join(__dirname, 'preload.cjs');

let mainWindow = null;
let tokens = null; // { accessToken, refreshToken } — только в main-процессе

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

const DEFAULT_PALETTE = { accent: [255, 210, 90], alt: [138, 124, 255] };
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
  const small = image.resize({ width: 40, height: 40, quality: 'good' });
  const size = small.getSize();
  if (!size.width || !size.height) return DEFAULT_PALETTE;
  const bitmap = small.toBitmap();
  const buckets = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0, h: 0, s: 0, l: 0 }));
  for (let i = 0; i + 3 < bitmap.length; i += 4) {
    const b = bitmap[i];
    const g = bitmap[i + 1];
    const r = bitmap[i + 2];
    const a = bitmap[i + 3];
    if (a < 160) continue;
    const hsl = rgbToHsl(r / 255, g / 255, b / 255);
    if (hsl.l < 0.08 || hsl.l > 0.94) continue;
    const weight = (0.12 + hsl.s * 1.5) * (1 - Math.abs(hsl.l - 0.52) * 1.15);
    if (weight <= 0.015) continue;
    const idx = Math.min(11, Math.floor(hsl.h * 12));
    const bucket = buckets[idx];
    bucket.w += weight;
    bucket.r += r * weight;
    bucket.g += g * weight;
    bucket.b += b * weight;
    bucket.h += hsl.h * weight;
    bucket.s += hsl.s * weight;
    bucket.l += hsl.l * weight;
  }
  const ranked = buckets
    .map((bucket) => {
      if (bucket.w <= 0) return null;
      const hsl = rgbToHsl(bucket.r / bucket.w / 255, bucket.g / bucket.w / 255, bucket.b / bucket.w / 255);
      return { w: bucket.w, h: hsl.h, s: bucket.s / bucket.w, l: bucket.l / bucket.w };
    })
    .filter(Boolean)
    .sort((a, b) => b.w - a.w);
  if (!ranked.length || ranked[0].s < 0.08) return DEFAULT_PALETTE;

  const top = ranked[0];
  const accent = hslToRgb(top.h, clamp(Math.max(top.s, 0.62), 0.6, 0.9), clamp(top.l, 0.6, 0.7));

  const alternative = ranked.slice(1).find((bucket) => hueDistance(bucket.h, top.h) > 0.11 && bucket.w > 0.03);
  let alt;
  if (alternative) {
    alt = hslToRgb(alternative.h, clamp(Math.max(alternative.s, 0.5), 0.45, 0.85), clamp(alternative.l, 0.5, 0.62));
  } else {
    alt = hslToRgb((top.h + 0.11) % 1, clamp(Math.max(top.s * 0.85, 0.48), 0.45, 0.8), 0.58);
  }
  return { accent, alt };
}

async function fetchPalette(url) {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return DEFAULT_PALETTE;
  if (paletteCache.has(url)) return paletteCache.get(url);
  if (palettePending.has(url)) return palettePending.get(url);
  const job = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      let res;
      try {
        res = await net.fetch(url, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) return DEFAULT_PALETTE;
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length > 8 * 1024 * 1024) return DEFAULT_PALETTE;
      const image = nativeImage.createFromBuffer(buffer);
      if (image.isEmpty()) return DEFAULT_PALETTE;
      return paletteFromImage(image);
    } catch {
      return DEFAULT_PALETTE;
    }
  })();
  palettePending.set(url, job);
  const palette = await job;
  palettePending.delete(url);
  paletteCache.set(url, palette);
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
  handle('ym:playlist', (payload) => ym.getPlaylist(null, payload || {}));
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
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('win:close', () => mainWindow && mainWindow.close());
  ipcMain.handle('win:is-maximized', () => Boolean(mainWindow && mainWindow.isMaximized()));
}

/* ------------------------------------------------------------------ */
/*  Окно                                                               */
/* ------------------------------------------------------------------ */

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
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
      backgroundThrottling: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('maximize', () => sendToRenderer('win:maximized', true));
  mainWindow.on('unmaximize', () => sendToRenderer('win:maximized', false));
  mainWindow.on('closed', () => {
    mainWindow = null;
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

/* ------------------------------------------------------------------ */
/*  Жизненный цикл                                                     */
/* ------------------------------------------------------------------ */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('ru.athead.player');
    registerAppProtocol();
    migrateLegacyAuth();
    registerIpc();
    createWindow();
    registerMediaKeys();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('will-quit', () => {
    try {
      globalShortcut.unregisterAll();
    } catch {
      /* ignore */
    }
  });
}
