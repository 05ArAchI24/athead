import { clamp } from './util.js';

const REPEAT_MODES = ['off', 'all', 'one'];
const URL_TTL = 7 * 60 * 1000;

// Аудио идёт через same-origin прокси main-процесса (app://athead/audio?src=...).
// Это нужно, чтобы Web Audio API мог читать звук для эквалайзера на фоне.
function audioProxyUrl(url) {
  if (typeof url !== 'string' || !url) return url;
  if (url.startsWith('app://athead/audio')) return url;
  return `app://athead/audio?src=${encodeURIComponent(url)}`;
}

function sameTrack(a, b) {
  return Boolean(a && b && a.id === b.id && (a.albumId || '') === (b.albumId || ''));
}

function hashString(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export class Player {
  constructor(options) {
    this.resolveUrl = options.resolveUrl;
    this.invalidateUrl = options.invalidateUrl;
    this.onEvent = options.onEvent || (() => {});
    this.onTime = options.onTime || (() => {});
    this.onTrackChanged = options.onTrackChanged || (() => {});
    this.onError = options.onError || (() => {});
    this.onNeedMore = options.onNeedMore || null;
    this.onExtendError = options.onExtendError || null;

    this.queue = [];
    this.index = -1;
    this.context = null;
    this.history = [];

    this.isPlaying = false;
    this.loading = false;
    this.buffering = false;
    this.error = null;
    this.preview = false;

    this.volume = 0.85;
    this.muted = false;
    this.shuffle = false;
    this.repeat = 'off';

    this.currentTimeMs = 0;
    this.durationMs = 0;

    this._wantPlay = false;
    this._loadToken = 0;
    this._retried = false;
    this._failureToken = null;
    this._pendingSeekMs = null;
    this._prefetchTimer = null;
    this._extending = null;
    this._extendTerminated = false;
    this._waitingMore = false;

    this._urlCache = new Map();
    this._inFlight = new Map();

    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.volume = this.volume;

    this._bindAudio();
    this._bindMediaSession();
  }

  /* ----------------------------- getters ----------------------------- */

  get current() {
    return this.queue[this.index] || null;
  }

  get hasTrack() {
    return Boolean(this.current);
  }

  /* ----------------------------- events ------------------------------ */

  _bindAudio() {
    const a = this.audio;
    a.addEventListener('playing', () => {
      this.loading = false;
      this.buffering = false;
      this.isPlaying = true;
      this.error = null;
      this._updateMediaSessionState();
      this._schedulePrefetch();
      this.onEvent('playing');
    });
    a.addEventListener('play', () => {
      this.isPlaying = true;
      this._updateMediaSessionState();
      this.onEvent('playing');
    });
    a.addEventListener('pause', () => {
      if (!this._wantPlay && !this.isPlaying) return;
      this.isPlaying = false;
      this._updateMediaSessionState();
      this.onEvent('paused');
    });
    a.addEventListener('waiting', () => {
      if (!this._wantPlay) return;
      this.buffering = true;
      this.onEvent('buffering');
    });
    a.addEventListener('canplay', () => {
      if (!this.buffering) return;
      this.buffering = false;
      this.onEvent('playing');
    });
    a.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(a.duration) && a.duration > 0) {
        this.durationMs = Math.round(a.duration * 1000);
      }
      if (this._pendingSeekMs != null) {
        const target = Math.min(this._pendingSeekMs, Math.max(0, this.durationMs - 800));
        try {
          a.currentTime = Math.max(0, target) / 1000;
        } catch {
          /* ignore */
        }
        this.currentTimeMs = Math.max(0, target);
        this._pendingSeekMs = null;
      }
      this._emitTime();
      this.onEvent('duration');
    });
    a.addEventListener('timeupdate', () => {
      if (this._pendingSeekMs != null) return;
      this.currentTimeMs = Math.round((a.currentTime || 0) * 1000);
      this._emitTime();
      this.onEvent('tick');
    });
    a.addEventListener('ended', () => this._handleEnded());
    a.addEventListener('error', () => {
      if (!a.getAttribute('src')) return;
      this._handleAudioFailure(this._loadToken);
    });
  }

  _bindMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safe = (action, handler) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        /* некоторые действия не поддерживаются */
      }
    };
    safe('play', () => this.play());
    safe('pause', () => this.pause());
    safe('previoustrack', () => this.prev());
    safe('nexttrack', () => this.next(true));
    safe('stop', () => this.stop());
    safe('seekbackward', () => this.seekBy(-10000));
    safe('seekforward', () => this.seekBy(10000));
    safe('seekto', (details) => {
      if (details && typeof details.seekTime === 'number') this.seek(details.seekTime * 1000);
    });
  }

  _updateMediaSessionMetadata(track) {
    if (!('mediaSession' in navigator) || !track) return;
    try {
      const artwork = [];
      if (track.cover) artwork.push({ src: track.cover, sizes: '400x400', type: 'image/jpeg' });
      if (track.coverLarge) artwork.push({ src: track.coverLarge, sizes: '800x800', type: 'image/jpeg' });
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artistNames || '',
        album: track.album || '',
        artwork,
      });
    } catch {
      /* ignore */
    }
    this._updateMediaSessionState();
  }

  _updateMediaSessionState() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = this.isPlaying ? 'playing' : 'paused';
      if (this.durationMs > 0 && this.durationMs > this.currentTimeMs) {
        navigator.mediaSession.setPositionState({
          duration: this.durationMs / 1000,
          playbackRate: 1,
          position: clamp(this.currentTimeMs / 1000, 0, this.durationMs / 1000),
        });
      }
    } catch {
      /* ignore */
    }
  }

  _emit() {
    this.onEvent('change');
  }

  _emitTime() {
    this.onTime({ currentTimeMs: this.currentTimeMs, durationMs: this.durationMs });
  }

  /* ------------------------------ URL -------------------------------- */

  _cacheKey(track) {
    return `${track.id}:${track.albumId || ''}`;
  }

  async _getUrl(track, force = false) {
    const key = this._cacheKey(track);
    if (!force) {
      const cached = this._urlCache.get(key);
      if (cached && Date.now() - cached.at < URL_TTL) return cached.data;
      if (this._inFlight.has(key)) return this._inFlight.get(key);
    }
    const job = (async () => {
      if (force) {
        this._urlCache.delete(key);
        try {
          await this.invalidateUrl(track);
        } catch {
          /* ignore */
        }
      }
      const data = await this.resolveUrl(track);
      if (!data || !data.url) throw new Error('Сервис не вернул ссылку на аудио.');
      this._urlCache.set(key, { data, at: Date.now() });
      return data;
    })();
    if (!force) {
      this._inFlight.set(key, job);
      job.finally(() => {
        if (this._inFlight.get(key) === job) this._inFlight.delete(key);
      }).catch(() => {});
    }
    return job;
  }

  /* --------------------------- load / play ---------------------------- */

  _clearPrefetch() {
    if (this._prefetchTimer) {
      clearTimeout(this._prefetchTimer);
      this._prefetchTimer = null;
    }
  }

  _schedulePrefetch() {
    this._clearPrefetch();
    this._prefetchTimer = setTimeout(() => {
      const upcoming = this.getUpcoming(1);
      if (upcoming[0]) this._getUrl(upcoming[0]).catch(() => {});
    }, 1200);
  }

  /* --------------------- бесконечная очередь (волна) ------------------- */

  canExtend() {
    const ctx = this.context;
    return Boolean(this.onNeedMore && ctx && ctx.type === 'wave' && !ctx.wave?.terminated && !this._extendTerminated);
  }

  appendTracks(tracks) {
    const list = Array.isArray(tracks) ? tracks.filter((t) => t && t.id && t.title) : [];
    const before = this.queue.length;
    for (const t of list) {
      if (this.queue.some((x) => sameTrack(x, t))) continue;
      this.queue.push(t);
    }
    const added = this.queue.length - before;
    if (added > 0) this.onEvent('queue');
    return added;
  }

  requestMore() {
    if (!this.canExtend()) return Promise.resolve(0);
    if (this._extending) return this._extending.promise;
    const ctx = this.context;
    const before = this.queue.length;
    const token = {};
    const job = (async () => {
      try {
        const res = await Promise.resolve().then(() => this.onNeedMore(ctx));
        if (this.context !== ctx) return 0;
        if (res && res.terminated) {
          this._extendTerminated = true;
          if (ctx.wave) ctx.wave.terminated = true;
        }
        const added = Math.max(0, this.queue.length - before);
        if (added > 0) this.onEvent('queue');
        return added;
      } catch (err) {
        if (this.context === ctx && typeof this.onExtendError === 'function') {
          try {
            this.onExtendError(err);
          } catch {
            /* ignore */
          }
        }
        return 0;
      } finally {
        if (this._extending && this._extending.token === token) this._extending = null;
      }
    })();
    this._extending = { token, promise: job };
    return job;
  }

  _maybePrefetchMore() {
    if (!this.canExtend()) return;
    const remaining = this.queue.length - 1 - this.index;
    const loopingModes = this.shuffle || this.repeat === 'all';
    if (remaining <= 2 || (loopingModes && this.queue.length < 30)) this.requestMore().catch(() => {});
  }

  _setCurrent(index, { autoplay = true, seekMs = 0, pushHistory = true } = {}) {
    if (pushHistory && this.index >= 0) {
      this.history.push(this.index);
      if (this.history.length > 100) this.history.shift();
    }
    this.index = index;
    this.currentTimeMs = seekMs || 0;
    this.durationMs = this.current?.durationMs || 0;
    this._loadCurrent({ autoplay, seekMs });
    this._maybePrefetchMore();
  }

  async _loadCurrent({ autoplay = true, seekMs = 0 } = {}) {
    const token = ++this._loadToken;
    const track = this.current;
    this._clearPrefetch();
    this._retried = false;
    this._failureToken = null;
    this.error = null;
    this.preview = false;
    this.buffering = false;
    this.currentTimeMs = seekMs || 0;
    this.durationMs = track?.durationMs || 0;
    this._pendingSeekMs = seekMs > 0 ? seekMs : null;

    if (!track) {
      this._wantPlay = false;
      this.loading = false;
      this.isPlaying = false;
      this._detachAudio();
      this._updateMediaSessionMetadata(null);
      this.onTrackChanged(null, 'cleared');
      this._emit();
      return;
    }

    this._updateMediaSessionMetadata(track);
    this.onTrackChanged(track, 'load');

    if (!autoplay) {
      this._wantPlay = false;
      this.loading = false;
      this.isPlaying = false;
      this._emit();
      return;
    }

    this._wantPlay = true;
    this.loading = true;
    this.isPlaying = false;
    this._emit();

    try {
      const data = await this._getUrl(track);
      if (token !== this._loadToken) return;
      this.preview = Boolean(data.preview);
      this._attachSource(data.url, token);
    } catch (err) {
      if (token !== this._loadToken) return;
      this.loading = false;
      this.isPlaying = false;
      this.error = { code: err.code || 'ERROR', message: err.message || 'Не удалось получить ссылку на трек.' };
      this._emit();
      this.onError(this.error, track);
    }
  }

  _attachSource(url, token) {
    const a = this.audio;
    a.src = audioProxyUrl(url);
    try {
      a.load();
    } catch {
      /* ignore */
    }
    if (!this._wantPlay) {
      this.loading = false;
      this.isPlaying = false;
      this._emit();
      return;
    }
    const p = a.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (token !== this._loadToken) return;
        if (err && err.name === 'AbortError') return;
        this._handleAudioFailure(token);
      });
    }
  }

  _detachAudio() {
    const a = this.audio;
    a.pause();
    if (a.getAttribute('src')) {
      a.removeAttribute('src');
      try {
        a.load();
      } catch {
        /* ignore */
      }
    }
  }

  async _handleAudioFailure(token) {
    if (token !== this._loadToken) return;
    const track = this.current;
    if (!track) return;
    if (this._failureToken === token) return;
    this._failureToken = token;

    if (!this._retried) {
      this._retried = true;
      this.loading = Boolean(this._wantPlay);
      this.error = null;
      this._emit();
      try {
        const data = await this._getUrl(track, true);
        if (token !== this._loadToken) return;
        this.preview = Boolean(data.preview);
        this._failureToken = null;
        this._attachSource(data.url, token);
        return;
      } catch (err) {
        if (token !== this._loadToken) return;
        this.loading = false;
        this.isPlaying = false;
        this._wantPlay = false;
        this.error = { code: err.code || 'PLAYBACK', message: err.message || 'Не удалось воспроизвести трек.' };
        this._emit();
        this.onError(this.error, track);
        return;
      }
    }

    this.loading = false;
    this.isPlaying = false;
    this._wantPlay = false;
    this.error = {
      code: 'PLAYBACK',
      message: 'Не удалось воспроизвести трек. Возможно, он недоступен или нужна подписка Плюс.',
    };
    this._emit();
    this.onError(this.error, track);
  }

  playCollection(tracks, index = 0, context = null, options = {}) {
    const list = Array.isArray(tracks) ? tracks.filter(Boolean) : [];
    if (!list.length) return;
    this.queue = list.slice();
    this.index = clamp(index, 0, list.length - 1);
    if (options.shuffleStart) {
      let r = this.index;
      if (list.length > 1) {
        let guard = 0;
        while (r === this.index && guard++ < 20) r = Math.floor(Math.random() * list.length);
      }
      this.index = r;
    }
    this.context = context || null;
    this.history = [];
    this.error = null;
    this._extendTerminated = false;
    this._waitingMore = false;
    this._extending = null;
    this._setCurrent(this.index, { autoplay: true, seekMs: 0, pushHistory: false });
  }

  play() {
    const track = this.current;
    if (!track) return;
    const failed = Boolean(this.error);
    this.error = null;
    if (!this.audio.getAttribute('src') || failed) {
      this._loadCurrent({ autoplay: true, seekMs: this.currentTimeMs > 500 ? this.currentTimeMs : 0 });
      return;
    }
    this._wantPlay = true;
    this.loading = true;
    this._emit();
    const p = this.audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (err && err.name === 'AbortError') return;
        this._handleAudioFailure(this._loadToken);
      });
    }
  }

  pause() {
    this._wantPlay = false;
    this.audio.pause();
    this.loading = false;
    this.buffering = false;
    this.isPlaying = false;
    this._clearPrefetch();
    this._updateMediaSessionState();
    this._emit();
  }

  toggle() {
    if (!this.current) return;
    if (this.isPlaying || this.loading || this._wantPlay) this.pause();
    else this.play();
  }

  _pickNext(manual) {
    const len = this.queue.length;
    if (len <= 1) return manual ? 0 : -1;
    if (this.shuffle) {
      let r = this.index;
      let guard = 0;
      while (r === this.index && guard++ < 30) r = Math.floor(Math.random() * len);
      return r;
    }
    if (this.index + 1 < len) return this.index + 1;
    if (this.repeat === 'all') return 0;
    return manual ? 0 : -1;
  }

  _advance(manual) {
    const nextIndex = this._pickNext(manual);
    if (nextIndex < 0) {
      this.pause();
      return;
    }
    if (nextIndex === this.index) {
      this.seek(0);
      if (!this.isPlaying) this.play();
      return;
    }
    this._setCurrent(nextIndex, { autoplay: true, seekMs: 0, pushHistory: true });
  }

  next(manual = true) {
    if (!this.current) return;
    if (this.index + 1 >= this.queue.length && this.canExtend()) {
      this._nextWhenMore(manual);
      return;
    }
    this._advance(manual);
  }

  async _nextWhenMore(manual) {
    if (this._waitingMore) return;
    this._waitingMore = true;
    const startIndex = this.index;
    this.buffering = true;
    this._emit();
    let added = 0;
    try {
      added = await this.requestMore();
    } finally {
      this._waitingMore = false;
      this.buffering = false;
    }
    if (!this.current || this.index !== startIndex) {
      this._emit();
      return;
    }
    if (added > 0 && this.index + 1 < this.queue.length) {
      this._advance(manual);
    } else {
      this._emit();
      this._advance(manual);
    }
  }

  prev() {
    if (!this.current) return;
    const elapsed = this.audio.getAttribute('src') ? (this.audio.currentTime || 0) * 1000 : this.currentTimeMs;
    if (elapsed > 3500) {
      this.seek(0);
      return;
    }
    let prevIndex;
    if (this.shuffle && this.history.length) {
      prevIndex = this.history[this.history.length - 1];
      this.history.pop();
    } else if (this.index > 0) {
      prevIndex = this.index - 1;
    } else if (this.repeat === 'all') {
      prevIndex = this.queue.length - 1;
    } else {
      prevIndex = 0;
    }
    if (prevIndex === this.index) {
      this.seek(0);
      return;
    }
    this.history.pop();
    this._setCurrent(prevIndex, { autoplay: true, seekMs: 0, pushHistory: false });
  }

  _handleEnded() {
    if (!this.current) return;
    if (this.repeat === 'one') {
      try {
        this.audio.currentTime = 0;
      } catch {
        /* ignore */
      }
      this.currentTimeMs = 0;
      this.audio.play().catch(() => {});
      return;
    }
    this.next(false);
  }

  jumpTo(index) {
    if (index < 0 || index >= this.queue.length) return;
    if (index === this.index) {
      if (!this.isPlaying) this.play();
      return;
    }
    this._setCurrent(index, { autoplay: true, seekMs: 0, pushHistory: true });
  }

  /* ----------------------------- modes ------------------------------- */

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    this._emit();
  }

  cycleRepeat() {
    const i = REPEAT_MODES.indexOf(this.repeat);
    this.repeat = REPEAT_MODES[(i + 1) % REPEAT_MODES.length];
    this._emit();
  }

  setVolume(value) {
    const v = clamp(Number(value) || 0, 0, 1);
    this.volume = v;
    if (v > 0) this.muted = false;
    this.audio.volume = v;
    this.audio.muted = this.muted;
    this.onEvent('volume');
  }

  toggleMute() {
    this.muted = !this.muted;
    this.audio.muted = this.muted;
    this.onEvent('volume');
  }

  seek(ms) {
    const max = this.durationMs > 0 ? this.durationMs : this.current?.durationMs || 0;
    const target = clamp(Number(ms) || 0, 0, max);
    this.currentTimeMs = target;
    if (this.audio.getAttribute('src')) {
      try {
        this.audio.currentTime = target / 1000;
      } catch {
        this._pendingSeekMs = target;
      }
    } else {
      this._pendingSeekMs = target;
    }
    this._updateMediaSessionState();
    this._emitTime();
  }

  seekBy(deltaMs) {
    const current = this.audio.getAttribute('src') ? (this.audio.currentTime || 0) * 1000 : this.currentTimeMs;
    this.seek(current + deltaMs);
  }

  stop() {
    this.pause();
    this.seek(0);
  }

  /* ----------------------------- queue ------------------------------- */

  getUpcoming(limit = 6) {
    const len = this.queue.length;
    if (!len || this.index < 0) return [];
    if (this.shuffle) {
      return this.queue
        .map((track, i) => ({ track, i, h: hashString(`${track.id}:${i}`) }))
        .filter((x) => x.i !== this.index)
        .sort((a, b) => a.h - b.h)
        .slice(0, limit)
        .map((x) => x.track);
    }
    const out = [];
    for (let i = this.index + 1; i < len && out.length < limit; i++) out.push(this.queue[i]);
    if (this.repeat === 'all') {
      for (let i = 0; i <= this.index && out.length < limit; i++) out.push(this.queue[i]);
    }
    return out;
  }

  addNext(track) {
    if (!track) return;
    if (!this.queue.length) {
      this.playCollection([track], 0, { type: 'queue', title: 'Очередь' });
      return;
    }
    const existing = this.queue.findIndex((t, i) => i !== this.index && sameTrack(t, track));
    if (existing >= 0) {
      this.queue.splice(existing, 1);
      if (existing < this.index) this.index--;
    }
    const at = Math.min(this.queue.length, Math.max(0, this.index + 1));
    this.queue.splice(at, 0, track);
    this.onEvent('queue');
  }

  addToQueue(track) {
    if (!track) return;
    if (!this.queue.length) {
      this.playCollection([track], 0, { type: 'queue', title: 'Очередь' });
      return;
    }
    const existing = this.queue.findIndex((t, i) => i !== this.index && sameTrack(t, track));
    if (existing >= 0) {
      this.queue.splice(existing, 1);
      if (existing < this.index) this.index--;
    }
    this.queue.push(track);
    this.onEvent('queue');
  }

  removeAt(index) {
    if (index < 0 || index >= this.queue.length || index === this.index) return;
    this.queue.splice(index, 1);
    if (index < this.index) this.index--;
    this.onEvent('queue');
  }

  clearUpcoming() {
    if (!this.current) {
      this.clearQueue();
      return;
    }
    const current = this.current;
    this.queue = [current];
    this.index = 0;
    this.history = [];
    this.onEvent('queue');
  }

  clearQueue() {
    this._loadToken++;
    this._clearPrefetch();
    this.queue = [];
    this.index = -1;
    this.context = null;
    this.history = [];
    this._extending = null;
    this._extendTerminated = false;
    this._waitingMore = false;
    this._wantPlay = false;
    this.loading = false;
    this.buffering = false;
    this.isPlaying = false;
    this.error = null;
    this.currentTimeMs = 0;
    this.durationMs = 0;
    this._detachAudio();
    this._updateMediaSessionMetadata(null);
    this.onTrackChanged(null, 'cleared');
    this._emit();
    this._emitTime();
  }

  /* --------------------------- persistence --------------------------- */

  serialize() {
    const currentTimeMs = this.audio.getAttribute('src') ? (this.audio.currentTime || 0) * 1000 : this.currentTimeMs;
    return {
      queue: this.queue.slice(0, 300),
      index: this.index,
      context: this.context,
      currentTimeMs: Math.round(currentTimeMs),
      volume: this.volume,
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
    };
  }

  restore(data) {
    if (!data || !Array.isArray(data.queue)) return false;
    const queue = data.queue.filter((t) => t && t.id && t.title).slice(0, 300);
    if (!queue.length) return false;
    this.queue = queue;
    this.index = clamp(Number(data.index) || 0, 0, queue.length - 1);
    this.context = data.context || null;
    this._extending = null;
    this._extendTerminated = false;
    this._waitingMore = false;
    this.volume = clamp(Number(data.volume ?? 0.85), 0, 1);
    this.muted = Boolean(data.muted);
    this.shuffle = Boolean(data.shuffle);
    this.repeat = REPEAT_MODES.includes(data.repeat) ? data.repeat : 'off';
    const track = this.current;
    this.durationMs = track.durationMs || 0;
    this.currentTimeMs = clamp(Number(data.currentTimeMs) || 0, 0, Math.max(0, this.durationMs - 500));
    this.audio.volume = this.volume;
    this.audio.muted = this.muted;
    this._pendingSeekMs = this.currentTimeMs > 500 ? this.currentTimeMs : null;
    this._updateMediaSessionMetadata(track);
    this.onTrackChanged(track, 'restore');
    this._emit();
    this._emitTime();
    this._maybePrefetchMore();
    return true;
  }
}
