'use strict';

/**
 * Иконка athead в системном трее: меню управления плеером, подсказка с текущим
 * треком и клик ЛКМ для показа/скрытия окна.
 */

const { Tray, Menu, nativeImage } = require('electron');
const fs = require('node:fs');

function cleanText(value, max = 120) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function createTrayController({
  iconPath,
  fallbackIconPath,
  onToggleVisibility,
  onShow,
  onToggleMini,
  onAction,
  onQuit,
}) {
  let tray = null;
  let ready = false;
  let mini = false;
  let snapshot = { title: '', artist: '', isPlaying: false, hasTrack: false };

  function loadIcon() {
    const candidates = [iconPath, fallbackIconPath].filter(Boolean);
    for (const file of candidates) {
      try {
        if (!fs.existsSync(file)) continue;
        // createFromPath корректно читает .ico и работает внутри app.asar;
        // createFromBuffer — запасной вариант (например, для PNG).
        let image = null;
        try {
          image = nativeImage.createFromPath(file);
        } catch {
          image = null;
        }
        if (!image || image.isEmpty()) {
          try {
            image = nativeImage.createFromBuffer(fs.readFileSync(file));
          } catch {
            image = null;
          }
        }
        if (image && !image.isEmpty()) return image;
      } catch {
        /* пробуем следующий файл */
      }
    }
    return null;
  }

  function tooltip() {
    if (!snapshot.hasTrack && !snapshot.title) return 'athead — музыкальный плеер';
    const title = cleanText(snapshot.title, 90);
    const artist = cleanText(snapshot.artist, 40);
    const text = `athead — ${title}${artist ? ` — ${artist}` : ''}`;
    return text.length > 124 ? `${text.slice(0, 123)}…` : text;
  }

  function rebuildMenu() {
    if (!ready || !tray || tray.isDestroyed()) return;
    const hasTrack = Boolean(snapshot.hasTrack || snapshot.title);
    const menu = Menu.buildFromTemplate([
      {
        label: 'Открыть athead',
        click: () => onShow && onShow(),
      },
      {
        label: 'Мини-плеер',
        type: 'checkbox',
        checked: Boolean(mini),
        click: () => onToggleMini && onToggleMini(),
      },
      { type: 'separator' },
      {
        label: snapshot.isPlaying ? 'Пауза' : 'Играть',
        enabled: hasTrack,
        click: () => onAction && onAction('playpause'),
      },
      {
        label: 'Следующий трек',
        enabled: hasTrack,
        click: () => onAction && onAction('next'),
      },
      {
        label: 'Предыдущий трек',
        enabled: hasTrack,
        click: () => onAction && onAction('prev'),
      },
      { type: 'separator' },
      {
        label: 'Выход',
        click: () => onQuit && onQuit(),
      },
    ]);
    tray.setContextMenu(menu);
  }

  function updateHover() {
    if (!ready || !tray || tray.isDestroyed()) return;
    try {
      tray.setToolTip(tooltip());
    } catch {
      /* ignore */
    }
  }

  function ensure() {
    if (ready && tray && !tray.isDestroyed()) return tray;
    try {
      const image = loadIcon();
      if (!image) throw new Error('не найден файл иконки трея');
      tray = new Tray(image);
      tray.setToolTip(tooltip());
      tray.on('click', () => onToggleVisibility && onToggleVisibility());
      // На Windows контекстное меню по ПКМ появляется автоматически из setContextMenu.
      ready = true;
      rebuildMenu();
      return tray;
    } catch (err) {
      console.error('[tray] Не удалось создать иконку в трее:', err && err.message ? err.message : err);
      try {
        if (tray && !tray.isDestroyed()) tray.destroy();
      } catch {
        /* ignore */
      }
      tray = null;
      ready = false;
      return null;
    }
  }

  function setSnapshot(next) {
    const value = next && typeof next === 'object' ? next : {};
    const updated = {
      title: cleanText(value.title, 160),
      artist: cleanText(value.artist, 160),
      isPlaying: Boolean(value.isPlaying),
      hasTrack: Boolean(value.hasTrack || value.title),
    };
    const changed =
      updated.title !== snapshot.title ||
      updated.artist !== snapshot.artist ||
      updated.isPlaying !== snapshot.isPlaying ||
      updated.hasTrack !== snapshot.hasTrack;
    if (!changed) return;
    snapshot = updated;
    updateHover();
    rebuildMenu();
  }

  function setMini(value) {
    const on = Boolean(value);
    if (on === mini) return;
    mini = on;
    rebuildMenu();
  }

  function isReady() {
    return Boolean(ready && tray && !tray.isDestroyed());
  }

  function destroy() {
    ready = false;
    if (tray) {
      try {
        if (!tray.isDestroyed()) tray.destroy();
      } catch {
        /* ignore */
      }
    }
    tray = null;
  }

  return {
    ensure,
    setSnapshot,
    setMini,
    rebuildMenu,
    isReady,
    destroy,
  };
}

module.exports = { createTrayController };
