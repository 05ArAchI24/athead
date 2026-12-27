'use strict';

/**
 * Автообновление athead через GitHub Releases (electron-updater).
 *
 * Модуль намеренно ленивый: electron-updater подключается только в упакованной
 * сборке, установленной через NSIS-установщик (рядом с exe есть app-update.yml).
 * Портативная сборка `npm run pack` и режим разработки не содержат node_modules /
 * app-update.yml, поэтому там обновление просто отключено и приложение стартует как обычно.
 */

const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const FIRST_CHECK_DELAY_MS = 8000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 30000;

const SILENT_LOGGER = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function friendlyError(err) {
  const raw = String((err && (err.message || err)) || '').replace(/\s+/g, ' ').trim();
  if (/net::ERR_|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network error|ERR_INTERNET/i.test(raw)) {
    return 'Нет связи с GitHub. Проверьте подключение к интернету и попробуйте ещё раз.';
  }
  if (/404|cannot find latest\.yml|latest\.yml.*not found|HttpError: 404/i.test(raw)) {
    return 'В последнем релизе на GitHub пока нет файла обновлений (latest.yml). Возможно, релиз ещё публикуется — попробуйте позже.';
  }
  if (/sha512|checksum|checksum mismatch/i.test(raw)) {
    return 'Скачанный файл обновления не прошёл проверку целостности. Попробуйте проверить обновления ещё раз.';
  }
  if (/access denied|EACCES|EPERM|permission/i.test(raw)) {
    return 'Нет доступа к папке установки. Запустите установку обновления от имени администратора или переустановите athead.';
  }
  if (!raw) return 'Не удалось проверить обновления. Попробуйте ещё раз.';
  return raw.length > 260 ? `${raw.slice(0, 257)}…` : raw;
}

function createUpdater({ onState } = {}) {
  const currentVersion = app.getVersion();
  const configPath = path.join(process.resourcesPath || '', 'app-update.yml');

  let availability = { enabled: false, reason: 'dev', message: '' };
  if (!app.isPackaged) {
    availability = {
      enabled: false,
      reason: 'dev',
      message: 'В режиме разработки автообновление отключено. Оно работает в установленной сборке.',
    };
  } else if (!fs.existsSync(configPath)) {
    availability = {
      enabled: false,
      reason: 'portable',
      message: 'Это портативная сборка без установщика. Автообновление работает только в версии, установленной через установщик athead.',
    };
  } else {
    availability = { enabled: true, reason: '', message: '' };
  }

  let autoUpdater = null;
  let loaded = false;
  let enabled = false;
  let checkPromise = null;
  let firstTimer = null;
  let intervalTimer = null;
  let timersStarted = false;
  let installing = false;

  let state = {
    enabled: Boolean(availability.enabled),
    status: availability.enabled ? 'idle' : 'disabled',
    currentVersion,
    version: '',
    percent: 0,
    message: availability.message || '',
    reason: availability.reason || '',
    checkedAt: 0,
  };

  function snapshot() {
    return { ...state };
  }

  function emit() {
    const snap = snapshot();
    try {
      onState?.(snap);
    } catch {
      /* слушатель не должен ломать обновление */
    }
    return snap;
  }

  function patch(next) {
    state = { ...state, ...next };
    return emit();
  }

  function lockedStatus() {
    return ['checking', 'available', 'downloading', 'downloaded'].includes(state.status);
  }

  function ensureLoaded() {
    if (loaded) return enabled;
    loaded = true;
    if (!availability.enabled) {
      enabled = false;
      return false;
    }
    try {
      // Ленивое подключение: в портативной сборке electron-updater может отсутствовать.
      // eslint-disable-next-line global-require
      const mod = require('electron-updater');
      autoUpdater = mod && mod.autoUpdater;
      if (!autoUpdater) throw new Error('autoUpdater недоступен');
    } catch (err) {
      enabled = false;
      state = {
        ...state,
        enabled: false,
        status: 'disabled',
        reason: 'unavailable',
        message: 'Модуль обновлений не найден в этой сборке. Скачайте свежий установщик вручную.',
      };
      emit();
      return false;
    }

    enabled = true;
    state = { ...state, enabled: true, status: 'idle', reason: '', message: '' };

    try {
      autoUpdater.logger = SILENT_LOGGER;
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = false;
      autoUpdater.allowPrerelease = false;
      autoUpdater.allowDowngrade = false;
    } catch {
      /* настройки не критичны */
    }

    autoUpdater.on('checking-for-update', () => {
      if (state.status === 'checking' || state.status === 'downloaded' || state.status === 'downloading') return;
      state = { ...state, status: 'checking', message: '', percent: 0 };
      emit();
    });
    autoUpdater.on('update-available', (info) => {
      const version = String((info && info.version) || state.version || '');
      state = { ...state, status: 'available', version, percent: 0, message: '' };
      emit();
    });
    autoUpdater.on('update-not-available', (info) => {
      if (state.status === 'downloaded' || state.status === 'downloading') return;
      const version = String((info && info.version) || '');
      state = {
        ...state,
        status: 'not-available',
        version,
        percent: 0,
        checkedAt: Date.now(),
        message: '',
      };
      emit();
    });
    autoUpdater.on('download-progress', (progress) => {
      const percent = clamp(Number(progress && progress.percent) || 0, 0, 100);
      state = { ...state, status: 'downloading', percent, message: '' };
      emit();
    });
    autoUpdater.on('update-downloaded', (info) => {
      const version = String((info && info.version) || state.version || '');
      state = {
        ...state,
        status: 'downloaded',
        version,
        percent: 100,
        checkedAt: Date.now(),
        message: '',
      };
      emit();
    });
    autoUpdater.on('error', (err) => {
      state = {
        ...state,
        status: 'error',
        message: friendlyError(err),
        checkedAt: Date.now(),
      };
      emit();
    });
    return true;
  }

  function getState() {
    return snapshot();
  }

  function checkNow() {
    if (!ensureLoaded()) return Promise.resolve(snapshot());
    if (checkPromise) return checkPromise;
    if (lockedStatus()) return Promise.resolve(snapshot());

    patch({ status: 'checking', message: '', percent: 0 });

    const job = new Promise((resolve) => {
      let settled = false;
      let timeout = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (checkPromise === job) checkPromise = null;
        resolve(snapshot());
      };
      timeout = setTimeout(() => {
        if (settled) return;
        if (state.status === 'checking') {
          patch({
            status: 'error',
            message: 'Проверка обновлений заняла слишком много времени. Попробуйте ещё раз.',
            checkedAt: Date.now(),
          });
        }
        finish();
      }, CHECK_TIMEOUT_MS);

      Promise.resolve()
        .then(() => autoUpdater.checkForUpdates())
        .then(() => {
          // Если событие update-not-available почему-то не пришло, не оставляем вечную проверку.
          if (state.status === 'checking') {
            patch({ status: 'not-available', checkedAt: Date.now() });
          }
          finish();
        })
        .catch((err) => {
          if (state.status !== 'error') {
            patch({ status: 'error', message: friendlyError(err), checkedAt: Date.now() });
          }
          finish();
        });
    });

    checkPromise = job;
    return job;
  }

  function install() {
    if (!ensureLoaded() || !autoUpdater) {
      return Promise.reject(new Error('Автообновление недоступно в этой сборке.'));
    }
    if (state.status !== 'downloaded') {
      return Promise.reject(new Error('Обновление ещё не загружено. Дождитесь окончания загрузки.'));
    }
    if (installing) return Promise.resolve({ ok: true, installing: true });
    installing = true;
    // Даём IPC-ответу уйти в рендерер до того, как electron-updater начнёт закрывать приложение.
    setImmediate(() => {
      try {
        autoUpdater.quitAndInstall(true, true);
      } catch (err) {
        installing = false;
        patch({ status: 'error', message: friendlyError(err), checkedAt: Date.now() });
      }
    });
    return Promise.resolve({ ok: true, installing: true });
  }

  function start() {
    if (!ensureLoaded()) return false;
    if (timersStarted) return true;
    timersStarted = true;
    firstTimer = setTimeout(() => {
      checkNow().catch(() => {});
    }, FIRST_CHECK_DELAY_MS);
    intervalTimer = setInterval(() => {
      checkNow().catch(() => {});
    }, CHECK_INTERVAL_MS);
    if (firstTimer.unref) firstTimer.unref();
    if (intervalTimer.unref) intervalTimer.unref();
    return true;
  }

  function stop() {
    if (firstTimer) clearTimeout(firstTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    firstTimer = null;
    intervalTimer = null;
    timersStarted = false;
  }

  return {
    getState,
    checkNow,
    install,
    start,
    stop,
    isEnabled: () => enabled,
  };
}

module.exports = { createUpdater };
