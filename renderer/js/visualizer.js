/**
 * Ритм-визуализатор для экрана «Сейчас играет».
 *
 * Полоски на фоне строятся по реальному спектру трека: <audio> → Web Audio
 * MediaElementAudioSourceNode → AnalyserNode → canvas. Никаких заранее
 * заготовленных анимаций: если трек молчит или на паузе, полоски опадают.
 * Звук при этом идёт через тот же AudioContext (source → analyser → destination).
 */

const DEFAULT_ACCENT = [255, 207, 92];
const DEFAULT_ALT = [138, 124, 255];

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function rgb(color, alpha = 1) {
  return `rgba(${Math.round(color[0])}, ${Math.round(color[1])}, ${Math.round(color[2])}, ${alpha})`;
}

function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function validColor(value, fallback) {
  return Array.isArray(value) && value.length === 3 && value.every((n) => Number.isFinite(Number(n)))
    ? value.map((n) => clamp(Number(n), 0, 255))
    : fallback.slice();
}

export function createRhythmVisualizer({ audio, canvas, np }) {
  const g = canvas ? canvas.getContext('2d', { alpha: true }) : null;
  const colors = { accent: DEFAULT_ACCENT.slice(), alt: DEFAULT_ALT.slice() };

  let graph = null; // { ctx, source, analyser, freq }
  let graphFailed = false;
  let active = false;
  let raf = 0;
  let lastTs = 0;
  let levels = new Float32Array(0);
  let peaks = new Float32Array(0);
  let barCount = 0;
  let dpr = 1;
  let width = 0;
  let height = 0;
  let cssW = 0;
  let cssH = 0;
  let audible = false;
  let beat = 0;
  let lastBeatValue = -1;

  function ensureGraph() {
    if (graph || graphFailed) return graph;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) {
        graphFailed = true;
        return null;
      }
      const ctx = new Ctx();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.66;
      analyser.minDecibels = -82;
      analyser.maxDecibels = -8;
      const source = ctx.createMediaElementSource(audio);
      source.connect(analyser);
      analyser.connect(ctx.destination);
      graph = {
        ctx,
        source,
        analyser,
        freq: new Uint8Array(analyser.frequencyBinCount),
      };
      const resume = () => {
        if (graph && graph.ctx.state !== 'running') {
          graph.ctx.resume().catch(() => {});
        }
      };
      audio.addEventListener('play', resume);
      audio.addEventListener('playing', resume);
      resume();
      return graph;
    } catch (err) {
      console.warn('[viz] Web Audio недоступен, полоски отключены:', err);
      graphFailed = true;
      graph = null;
      return null;
    }
  }

  function resize(force = false) {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nextCssW = Math.max(1, Math.round(rect.width));
    const nextCssH = Math.max(1, Math.round(rect.height));
    if (!force && nextCssW === cssW && nextCssH === cssH) return;
    cssW = nextCssW;
    cssH = nextCssH;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    width = Math.max(1, Math.round(cssW * dpr));
    height = Math.max(1, Math.round(cssH * dpr));
    canvas.width = width;
    canvas.height = height;

    const nextBars = clamp(Math.round(cssW / 16), 44, 112);
    if (nextBars !== barCount) {
      const prev = levels;
      barCount = nextBars;
      levels = new Float32Array(barCount);
      peaks = new Float32Array(barCount);
      if (prev) {
        const copy = Math.min(prev.length, barCount);
        for (let i = 0; i < copy; i++) levels[i] = prev[i];
      }
    }
  }

  function setBeat(value) {
    const v = Math.round(clamp(value, 0, 1) * 100) / 100;
    if (v === lastBeatValue) return;
    lastBeatValue = v;
    if (np) np.style.setProperty('--beat', String(v));
  }

  function stopLoop() {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  function clearCanvas() {
    if (!g || !width || !height) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, width, height);
  }

  function frame(ts) {
    raf = 0;
    if (!active || !graph || !g) return;

    const now = ts || performance.now();
    const dt = clamp((now - (lastTs || now)) / 1000, 0.001, 0.05);
    lastTs = now;
    resize();

    const { analyser, freq, ctx } = graph;
    analyser.getByteFrequencyData(freq);
    const binCount = freq.length;
    const nyquist = ctx.sampleRate / 2;
    const binHz = nyquist / binCount;
    const playing = !audio.paused && !audio.ended;

    // --- низкие частоты для пульса обложки ---------------------------------
    const bassBins = Math.max(2, Math.round(170 / binHz));
    let bassSum = 0;
    for (let i = 1; i < Math.min(binCount, bassBins); i++) bassSum += freq[i];
    const bass = bassSum / (Math.max(1, bassBins - 1) * 255);
    const targetBeat = playing ? clamp((bass - 0.42) / 0.48, 0, 1) : 0;
    if (targetBeat > beat) beat += (targetBeat - beat) * (1 - Math.exp(-dt * 26));
    else beat *= Math.exp(-dt * 5.2);
    if (beat < 0.004) beat = 0;
    setBeat(beat);

    // --- спектральные полосы (зеркально от центра: бас в середине) ---------
    const fMin = 34;
    const fMax = Math.min(15000, nyquist * 0.94);
    const logSpan = Math.log(fMax / fMin);
    const maxLevel = new Float32Array(barCount);
    let maxAll = 0;

    for (let i = 0; i < barCount; i++) {
      // 0 — центр (низкие частоты), 1 — края (высокие)
      const dist = Math.abs(i + 0.5 - barCount / 2) / (barCount / 2);
      const p = Math.pow(clamp(dist, 0, 0.999), 1.12);
      const half = 0.55 / (barCount / 2);
      const f0 = fMin * Math.exp(logSpan * clamp(p - half, 0, 0.999));
      const f1 = fMin * Math.exp(logSpan * clamp(p + half, 0.001, 1));
      let b0 = Math.floor(f0 / binHz);
      let b1 = Math.ceil(f1 / binHz);
      if (b1 <= b0) b1 = b0 + 1;
      b0 = clamp(b0, 0, binCount - 1);
      b1 = clamp(b1, b0 + 1, binCount);

      let sum = 0;
      let peak = 0;
      for (let b = b0; b < b1; b++) {
        const v = freq[b];
        sum += v;
        if (v > peak) peak = v;
      }
      const avg = sum / (b1 - b0);
      const raw = (avg * 0.55 + peak * 0.45) / 255;
      // Высокие частоты тише — слегка приподнимаем, чтобы полоски у краёв не угасали.
      const tilt = 1 + 0.5 * dist;
      const shaped = clamp((raw * tilt - 0.07) / 0.82, 0, 1);
      const target = playing ? Math.pow(shaped, 1.22) : 0;
      if (target > maxLevel[i]) maxLevel[i] = target;
    }

    // Сглаживание: быстрая атака, музыкальное затухание.
    const attack = 1 - Math.exp(-dt * 30);
    const release = 1 - Math.exp(-dt * 5.6);
    for (let i = 0; i < barCount; i++) {
      const target = maxLevel[i];
      const cur = levels[i];
      const next = target > cur ? cur + (target - cur) * attack : cur + (target - cur) * release;
      levels[i] = next;
      if (next > maxAll) maxAll = next;
      if (next > peaks[i]) peaks[i] = next;
      else peaks[i] = Math.max(next, peaks[i] - dt * 0.22);
    }

    // --- отрисовка ----------------------------------------------------------
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, width, height);
    if (maxAll > 0.004 || playing) {
      const padX = Math.max(6, cssW * 0.012) * dpr;
      const usable = Math.max(1, width - padX * 2);
      const slot = usable / barCount;
      const barW = Math.max(2 * dpr, slot * 0.44);
      const radius = Math.min(barW / 2, 5 * dpr);
      const baseY = height + 2 * dpr;
      const maxBarH = height * 0.74;

      const grad = g.createLinearGradient(0, baseY, 0, baseY - maxBarH);
      grad.addColorStop(0, rgb(colors.accent, 0.98));
      grad.addColorStop(0.45, rgb(mix(colors.accent, colors.alt, 0.55), 0.9));
      grad.addColorStop(1, rgb(colors.alt, 0.34));
      const glow = g.createLinearGradient(0, baseY, 0, baseY - maxBarH);
      glow.addColorStop(0, rgb(colors.accent, 0.22));
      glow.addColorStop(0.6, rgb(mix(colors.accent, colors.alt, 0.6), 0.12));
      glow.addColorStop(1, rgb(colors.alt, 0.03));

      g.globalCompositeOperation = 'lighter';

      // Мягкое свечение (широкие полупрозрачные полосы).
      g.fillStyle = glow;
      for (let i = 0; i < barCount; i++) {
        const level = levels[i];
        if (level <= 0.006) continue;
        const h = Math.max(1 * dpr, maxBarH * Math.pow(level, 1.12));
        const x = padX + i * slot + (slot - barW * 2.4) / 2;
        g.beginPath();
        g.roundRect(x, baseY - h, barW * 2.4, h, [barW, barW, 0, 0]);
        g.fill();
      }

      // Чёткие полоски.
      g.fillStyle = grad;
      for (let i = 0; i < barCount; i++) {
        const level = levels[i];
        if (level <= 0.006) continue;
        const h = Math.max(1.6 * dpr, maxBarH * Math.pow(level, 1.12));
        const x = padX + i * slot + (slot - barW) / 2;
        g.beginPath();
        g.roundRect(x, baseY - h, barW, h, [radius, radius, 0, 0]);
        g.fill();
      }

      // «Пики» — маленькие капли, которые медленно опадают за громкими полосами.
      g.globalCompositeOperation = 'source-over';
      for (let i = 0; i < barCount; i++) {
        const peak = peaks[i];
        if (peak <= 0.09) continue;
        const h = Math.max(1.6 * dpr, maxBarH * Math.pow(peak, 1.12)) + 5 * dpr;
        if (h > maxBarH + 8 * dpr) continue;
        const x = padX + i * slot + (slot - barW) / 2;
        g.fillStyle = rgb(mix(colors.accent, [255, 255, 255], 0.35), 0.55);
        g.beginPath();
        g.roundRect(x, baseY - h - 2.4 * dpr, barW, 2.4 * dpr, [1.2 * dpr, 1.2 * dpr, 1.2 * dpr, 1.2 * dpr]);
        g.fill();
      }
    }

    if (playing) {
      if (!audible) {
        audible = true;
        canvas.classList.add('is-audible');
      }
    } else if (maxAll < 0.012) {
      // Пауза и полоски опали — останавливаем цикл до следующего play.
      audible = false;
      canvas.classList.remove('is-audible');
      clearCanvas();
      lastBeatValue = -1;
      setBeat(0);
      return;
    }

    raf = requestAnimationFrame(frame);
  }

  function kick() {
    if (!active || !g) return;
    if (!ensureGraph()) return;
    if (graph.ctx.state !== 'running') graph.ctx.resume().catch(() => {});
    resize();
    if (!raf) {
      lastTs = performance.now();
      raf = requestAnimationFrame(frame);
    }
  }

  function onPlay() {
    if (active) kick();
  }

  if (audio) {
    audio.addEventListener('play', onPlay);
    audio.addEventListener('playing', onPlay);
    audio.addEventListener('seeked', onPlay);
  }

  window.addEventListener('resize', () => {
    if (active) {
      resize(true);
      if (!raf) kick();
    }
  });

  return {
    setColors(accent, alt) {
      const a = validColor(accent, DEFAULT_ACCENT);
      const b = validColor(alt, DEFAULT_ALT);
      colors.accent = a;
      colors.alt = b;
    },

    setActive(next) {
      const want = Boolean(next);
      if (want === active) {
        if (want) kick();
        return;
      }
      active = want;
      if (!want) {
        stopLoop();
        audible = false;
        canvas?.classList.remove('is-audible');
        levels.fill(0);
        peaks.fill(0);
        beat = 0;
        lastBeatValue = -1;
        setBeat(0);
        clearCanvas();
        return;
      }
      if (!canvas || !g) return;
      resize(true);
      kick();
    },

    /** Принудительно перерисовать (например, после смены размера окна). */
    refresh() {
      if (active) kick();
    },
  };
}
