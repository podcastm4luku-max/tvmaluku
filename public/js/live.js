(() => {
  const PLAYOUT_CACHE_KEY = 'tv_maluku_playout_cache_v1';

  const state = {
    live: null,
    playout: null,
    activePlayoutItemId: null,
    activeMediaUrl: '',
    schedules: [],
    isPlaying: true,
    userMuted: false,
    autoMutedByPolicy: false,
    showTicker: true,
    fitContain: false,
    hls: null,
    webrtcViewer: null,
    idleTimer: null,
    // Broadcast Audio Stabilizer (Web Audio API Compressor + Smooth Gain)
    audioCtx: null,
    audioSource: null,
    audioCompressor: null,
    audioGain: null,
    audioConnected: false,
    // Network & Anti-Stall Resilience
    pollInFlight: false,
    consecutiveNetErrors: 0,
    serverOffsetMs: 0,
    lastVideoPos: 0,
    stallTicks: 0,
    recoverBackoffMs: 2000,
    lastRecoverAt: 0,
    preloadedUrl: '',
    preloaderEl: null
  };

  const $ = (s) => document.querySelector(s);

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function extractYouTubeId(url) {
    if (!url) return null;
    const match = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    return match ? match[1] : null;
  }

  function isSameOriginUrl(url) {
    if (!url) return false;
    try {
      const parsed = new URL(url, window.location.origin);
      return parsed.origin === window.location.origin;
    } catch {
      return false;
    }
  }

  async function fetchWithTimeout(url, timeoutMs = 4500) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  // ============================================================
  // BROADCAST AUDIO STABILIZER (Loudness Leveler + Fade-In)
  // ============================================================
  function ensureBroadcastAudio(videoEl, url) {
    // Only attach Web Audio node for same-origin videos (avoids CORS silence on external hosts)
    if (!isSameOriginUrl(url)) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      if (!state.audioCtx) {
        state.audioCtx = new AudioCtx();
      }
      if (!state.audioConnected) {
        state.audioSource = state.audioCtx.createMediaElementSource(videoEl);
        state.audioCompressor = state.audioCtx.createDynamicsCompressor();
        // Broadcast-grade AGC/Limiter: prevents loud/quiet jumps between Playout clips
        state.audioCompressor.threshold.setValueAtTime(-18, state.audioCtx.currentTime);
        state.audioCompressor.knee.setValueAtTime(18, state.audioCtx.currentTime);
        state.audioCompressor.ratio.setValueAtTime(6, state.audioCtx.currentTime);
        state.audioCompressor.attack.setValueAtTime(0.005, state.audioCtx.currentTime);
        state.audioCompressor.release.setValueAtTime(0.15, state.audioCtx.currentTime);

        state.audioGain = state.audioCtx.createGain();
        state.audioGain.gain.setValueAtTime(1.0, state.audioCtx.currentTime);

        state.audioSource.connect(state.audioCompressor);
        state.audioCompressor.connect(state.audioGain);
        state.audioGain.connect(state.audioCtx.destination);
        state.audioConnected = true;
      }

      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume().catch(() => {});
      }
    } catch {
      // Fallback safely to native <video> audio if Web Audio is unavailable
    }
  }

  function smoothAudioFadeIn(durationSec = 0.25) {
    if (!state.audioCtx || !state.audioGain || !state.audioConnected) return;
    try {
      const now = state.audioCtx.currentTime;
      state.audioGain.gain.cancelScheduledValues(now);
      state.audioGain.gain.setValueAtTime(0.05, now);
      state.audioGain.gain.linearRampToValueAtTime(1.0, now + durationSec);
    } catch {}
  }

  function unlockAudioOnGesture() {
    const videoEl = $('#tvVideo');
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    if (state.autoMutedByPolicy && !state.userMuted && !videoEl.hidden) {
      videoEl.muted = false;
      videoEl.volume = 1.0;
      state.autoMutedByPolicy = false;
      smoothAudioFadeIn(0.3);
      updateMuteButton();
    }
  }

  function updateMuteButton() {
    const muted = state.userMuted || state.autoMutedByPolicy;
    $('#btnMute').textContent = muted ? '🔇 Bisu' : '🔊 Suara';
  }

  // ============================================================
  // NEXT-CLIP PRELOADER (Zero-Gap Playout Switch on Slow Wi-Fi)
  // ============================================================
  function preloadNextClip(nextItem) {
    if (!nextItem || nextItem.media_type !== 'mp4' || !nextItem.media_url) return;
    const url = nextItem.media_url.trim();
    if (!url || state.preloadedUrl === url) return;
    state.preloadedUrl = url;

    if (!state.preloaderEl) {
      const pre = document.createElement('video');
      pre.preload = 'auto';
      pre.muted = true;
      pre.playsInline = true;
      pre.style.display = 'none';
      document.body.appendChild(pre);
      state.preloaderEl = pre;
    }
    state.preloaderEl.src = url;
    state.preloaderEl.load();
  }

  // ============================================================
  // CLOCK & IDLE HUD
  // ============================================================
  function updateWitClock() {
    const now = new Date(Date.now() + state.serverOffsetMs);
    const utc = now.getTime() + now.getTimezoneOffset() * 60000;
    const wit = new Date(utc + 9 * 3600000);
    const hh = String(wit.getHours()).padStart(2, '0');
    const mm = String(wit.getMinutes()).padStart(2, '0');
    const ss = String(wit.getSeconds()).padStart(2, '0');
    $('#tvClock').textContent = `WIT ${hh}:${mm}:${ss}`;
  }

  function resetIdleTimer() {
    const stage = $('#tvStage');
    stage.classList.remove('hud-idle');
    clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if ($('#tvEpgDrawer').hidden) {
        stage.classList.add('hud-idle');
      }
    }, 4500);
  }

  // ============================================================
  // INITIALIZE & RESILIENT SYNC LOOP
  // ============================================================
  async function initLiveTv() {
    try {
      const [homeRes, poRes] = await Promise.all([
        fetchWithTimeout('/api/home', 6000),
        fetchWithTimeout('/api/playout/now', 5000)
      ]);
      if (homeRes.ok) {
        const data = await homeRes.json();
        state.live = data.liveStream || {};
        state.schedules = data.schedules || [];
      }
      if (poRes.ok) {
        const po = await poRes.json();
        cachePlayoutSnapshot(po);
        state.playout = po;
      }
    } catch (err) {
      console.warn('Initial network slow, loading cached playout:', err.message);
      const cached = loadCachedPlayout();
      if (cached) state.playout = cached;
    }

    renderLiveData();
    if (state.playout && state.playout.enabled && state.playout.currentItem && state.playout.status !== 'STOPPED') {
      applyPlayoutSync(state.playout, true);
    } else {
      renderEpg();
      startSource(state.live?.stream_type, state.live?.stream_url, 0);
    }

    // Resilient background sync & anti-stall watchdog
    setInterval(pollPlayoutNow, 2500);
    setInterval(runStallWatchdog, 2000);
  }

  function cachePlayoutSnapshot(po) {
    if (!po || !po.currentItem) return;
    if (po.serverTimeMs) {
      state.serverOffsetMs = po.serverTimeMs - Date.now();
    }
    try {
      localStorage.setItem(PLAYOUT_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), po }));
    } catch {}
  }

  function loadCachedPlayout() {
    try {
      const raw = localStorage.getItem(PLAYOUT_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.po ? parsed.po : null;
    } catch {
      return null;
    }
  }

  async function pollPlayoutNow() {
    if (state.pollInFlight) return;
    state.pollInFlight = true;
    try {
      const res = await fetchWithTimeout('/api/playout/now', 4000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const po = await res.json();
      state.consecutiveNetErrors = 0;
      state.recoverBackoffMs = 2000;
      cachePlayoutSnapshot(po);
      state.playout = po;
      if (po.enabled && po.currentItem && po.status !== 'STOPPED') {
        applyPlayoutSync(po, false);
      }
    } catch {
      state.consecutiveNetErrors += 1;
      // Do NOT interrupt current playback on transient Wi-Fi glitches!
    } finally {
      state.pollInFlight = false;
    }
  }

  function renderLiveData() {
    const l = state.live || {};
    $('#tvPoster').src = l.poster_url || '/images/studio-live.jpg';
    const progEl = $('#tvProgramName');
    if (progEl) progEl.textContent = l.program_name || l.title || '';
    $('#tvViewers').textContent = Number(l.viewer_count || 0).toLocaleString('id-ID');
    $('#tvTickerLabel').textContent = l.ticker_label || 'TV MALUKU ONLINE';
    const txt = l.ticker_text || 'SEPUTAR MALUKU: PEMBANGUNAN INFRASTRUKTUR MARITIM DI KEPULAUAN MALUKU';
    $('#tvTickerText').textContent = `${txt}   •   ${txt}`;

    const badge = $('#tvLiveBadge');
    if (l.is_live) {
      badge.classList.remove('offline');
      $('#tvLiveText').textContent = 'LIVE TV DIGITAL';
    } else {
      badge.classList.add('offline');
      $('#tvLiveText').textContent = 'OFF AIR';
    }
  }

  function syncLiveStandbyMusic(standby) {
    const wantOn = Boolean(standby && standby.enabled && standby.audio_url);
    if (!wantOn) {
      if (state.standbyAudio) {
        state.standbyAudio.pause();
        state.standbyAudio.currentTime = 0;
      }
      return;
    }
    if (!state.standbyAudio) {
      state.standbyAudio = new Audio();
      state.standbyAudio.loop = true;
      state.standbyAudio.preload = 'auto';
    }
    const audio = state.standbyAudio;
    const url = standby.audio_url.trim();
    audio.loop = standby.audio_loop !== false;
    audio.volume = Math.max(0, Math.min(1, Number(standby.audio_volume ?? 80) / 100));
    audio.muted = !!state.userMuted;
    if (audio.dataset.src !== url) {
      audio.dataset.src = url;
      audio.src = url;
    }
    if (audio.paused) {
      audio.play().catch(() => {
        if (!state.standbyAudioUnlockBound) {
          state.standbyAudioUnlockBound = true;
          const unlock = () => {
            state.standbyAudioUnlockBound = false;
            if (state.playout?.standby?.enabled && state.standbyAudio) {
              state.standbyAudio.muted = !!state.userMuted;
              state.standbyAudio.play().catch(() => {});
            }
          };
          window.addEventListener('pointerdown', unlock, { once: true });
          window.addEventListener('keydown', unlock, { once: true });
        }
      });
    }
  }

  function applyPlayoutSync(po, forceStart = false) {
    // Mode Standby Foto + Musik: tampilkan foto standby penuh & putar musik di TV Digital saat gambar siaran belum siap!
    if (po && po.standby && po.standby.enabled) {
      const sbImg = po.standby.image_url || '/images/studio-live.jpg';
      if (state.webrtcViewer) { state.webrtcViewer.destroy(); state.webrtcViewer = null; }
      if (state.hls) { state.hls.destroy(); state.hls = null; }
      const v = $('#tvVideo');
      const ifr = $('#tvIframe');
      if (v) { v.pause(); v.hidden = true; }
      if (ifr) { ifr.hidden = true; ifr.src = ''; }
      $('#tvCenterBtn').hidden = true;
      $('#tvStage').classList.remove('sim-playing');
      const poster = $('#tvPoster');
      if (poster && !poster.src.endsWith(sbImg)) poster.src = sbImg;
      syncLiveStandbyMusic(po.standby);
      state.activePlayoutItemId = null;
      const badge = $('#tvLiveBadge');
      badge.classList.add('offline');
      $('#tvLiveText').textContent = po.standby.audio_url ? 'STANDBY ♪' : 'STANDBY';
      renderEpg();
      return;
    }

    syncLiveStandbyMusic(null);
    const item = po.currentItem;
    const next = po.nextItem;
    if (!item) return;

    const changed = forceStart || state.activePlayoutItemId !== item.id;
    state.activePlayoutItemId = item.id;

    if (item.thumbnail_url) {
      $('#tvPoster').src = item.thumbnail_url;
    }

    const badge = $('#tvLiveBadge');
    if (po.status === 'PAUSED') {
      badge.classList.add('offline');
      $('#tvLiveText').textContent = 'PLAYOUT PAUSE';
    } else {
      badge.classList.remove('offline');
      $('#tvLiveText').textContent = 'LIVE TV DIGITAL';
    }

    // Preload next MP4 clip when <= 18 seconds remain for seamless transition
    if (next && Number(po.remainingSec) <= 18) {
      preloadNextClip(next);
    }

    if (changed) {
      const baseTicker = (state.live && state.live.ticker_text)
        || 'SEPUTAR MALUKU: PEMBANGUNAN INFRASTRUKTUR MARITIM DI KEPULAUAN MALUKU';
      $('#tvTickerText').textContent = `${baseTicker}   •   ${baseTicker}`;
      startSource(item.media_type, item.media_url, po.elapsedSec || 0);
    } else if (po.status === 'PAUSED') {
      const v = $('#tvVideo');
      if (!v.hidden && !v.paused) v.pause();
      $('#tvStage').classList.remove('sim-playing');
    } else if (po.status === 'PLAYING') {
      const v = $('#tvVideo');
      if (!v.hidden && item.media_type === 'mp4') {
        if (v.paused && state.isPlaying && v.readyState >= 2) {
          v.play().catch(() => {});
        }
        // Smooth Broadcast Drift Sync (Zero Audio Pops / Stutter!)
        if (v.duration && Number.isFinite(v.duration) && v.readyState >= 3 && !v.seeking) {
          const drift = po.elapsedSec - v.currentTime; // positive = behind live clock
          if (Math.abs(drift) > 14 && po.elapsedSec < v.duration - 2) {
            // Only hard-seek on very large drift (> 14s)
            v.playbackRate = 1.0;
            v.currentTime = po.elapsedSec;
            smoothAudioFadeIn(0.2);
          } else if (drift > 2.5) {
            // Gently catch up at 1.04x with pitch preserved (inaudible, zero stutter)
            v.playbackRate = 1.04;
          } else if (drift < -2.5) {
            v.playbackRate = 0.96;
          } else if (v.playbackRate !== 1.0) {
            v.playbackRate = 1.0;
          }
        }
      }
    }

    renderEpg(po.upcoming || null);
  }

  function startSource(type, rawUrl, startOffsetSec = 0) {
    const stage = $('#tvStage');
    const videoEl = $('#tvVideo');
    const iframeEl = $('#tvIframe');
    const url = (rawUrl || '').trim();
    const ytId = extractYouTubeId(url);
    state.activeMediaUrl = url;
    state.stallTicks = 0;

    if (state.hls) {
      state.hls.destroy();
      state.hls = null;
    }
    if (state.webrtcViewer) {
      state.webrtcViewer.destroy();
      state.webrtcViewer = null;
    }

    // WebRTC 30fps HD + Live Audio Broadcast (Facebook Live Quality!)
    if (url.startsWith('webrtc://') && window.TvWebRtcViewer) {
      const camId = url.replace('webrtc://', '').trim() || 'main';
      iframeEl.hidden = true;
      iframeEl.src = '';
      // Keep poster visible (never solid black!) until the first live WebRTC video frame arrives
      videoEl.hidden = true;
      videoEl.muted = state.userMuted;
      videoEl.volume = 1.0;
      stage.classList.remove('sim-playing');
      state.webrtcViewer = window.TvWebRtcViewer.create(camId, videoEl, {
        muted: state.userMuted,
        onStream: (stream) => {
          videoEl.hidden = !stream;
          state.isPlaying = true;
          $('#btnPlayPause').textContent = '❚❚ Jeda';
          $('#tvCenterBtn').hidden = true;
          if (videoEl.muted && !state.userMuted) {
            state.autoMutedByPolicy = true;
            updateMuteButton();
          }
        },
        onOffline: () => {
          videoEl.hidden = true;
          stage.classList.add('sim-playing');
        }
      });
      return;
    }

    if (type === 'camera' && url && !url.endsWith('.m3u8') && !url.endsWith('.mp4')) {
      videoEl.pause();
      videoEl.hidden = true;
      iframeEl.hidden = true;
      iframeEl.src = '';
      stage.classList.remove('sim-playing');
      const poster = $('#tvPoster');
      const connectMjpeg = () => {
        if (state.activeMediaUrl !== url) return;
        const sep = url.includes('?') ? '&' : '?';
        poster.src = `${url}${sep}t=${Date.now()}`;
      };
      poster.onerror = () => setTimeout(connectMjpeg, 1800);
      connectMjpeg();
      state.isPlaying = true;
      $('#btnPlayPause').textContent = '❚❚ Jeda';
      return;
    }

    if (type === 'youtube' || ytId) {
      const id = ytId || url;
      const startParam = startOffsetSec > 2 ? `&start=${Math.floor(startOffsetSec)}` : '';
      iframeEl.src = `https://www.youtube.com/embed/${encodeURIComponent(id)}?autoplay=1&rel=0&modestbranding=1${startParam}`;
      iframeEl.hidden = false;
      videoEl.pause();
      videoEl.hidden = true;
      stage.classList.remove('sim-playing');
      return;
    }

    if (url && (type === 'hls' || url.endsWith('.m3u8'))) {
      videoEl.hidden = false;
      iframeEl.hidden = true;
      iframeEl.src = '';
      stage.classList.remove('sim-playing');
      videoEl.preservesPitch = true;
      videoEl.volume = 1.0;
      videoEl.muted = state.userMuted;
      ensureBroadcastAudio(videoEl, url);

      if (window.Hls && window.Hls.isSupported()) {
        const hls = new window.Hls({
          enableWorker: true,
          lowLatencyMode: false,
          startLevel: -1, // Auto ABR adapts automatically to weak internet
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          backBufferLength: 20,
          fragLoadingTimeOut: 20000,
          fragLoadingMaxRetry: 12,
          fragLoadingRetryDelay: 1200,
          manifestLoadingMaxRetry: 10,
          levelLoadingMaxRetry: 10
        });
        hls.loadSource(url);
        hls.attachMedia(videoEl);
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => playVideoSafe(videoEl));
        hls.on(window.Hls.Events.ERROR, (_ev, data) => {
          if (!data || !data.fatal) return;
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
            setTimeout(() => hls.startLoad(), 1500);
          } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            setTimeout(() => startSource(type, url, 0), 3000);
          }
        });
        state.hls = hls;
      } else {
        videoEl.src = url;
        playVideoSafe(videoEl);
      }
      return;
    }

    if (url && type === 'mp4') {
      videoEl.hidden = false;
      iframeEl.hidden = true;
      iframeEl.src = '';
      stage.classList.remove('sim-playing');
      videoEl.preload = 'auto';
      videoEl.preservesPitch = true;
      videoEl.playbackRate = 1.0;
      videoEl.volume = 1.0;
      videoEl.muted = state.userMuted;
      ensureBroadcastAudio(videoEl, url);

      videoEl.src = url;
      videoEl.onloadedmetadata = () => {
        if (startOffsetSec > 1 && videoEl.duration && startOffsetSec < videoEl.duration - 1.5) {
          videoEl.currentTime = startOffsetSec;
        }
      };
      videoEl.onended = () => {
        // Trigger immediate Playout sync when clip ends locally
        pollPlayoutNow();
      };
      playVideoSafe(videoEl);
      return;
    }

    // Default Full-Screen Digital TV Studio Broadcast Mode
    videoEl.pause();
    videoEl.hidden = true;
    iframeEl.hidden = true;
    iframeEl.src = '';
    stage.classList.add('sim-playing');
    state.isPlaying = true;
    $('#btnPlayPause').textContent = '❚❚ Jeda';
  }

  function playVideoSafe(videoEl) {
    videoEl.muted = state.userMuted;
    videoEl.volume = 1.0;
    const p = videoEl.play();
    if (!p || !p.then) return;
    p.then(() => {
      state.autoMutedByPolicy = false;
      smoothAudioFadeIn(0.25);
      updateMuteButton();
      $('#tvCenterBtn').hidden = true;
    }).catch(() => {
      // Browser blocked unmuted autoplay before first user click -> fallback muted cleanly,
      // and unlockAudioOnGesture() will smoothly restore sound on the very first click/tap/key!
      videoEl.muted = true;
      state.autoMutedByPolicy = true;
      updateMuteButton();
      videoEl.play().catch(() => {
        $('#tvCenterBtn').hidden = false;
      });
    });
  }

  // ============================================================
  // ANTI-STALL WATCHDOG (Auto-recovers on weak/dropping Wi-Fi)
  // ============================================================
  function runStallWatchdog() {
    const videoEl = $('#tvVideo');
    if (state.webrtcViewer) return;
    if (videoEl.hidden || !state.isPlaying || videoEl.paused || videoEl.ended) {
      state.stallTicks = 0;
      return;
    }
    if (state.playout && state.playout.status === 'PAUSED') return;

    const pos = videoEl.currentTime;
    if (Math.abs(pos - state.lastVideoPos) < 0.08) {
      state.stallTicks += 1;
      // After 4s frozen (2 ticks), gently nudge playback
      if (state.stallTicks === 2) {
        videoEl.play().catch(() => {});
      }
      // After 8s frozen (4 ticks), reload cleanly at current position with backoff
      if (state.stallTicks >= 4 && Date.now() - state.lastRecoverAt >= state.recoverBackoffMs) {
        state.lastRecoverAt = Date.now();
        state.recoverBackoffMs = Math.min(12000, state.recoverBackoffMs * 1.6);
        state.stallTicks = 0;
        if (state.hls) {
          state.hls.startLoad();
          state.hls.recoverMediaError();
        } else if (state.activeMediaUrl) {
          const resumeAt = Math.max(pos, state.playout?.elapsedSec || pos);
          videoEl.src = state.activeMediaUrl;
          videoEl.onloadedmetadata = () => {
            if (videoEl.duration && resumeAt < videoEl.duration - 1) {
              videoEl.currentTime = resumeAt;
            }
          };
          playVideoSafe(videoEl);
        }
      }
    } else {
      state.lastVideoPos = pos;
      state.stallTicks = 0;
      state.recoverBackoffMs = 2000;
    }
  }

  function togglePlayPause() {
    unlockAudioOnGesture();
    const videoEl = $('#tvVideo');
    const stage = $('#tvStage');
    if (!videoEl.hidden) {
      if (videoEl.paused) {
        videoEl.play().catch(() => {});
        state.isPlaying = true;
      } else {
        videoEl.pause();
        state.isPlaying = false;
      }
    } else {
      state.isPlaying = !state.isPlaying;
      stage.classList.toggle('sim-playing', state.isPlaying);
    }
    $('#btnPlayPause').textContent = state.isPlaying ? '❚❚ Jeda' : '▶ Putar';
    $('#tvCenterBtn').hidden = state.isPlaying;
  }

  function toggleMute() {
    const videoEl = $('#tvVideo');
    if (state.autoMutedByPolicy) {
      state.autoMutedByPolicy = false;
      state.userMuted = false;
    } else {
      state.userMuted = !state.userMuted;
    }
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    videoEl.muted = state.userMuted;
    videoEl.volume = 1.0;
    if (!state.userMuted) smoothAudioFadeIn(0.2);
    updateMuteButton();
  }

  function toggleFullscreen() {
    unlockAudioOnGesture();
    const stage = $('#tvStage');
    if (!document.fullscreenElement) {
      stage.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.();
    }
  }

  function renderEpg(playoutItems = null) {
    const list = $('#tvEpgList');
    if (playoutItems && playoutItems.length) {
      list.innerHTML = playoutItems
        .map(
          (p) => `
        <div class="tv-epg-item ${p.runtime_status === 'playing' ? 'active' : ''}">
          <img src="${esc(p.thumbnail_url)}" alt="${esc(p.title)}" />
          <div>
            <div class="tv-epg-time">
              ${esc(p.scheduled_start || '--.--.--')}
              ${p.runtime_status === 'playing' ? '• ON AIR' : p.runtime_status === 'next' ? '• BERIKUTNYA' : ''}
            </div>
            <div class="tv-epg-title">${esc(p.title)}</div>
            <div class="tv-epg-sub">${esc(p.filename)}</div>
          </div>
        </div>`
        )
        .join('');
      return;
    }

    if (!state.schedules.length) {
      list.innerHTML = '<p style="font-size:13px;color:rgba(255,255,255,0.65)">Belum ada jadwal.</p>';
      return;
    }
    list.innerHTML = state.schedules
      .map(
        (s) => `
      <div class="tv-epg-item ${s.is_live_now ? 'active' : ''}" data-epg-id="${s.id}">
        <img src="${esc(s.thumbnail_url)}" alt="${esc(s.title)}" />
        <div>
          <div class="tv-epg-time">${esc(s.time_slot)} ${s.is_live_now ? '• ON AIR' : ''}</div>
          <div class="tv-epg-title">${esc(s.title)}</div>
          <div class="tv-epg-sub">${esc(s.subtitle || s.region)}</div>
        </div>
      </div>`
      )
      .join('');
  }

  // Video error auto-recovery listener
  $('#tvVideo').addEventListener('error', () => {
    if (!state.activeMediaUrl) return;
    setTimeout(() => {
      if (state.playout && state.playout.currentItem) {
        startSource(state.playout.currentItem.media_type, state.playout.currentItem.media_url, state.playout.elapsedSec || 0);
      }
    }, 2500);
  });

  // Auto re-sync instantly when internet comes back online
  window.addEventListener('online', () => {
    state.consecutiveNetErrors = 0;
    state.recoverBackoffMs = 2000;
    pollPlayoutNow();
  });

  // Controls
  $('#btnPlayPause').addEventListener('click', togglePlayPause);
  $('#tvCenterBtn').addEventListener('click', togglePlayPause);
  $('#btnMute').addEventListener('click', toggleMute);
  $('#btnFullscreen').addEventListener('click', toggleFullscreen);

  $('#btnFitMode').addEventListener('click', () => {
    state.fitContain = !state.fitContain;
    $('#tvStage').classList.toggle('fit-contain', state.fitContain);
    $('#btnFitMode').textContent = state.fitContain ? '🖥 Proporsional (Contain)' : '🖥 Penuh (Cover)';
  });

  $('#btnToggleTicker').addEventListener('click', () => {
    state.showTicker = !state.showTicker;
    $('#tvLowerThird').hidden = !state.showTicker;
    $('#btnToggleTicker').textContent = state.showTicker ? '📰 Ticker: ON' : '📰 Ticker: OFF';
  });

  $('#btnScheduleDrawer').addEventListener('click', () => {
    $('#tvEpgDrawer').hidden = !$('#tvEpgDrawer').hidden;
  });
  $('#tvEpgClose').addEventListener('click', () => {
    $('#tvEpgDrawer').hidden = true;
  });

  document.addEventListener('fullscreenchange', () => {
    $('#btnFullscreen').textContent = document.fullscreenElement ? '⛶ Keluar Fullscreen' : '⛶ Layar Penuh';
  });

  // Keyboard & Smart TV Remote shortcuts
  document.addEventListener('keydown', (e) => {
    resetIdleTimer();
    unlockAudioOnGesture();
    if (e.key === 'f' || e.key === 'F') toggleFullscreen();
    else if (e.key === 'm' || e.key === 'M') toggleMute();
    else if (e.key === ' ') { e.preventDefault(); togglePlayPause(); }
    else if (e.key === 't' || e.key === 'T') $('#btnToggleTicker').click();
    else if (e.key === 'Escape' && !document.fullscreenElement) {
      if (!$('#tvEpgDrawer').hidden) {
        $('#tvEpgDrawer').hidden = true;
      } else {
        window.location.href = '/';
      }
    }
  });

  ['mousedown', 'touchstart'].forEach((ev) => {
    document.addEventListener(ev, () => {
      resetIdleTimer();
      unlockAudioOnGesture();
    }, { passive: true });
  });
  document.addEventListener('mousemove', resetIdleTimer, { passive: true });

  function startLiveTvPresence() {
    let vid = '';
    try {
      vid = localStorage.getItem('tv_maluku_visitor_id') || '';
      if (!vid) {
        vid = `usr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        localStorage.setItem('tv_maluku_visitor_id', vid);
      }
    } catch {
      vid = `usr-${Math.random().toString(36).slice(2, 10)}`;
    }

    fetch('/api/analytics/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visitor_id: vid, event_type: 'live_watch', page: '/live', target_label: 'Layar TV Digital Full' })
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && typeof d.onlineNow === 'number') {
          $('#tvViewers').textContent = Number(d.onlineNow).toLocaleString('id-ID');
        }
      })
      .catch(() => {});

    setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      fetch('/api/analytics/ping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visitor_id: vid, page: '/live' })
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d && typeof d.onlineNow === 'number') {
            $('#tvViewers').textContent = Number(d.onlineNow).toLocaleString('id-ID');
          }
        })
        .catch(() => {});
    }, 8000);
  }

  updateWitClock();
  setInterval(updateWitClock, 1000);
  resetIdleTimer();
  initLiveTv();
  startLiveTvPresence();
})();
