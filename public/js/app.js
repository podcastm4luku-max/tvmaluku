(() => {
  const state = {
    liveStream: null,
    playout: null,
    activePlayoutItemId: null,
    schedules: [],
    news: [],
    vodPrograms: [],
    radio: null,
    regions: [],
    settings: {},
    activeCategory: 'Semua',
    activeRegion: null,
    searchQuery: '',
    isPlayingLive: false,
    isMuted: false,
    isPlayingRadio: false,
    hlsInstance: null,
    webrtcViewer: null,
    audioCtx: null,
    audioConnected: false,
    audioGain: null,
    playoutPollInFlight: false,
    preloadedUrl: '',
    preloaderEl: null,
    lastVideoPos: 0,
    stallTicks: 0
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getCategoryClass(cat) {
    const c = String(cat || '').toLowerCase();
    if (c.includes('budaya')) return 'cat-budaya';
    if (c.includes('ekonomi')) return 'cat-ekonomi';
    if (c.includes('wisata')) return 'cat-wisata';
    if (c.includes('pemerintah')) return 'cat-pemerintahan';
    if (c.includes('olahraga')) return 'cat-olahraga';
    return 'cat-default';
  }

  function extractYouTubeId(url) {
    if (!url) return null;
    const match = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    return match ? match[1] : null;
  }

  // Update WIT (Waktu Indonesia Timur, UTC+9) clock
  function updateWitClock() {
    const now = new Date();
    const utc = now.getTime() + now.getTimezoneOffset() * 60000;
    const wit = new Date(utc + 9 * 3600000);
    const hh = String(wit.getHours()).padStart(2, '0');
    const mm = String(wit.getMinutes()).padStart(2, '0');
    const ss = String(wit.getSeconds()).padStart(2, '0');
    const clockEl = $('#simClock');
    if (clockEl) clockEl.textContent = `WIT ${hh}:${mm}:${ss}`;
    const witBadge = $('#witBadge');
    if (witBadge) witBadge.textContent = `${hh}:${mm} WIT`;
  }

  // Load initial homepage data from SQLite API
  async function loadHomeData() {
    try {
      const res = await fetch('/api/home');
      if (!res.ok) throw new Error('Gagal memuat data dari server.');
      const data = await res.json();
      state.liveStream = data.liveStream;
      state.playout = data.playout || null;
      state.schedules = data.schedules || [];
      state.news = data.news || [];
      state.vodPrograms = data.vodPrograms || [];
      state.radio = data.radio;
      state.regions = data.regions || [];
      state.settings = data.settings || {};

      renderSettings();
      renderLiveHero();
      applyPlayoutToHero(state.playout);
      renderSchedules();
      renderVodGrid();
      renderRegions();
      renderNewsGrid();
      startPlayoutAutoSync();

      // If URL contains ?article= or ?vod=, open directly inside homepage dashboard!
      const urlParams = new URLSearchParams(window.location.search);
      const urlArticle = urlParams.get('article');
      const urlVod = urlParams.get('vod');
      if (urlArticle) {
        openNewsModal(urlArticle, false);
      } else if (urlVod) {
        openVodModal(urlVod, false);
      }
    } catch (err) {
      console.error(err);
      $('#newsGrid').innerHTML = `<div class="empty-news">Gagal memuat data TV Maluku Online. Pastikan server aktif.</div>`;
    }
  }

  function renderSettings() {
    const s = state.settings;
    if (s.site_name) {
      document.title = s.site_tagline ? `${s.site_name} — ${s.site_tagline}` : s.site_name;
    }
    if (s.site_tagline) $('#siteTagline').textContent = s.site_tagline;
    if (s.about_text) {
      $('#footerAbout').textContent = s.about_text;
      $('#aboutModalText').textContent = s.about_text;
    }
    if (s.studio_address) {
      $('#footerAddress').textContent = s.studio_address;
      $('#aboutModalAddress').textContent = s.studio_address;
    }
    if (s.contact_email || s.contact_phone) {
      const domainSuffix = s.site_domain ? ` • ${s.site_domain}` : '';
      $('#footerContact').textContent = `${s.contact_email || ''} • ${s.contact_phone || ''}${domainSuffix}`;
      $('#aboutModalEmail').textContent = s.contact_email || '-';
      $('#aboutModalPhone').textContent = s.contact_phone || '-';
    }
  }

  function renderLiveHero() {
    const live = state.liveStream;
    if (!live) return;

    $('#livePoster').src = live.poster_url || '/images/studio-live.jpg';
    const progEl = $('#liveProgramName');
    if (progEl) progEl.textContent = live.program_name || live.title || '';
    $('#tickerLabel').textContent = live.ticker_label || 'TV MALUKU ONLINE';
    const tickerStr = live.ticker_text || 'SEPUTAR MALUKU: PEMBANGUNAN INFRASTRUKTUR MARITIM DI KEPULAUAN MALUKU';
    // Duplicate text for smooth seamless CSS marquee
    $('#tickerText').textContent = `${tickerStr}   •   ${tickerStr}`;
    $('#liveViewerCount').textContent = Number(live.viewer_count || 0).toLocaleString('id-ID');

    const pill = $('#liveBadgePill');
    if (live.is_live) {
      pill.classList.remove('offline');
      $('#liveStatusLabel').textContent = 'LIVE';
    } else {
      pill.classList.add('offline');
      $('#liveStatusLabel').textContent = 'OFF AIR';
    }
  }

  function ensureHeroBroadcastAudio(videoEl, url) {
    try {
      const parsed = new URL(url, window.location.origin);
      if (parsed.origin !== window.location.origin) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!state.audioCtx) state.audioCtx = new AudioCtx();
      if (!state.audioConnected) {
        const src = state.audioCtx.createMediaElementSource(videoEl);
        const comp = state.audioCtx.createDynamicsCompressor();
        comp.threshold.setValueAtTime(-18, state.audioCtx.currentTime);
        comp.knee.setValueAtTime(18, state.audioCtx.currentTime);
        comp.ratio.setValueAtTime(6, state.audioCtx.currentTime);
        comp.attack.setValueAtTime(0.005, state.audioCtx.currentTime);
        comp.release.setValueAtTime(0.15, state.audioCtx.currentTime);
        state.audioGain = state.audioCtx.createGain();
        src.connect(comp);
        comp.connect(state.audioGain);
        state.audioGain.connect(state.audioCtx.destination);
        state.audioConnected = true;
      }
      if (state.audioCtx.state === 'suspended') state.audioCtx.resume().catch(() => {});
    } catch {}
  }

  function heroAudioFadeIn() {
    if (!state.audioCtx || !state.audioGain || !state.audioConnected) return;
    try {
      const now = state.audioCtx.currentTime;
      state.audioGain.gain.cancelScheduledValues(now);
      state.audioGain.gain.setValueAtTime(0.05, now);
      state.audioGain.gain.linearRampToValueAtTime(1.0, now + 0.25);
    } catch {}
  }

  function preloadNextHeroClip(nextItem) {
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

  function syncStandbyMusic(standby) {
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
    const vol = Math.max(0, Math.min(1, Number(standby.audio_volume ?? 80) / 100));
    audio.loop = standby.audio_loop !== false;
    audio.volume = vol;
    audio.muted = !!state.isMuted;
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
              state.standbyAudio.muted = false;
              state.standbyAudio.play().catch(() => {});
            }
          };
          window.addEventListener('pointerdown', unlock, { once: true });
          window.addEventListener('keydown', unlock, { once: true });
        }
      });
    }
  }

  function applyPlayoutToHero(po) {
    if (!po || !po.enabled) return;

    // Mode Standby Foto + Musik: tampilkan foto standby bersih & putar musik otomatis saat gambar siaran belum siap!
    if (po.standby && po.standby.enabled) {
      const sbImg = po.standby.image_url || '/images/studio-live.jpg';
      const poster = $('#livePoster');
      if (state.webrtcViewer) {
        state.webrtcViewer.destroy();
        state.webrtcViewer = null;
      }
      if (state.hls) {
        state.hls.destroy();
        state.hls = null;
      }
      const videoEl = $('#liveVideo');
      const iframeEl = $('#liveIframe');
      const playBtn = $('#heroPlayBtn');
      const simBar = $('#simControls');
      if (videoEl) { videoEl.pause(); videoEl.hidden = true; }
      if (iframeEl) { iframeEl.hidden = true; iframeEl.src = ''; }
      if (playBtn) playBtn.hidden = true;
      if (simBar) simBar.hidden = true;
      $('#heroStage')?.classList.remove('sim-playing');
      if (poster && !poster.src.endsWith(sbImg)) {
        poster.src = sbImg;
      }
      syncStandbyMusic(po.standby);
      state.activePlayoutItemId = null;
      state.isPlayingLive = false;
      const pill = $('#liveBadgePill');
      if (pill) pill.classList.add('offline');
      const lbl = $('#liveStatusLabel');
      if (lbl) lbl.textContent = po.standby.audio_url ? 'STANDBY ♪' : 'STANDBY';
      renderSchedules();
      return;
    }

    syncStandbyMusic(null);
    if (!po.currentItem || po.status === 'STOPPED') return;
    const item = po.currentItem;
    const next = po.nextItem;
    const changed = state.activePlayoutItemId !== item.id;
    state.activePlayoutItemId = item.id;

    const poster = $('#livePoster');
    if (poster && !poster.dataset.errBound) {
      poster.dataset.errBound = '1';
      poster.onerror = () => {
        if (!poster.src.endsWith('/images/studio-live.jpg')) {
          poster.src = '/images/studio-live.jpg';
        }
      };
    }

    if (item.media_type === 'camera' && item.media_url && item.media_url.startsWith('webrtc://')) {
      if (item.thumbnail_url && changed) $('#livePoster').src = item.thumbnail_url;
      // Auto-start live HD broadcast on Homepage immediately (on cut-in OR fresh page load!)
      const activeCamId = item.media_url.replace('webrtc://', '').trim() || 'main';
      if (changed || !state.webrtcViewer || state.webrtcViewer.camId !== activeCamId) {
        playCurrentSource('camera', item.media_url, 0);
      }
    } else if (item.media_type === 'camera' && item.media_url && !item.media_url.endsWith('.m3u8') && !item.media_url.endsWith('.mp4')) {
      if (changed) {
        const sep = item.media_url.includes('?') ? '&' : '?';
        $('#livePoster').src = `${item.media_url}${sep}t=${Date.now()}`;
      }
    } else if (item.thumbnail_url && changed) {
      $('#livePoster').src = item.thumbnail_url;
    }

    if (next && Number(po.remainingSec) <= 18) {
      preloadNextHeroClip(next);
    }

    const baseTicker = (state.liveStream && state.liveStream.ticker_text)
      || 'SEPUTAR MALUKU: PEMBANGUNAN INFRASTRUKTUR MARITIM DI KEPULAUAN MALUKU';
    if (changed) {
      $('#tickerText').textContent = `${baseTicker}   •   ${baseTicker}`;
    }

    // Keep "Sedang Tayang / Jadwal Hari Ini" sidebar synced with live Playout database
    renderSchedules();

    const pill = $('#liveBadgePill');
    if (po.status === 'PAUSED') {
      pill.classList.add('offline');
      $('#liveStatusLabel').textContent = 'PAUSE';
    } else {
      pill.classList.remove('offline');
      $('#liveStatusLabel').textContent = 'LIVE';
    }

    // Smooth sync when user is watching hero video
    if (state.isPlayingLive) {
      if (changed) {
        playCurrentSource(item.media_type, item.media_url, po.elapsedSec || 0);
      } else {
        const v = $('#liveVideoEl');
        if (!v.hidden && item.media_type === 'mp4' && v.duration && v.readyState >= 3 && !v.seeking) {
          const drift = (po.elapsedSec || 0) - v.currentTime;
          if (Math.abs(drift) > 14 && po.elapsedSec < v.duration - 2) {
            v.playbackRate = 1.0;
            v.currentTime = po.elapsedSec;
            heroAudioFadeIn();
          } else if (drift > 2.5) {
            v.playbackRate = 1.04;
          } else if (drift < -2.5) {
            v.playbackRate = 0.96;
          } else if (v.playbackRate !== 1.0) {
            v.playbackRate = 1.0;
          }
        }
      }
    }
  }

  function startPlayoutAutoSync() {
    const syncOnce = async () => {
      if (state.playoutPollInFlight) return;
      state.playoutPollInFlight = true;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      try {
        const res = await fetch('/api/playout/now', { signal: ctrl.signal, cache: 'no-store' });
        if (!res.ok) return;
        const po = await res.json();
        state.playout = po;
        applyPlayoutToHero(po);
      } catch {} finally {
        clearTimeout(timer);
        state.playoutPollInFlight = false;
      }
    };

    syncOnce();
    setInterval(syncOnce, 3000);
    window.addEventListener('online', syncOnce);

    // Anti-stall watchdog for Hero video on unstable internet
    setInterval(() => {
      const v = $('#liveVideoEl');
      if (state.webrtcViewer) return;
      if (v.hidden || !state.isPlayingLive || v.paused || v.ended) {
        state.stallTicks = 0;
        return;
      }
      if (Math.abs(v.currentTime - state.lastVideoPos) < 0.08) {
        state.stallTicks += 1;
        if (state.stallTicks === 2) v.play().catch(() => {});
        if (state.stallTicks >= 4) {
          state.stallTicks = 0;
          if (state.hlsInstance) {
            state.hlsInstance.startLoad();
            state.hlsInstance.recoverMediaError();
          } else if (v.src) {
            const resumeAt = v.currentTime;
            v.load();
            v.onloadedmetadata = () => {
              if (v.duration && resumeAt < v.duration - 1) v.currentTime = resumeAt;
            };
            v.play().catch(() => {});
          }
        }
      } else {
        state.lastVideoPos = v.currentTime;
        state.stallTicks = 0;
      }
    }, 2000);
  }

  function playCurrentSource(type, rawUrl, startOffsetSec = 0) {
    const stage = $('#videoStage');
    const videoEl = $('#liveVideoEl');
    const iframeEl = $('#liveIframeEl');
    const playBtn = $('#heroPlayBtn');
    const simBar = $('#simControlsBar');
    const watermark = $('#studioWatermark');
    if (watermark) watermark.hidden = !!(rawUrl && rawUrl.trim());

    if (state.hlsInstance) {
      state.hlsInstance.destroy();
      state.hlsInstance = null;
    }
    if (state.webrtcViewer) {
      state.webrtcViewer.destroy();
      state.webrtcViewer = null;
    }

    const url = (rawUrl || '').trim();
    const ytId = extractYouTubeId(url);

    // WebRTC 30fps HD + Live Audio (Facebook Live quality!)
    if (url.startsWith('webrtc://') && window.TvWebRtcViewer) {
      const camId = url.replace('webrtc://', '').trim() || 'main';
      videoEl.hidden = true;
      iframeEl.hidden = true;
      iframeEl.src = '';
      stage.classList.remove('sim-playing');
      state.isPlayingLive = true;
      state.webrtcViewer = window.TvWebRtcViewer.create(camId, videoEl, {
        muted: state.isMuted,
        onStream: (stream) => {
          videoEl.hidden = !stream;
          playBtn.hidden = true;
          simBar.hidden = true;
        },
        onOffline: () => {
          videoEl.hidden = true;
          playBtn.hidden = false;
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
      playBtn.hidden = true;
      simBar.hidden = false;
      const poster = $('#livePoster');
      const connectMjpeg = () => {
        const sep = url.includes('?') ? '&' : '?';
        poster.src = `${url}${sep}t=${Date.now()}`;
      };
      poster.onerror = () => setTimeout(connectMjpeg, 1800);
      connectMjpeg();
      state.isPlayingLive = true;
      return;
    }

    if (type === 'youtube' || ytId) {
      const embedId = ytId || url;
      const startParam = startOffsetSec > 2 ? `&start=${Math.floor(startOffsetSec)}` : '';
      iframeEl.src = `https://www.youtube.com/embed/${encodeURIComponent(embedId)}?autoplay=1&rel=0${startParam}`;
      iframeEl.hidden = false;
      videoEl.hidden = true;
      playBtn.hidden = true;
      simBar.hidden = true;
      stage.classList.remove('sim-playing');
      state.isPlayingLive = true;
      return;
    }

    if (url && (type === 'hls' || url.endsWith('.m3u8'))) {
      videoEl.hidden = false;
      iframeEl.hidden = true;
      iframeEl.src = '';
      playBtn.hidden = true;
      simBar.hidden = true;
      stage.classList.remove('sim-playing');
      videoEl.preservesPitch = true;
      videoEl.volume = 1.0;
      videoEl.muted = state.isMuted;
      ensureHeroBroadcastAudio(videoEl, url);
      if (window.Hls && window.Hls.isSupported()) {
        const hls = new window.Hls({
          enableWorker: true,
          lowLatencyMode: false,
          startLevel: -1,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          fragLoadingMaxRetry: 12,
          manifestLoadingMaxRetry: 10
        });
        hls.loadSource(url);
        hls.attachMedia(videoEl);
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => videoEl.play().then(heroAudioFadeIn).catch(() => {}));
        hls.on(window.Hls.Events.ERROR, (_ev, data) => {
          if (!data || !data.fatal) return;
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) setTimeout(() => hls.startLoad(), 1500);
          else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        });
        state.hlsInstance = hls;
      } else {
        videoEl.src = url;
        videoEl.play().then(heroAudioFadeIn).catch(() => {});
      }
      state.isPlayingLive = true;
      return;
    }

    if (url && type === 'mp4') {
      videoEl.preload = 'auto';
      videoEl.preservesPitch = true;
      videoEl.playbackRate = 1.0;
      videoEl.volume = 1.0;
      videoEl.muted = state.isMuted;
      ensureHeroBroadcastAudio(videoEl, url);
      videoEl.src = url;
      videoEl.hidden = false;
      iframeEl.hidden = true;
      iframeEl.src = '';
      playBtn.hidden = true;
      simBar.hidden = true;
      stage.classList.remove('sim-playing');
      videoEl.onloadedmetadata = () => {
        if (startOffsetSec > 1 && videoEl.duration && startOffsetSec < videoEl.duration - 1.5) {
          videoEl.currentTime = startOffsetSec;
        }
      };
      videoEl.play().then(heroAudioFadeIn).catch(() => {
        videoEl.muted = true;
        videoEl.play().catch(() => {});
      });
      state.isPlayingLive = true;
      return;
    }

    // Studio broadcast mode
    videoEl.pause();
    videoEl.hidden = true;
    iframeEl.hidden = true;
    iframeEl.src = '';
    state.isPlayingLive = true;
    stage.classList.add('sim-playing');
    playBtn.hidden = true;
    simBar.hidden = false;
    $('#simPauseBtn').textContent = '❚❚';
  }

  function startLivePlayback() {
    const po = state.playout;
    if (po && po.enabled && po.currentItem && po.status !== 'STOPPED') {
      playCurrentSource(po.currentItem.media_type, po.currentItem.media_url, po.elapsedSec || 0);
      return;
    }
    const live = state.liveStream;
    if (!live) return;
    playCurrentSource(live.stream_type, live.stream_url, 0);
  }

  function toggleSimPause() {
    const stage = $('#videoStage');
    if (stage.classList.contains('sim-playing')) {
      stage.classList.remove('sim-playing');
      $('#simPauseBtn').textContent = '▶';
    } else {
      stage.classList.add('sim-playing');
      $('#simPauseBtn').textContent = '❚❚';
    }
  }

  function formatPlayoutTimeHHMM(dotTime) {
    if (!dotTime) return '--:--';
    const parts = String(dotTime).split('.');
    return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : dotTime;
  }

  function formatDurationMMSS(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function buildPlayoutScheduleWindow(po) {
    const all = (po && Array.isArray(po.upcoming)) ? po.upcoming : [];
    if (!all.length) return [];

    let activeIdx = all.findIndex((x) => x.runtime_status === 'playing' || (po.currentItem && x.id === po.currentItem.id));
    if (activeIdx === -1) activeIdx = 0;

    const maxItems = Math.min(5, all.length);
    const windowItems = [];
    for (let offset = 0; offset < maxItems; offset++) {
      const idx = activeIdx + offset;
      if (idx < all.length) {
        windowItems.push(all[idx]);
      } else if (po.loop_playlist) {
        windowItems.push(all[idx % all.length]);
      }
    }
    return windowItems;
  }

  let lastScheduleSig = '';

  function renderSchedules() {
    const list = $('#scheduleList');
    const po = state.playout;

    // If Playout automation is active and has items, monitor Playout database live!
    if (po && po.enabled && Array.isArray(po.upcoming) && po.upcoming.length) {
      const visible = buildPlayoutScheduleWindow(po);
      const sig = visible
        .map((p, idx) => `${p.id}|${idx}|${po.status}|${p.scheduled_start}|${p.title}|${p.thumbnail_url}`)
        .join(';;');
      if (sig === lastScheduleSig && list.children.length > 0) {
        return; // Prevent destroying & re-fetching thumbnails every poll on slow networks!
      }
      lastScheduleSig = sig;
      list.innerHTML = visible
        .map((p, idx) => {
          const isOnAir = idx === 0 && po.status !== 'STOPPED';
          const isNext = idx === 1 && po.status !== 'STOPPED';
          const statusChip = isOnAir
            ? `<span class="sched-live-chip">${po.status === 'PAUSED' ? 'PAUSE' : 'ON AIR'}</span>`
            : isNext
            ? '<span class="sched-live-chip" style="background:#0b1836;">BERIKUTNYA</span>'
            : '';
          const timeLabel = formatPlayoutTimeHHMM(p.scheduled_start);
          const subText = `${p.category || 'Program TV'} • ${formatDurationMMSS(p.duration_sec)}`;
          return `
        <div class="schedule-item ${isOnAir ? 'active' : ''}" data-po-sched-id="${p.id}">
          <img class="schedule-thumb" src="${esc(p.thumbnail_url || '/images/studio-live.jpg')}" alt="${esc(p.title)}" onerror="this.onerror=null;this.src='/images/studio-live.jpg';" />
          <div class="schedule-info">
            <div class="schedule-time">
              <span>${esc(timeLabel)}</span>
              ${statusChip}
            </div>
            <div class="schedule-title">${esc(p.title)}</div>
            <div class="schedule-sub">${esc(subText)}</div>
          </div>
        </div>`;
        })
        .join('');

      list.querySelectorAll('.schedule-item').forEach((el) => {
        el.addEventListener('click', () => {
          $('#live-section').scrollIntoView({ behavior: 'smooth', block: 'center' });
          if (!state.isPlayingLive) startLivePlayback();
        });
      });
      return;
    }

    // Fallback to manual schedules table when Playout auto-sync is OFF
    if (!state.schedules.length) {
      list.innerHTML = '<p style="font-size:13px;color:#64748b">Belum ada jadwal tayang.</p>';
      return;
    }

    list.innerHTML = state.schedules
      .slice(0, 5)
      .map(
        (s) => `
      <div class="schedule-item ${s.is_live_now ? 'active' : ''}" data-sched-id="${s.id}">
        <img class="schedule-thumb" src="${esc(s.thumbnail_url)}" alt="${esc(s.title)}" loading="lazy" />
        <div class="schedule-info">
          <div class="schedule-time">
            <span>${esc(s.time_slot)}</span>
            ${s.is_live_now ? '<span class="sched-live-chip">ON AIR</span>' : ''}
          </div>
          <div class="schedule-title">${esc(s.title)}</div>
          <div class="schedule-sub">${esc(s.subtitle || s.region)}</div>
        </div>
      </div>`
      )
      .join('');

    list.querySelectorAll('.schedule-item').forEach((el) => {
      el.addEventListener('click', () => {
        const id = Number(el.dataset.schedId);
        const item = state.schedules.find((x) => x.id === id);
        if (!item) return;
        list.querySelectorAll('.schedule-item').forEach((n) => n.classList.remove('active'));
        el.classList.add('active');
        $('#livePoster').src = item.thumbnail_url || '/images/studio-live.jpg';
        const progEl = $('#liveProgramName');
        if (progEl) progEl.textContent = `${item.time_slot} • ${item.title}`;
        $('#live-section').scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    });
  }

  let showAllVodItems = false;
  let activeVodId = null;

  function renderVodGrid() {
    const grid = $('#vodGrid');
    const moreBtn = $('#vodToggleAllBtn');
    if (!state.vodPrograms.length) {
      grid.innerHTML = '<p style="grid-column:1/-1;font-size:13px;color:#64748b">Belum ada program VOD.</p>';
      if (moreBtn) moreBtn.hidden = true;
      return;
    }

    const visibleList = showAllVodItems ? state.vodPrograms : state.vodPrograms.slice(0, 6);
    grid.innerHTML = visibleList
      .map(
        (v) => `
      <button type="button" class="vod-item ${String(v.id) === String(activeVodId) ? 'active' : ''}" data-vod-id="${esc(v.id)}" title="${esc(v.title)} (${esc(v.duration)})">
        <img src="${esc(v.thumbnail_url)}" alt="${esc(v.title)}" loading="lazy" />
        <div class="vod-overlay">
          <span class="vod-play-icon">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="#FFFFFF"><polygon points="7,4 20,12 7,20"></polygon></svg>
          </span>
          <span class="vod-label">${esc(v.title)}</span>
        </div>
      </button>`
      )
      .join('');

    if (moreBtn) {
      if (state.vodPrograms.length > 6) {
        moreBtn.hidden = false;
        moreBtn.textContent = showAllVodItems
          ? 'Tampilkan Lebih Sedikit'
          : `Lihat Semua Video (${state.vodPrograms.length})`;
      } else {
        moreBtn.hidden = true;
      }
    }

    grid.querySelectorAll('.vod-item').forEach((btn) => {
      btn.addEventListener('click', () => openVodModal(btn.dataset.vodId));
    });
  }

  function renderRegions() {
    const container = $('#regionPills');
    const dropdown = $('#regionDropdownMenu');
    if (!state.regions.length) return;

    const firstRegion = state.regions[0];
    container.innerHTML = state.regions
      .map((r, idx) => {
        const isActive = state.activeRegion ? state.activeRegion === r.name : idx === 0;
        return `<button type="button" class="region-pill ${isActive ? 'active' : ''}" data-region="${esc(r.name)}">${esc(r.name)}</button>`;
      })
      .join('');

    dropdown.innerHTML =
      `<button type="button" class="dropdown-item" data-region="Semua">Semua Wilayah Maluku</button>` +
      state.regions
        .map((r) => `<button type="button" class="dropdown-item" data-region="${esc(r.name)}">${esc(r.name)}</button>`)
        .join('');

    if (firstRegion && !state.activeRegion) {
      $('#regionDesc').textContent = firstRegion.description || '';
    }

    container.querySelectorAll('.region-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        const name = pill.dataset.region;
        if (state.activeRegion === name) {
          state.activeRegion = null;
        } else {
          state.activeRegion = name;
        }
        container.querySelectorAll('.region-pill').forEach((p) => p.classList.toggle('active', p.dataset.region === name));
        const rObj = state.regions.find((x) => x.name === name);
        if (rObj) $('#regionDesc').textContent = rObj.description;
        fetchFilteredNews();
      });
    });

    dropdown.querySelectorAll('.dropdown-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.region;
        state.activeRegion = val === 'Semua' ? null : val;
        $('.nav-dropdown').classList.remove('open');
        container.querySelectorAll('.region-pill').forEach((p) => p.classList.toggle('active', p.dataset.region === val));
        fetchFilteredNews();
        $('#berita-section').scrollIntoView({ behavior: 'smooth' });
      });
    });
  }

  function buildRadioCardHtml() {
    const radio = state.radio || {
      title: 'LIVE RADIO & PODCAST',
      subtitle: 'Suara Ambon FM 98.4 • Siaran Langsung',
      listeners: 368
    };
    return `
      <div class="radio-card ${state.isPlayingRadio ? 'playing' : ''}" id="radioCard">
        <div>
          <div class="radio-top">
            <div class="radio-title">${esc(radio.title)}</div>
            <div class="radio-mic-badge" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#FFFFFF" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                <rect x="9" y="2" width="6" height="12" rx="3"></rect>
                <path d="M5 10v2a7 7 0 0 0 14 0v-2"></path>
                <line x1="12" y1="19" x2="12" y2="22"></line>
              </svg>
            </div>
          </div>
          <div class="radio-subtitle">${esc(radio.subtitle)}</div>
        </div>
        <div>
          <div class="radio-wave" aria-hidden="true">
            <span></span><span></span><span></span><span></span><span></span><span></span><span></span>
          </div>
          <button type="button" class="radio-play-btn" id="radioToggleBtn">
            ${state.isPlayingRadio ? '❚❚ Hentikan Radio' : '▶ Dengarkan Live'}
          </button>
        </div>
      </div>`;
  }

  function renderNewsGrid() {
    const grid = $('#newsGrid');
    const banner = $('#activeFilterBanner');

    const activeLabels = [];
    if (state.activeCategory !== 'Semua') activeLabels.push(`Kategori: ${state.activeCategory}`);
    if (state.activeRegion) activeLabels.push(`Daerah: ${state.activeRegion}`);
    if (state.searchQuery) activeLabels.push(`Pencarian: "${state.searchQuery}"`);

    if (activeLabels.length) {
      banner.hidden = false;
      $('#activeFilterText').textContent = activeLabels.join(' • ');
    } else {
      banner.hidden = true;
    }

    if (!state.news.length) {
      grid.innerHTML = `<div class="empty-news">Belum ada berita untuk filter yang dipilih.</div>`;
      return;
    }

    // Show up to 7 news items + 1 Live Radio & Podcast card in slot #8 (2 rows of 4 cards, identical to mockup!)
    const cards = state.news.slice(0, 7).map(
      (n) => `
      <article class="news-card" data-news-id="${n.id}">
        <div class="news-thumb-wrap" style="position:relative;">
          <img class="news-thumb" src="${esc(n.image_url)}" alt="${esc(n.title)}" loading="lazy" onerror="this.onerror=null;this.src='/images/news-banda.jpg';" />
          ${n.media_mode === 'video' && n.video_url ? '<span style="position:absolute;top:8px;left:8px;background:rgba(220,38,38,0.92);color:#fff;font-size:10px;font-weight:800;padding:3px 7px;border-radius:999px;letter-spacing:0.4px;">▶ VIDEO</span>' : ''}
        </div>
        <div class="news-card-body">
          <span class="news-cat ${getCategoryClass(n.category)}">${esc(n.category)}</span>
          <h3 class="news-title">${esc(n.title)}</h3>
          <div class="news-meta">
            <span>${esc(n.relative_time || 'Baru saja')}</span>
            <span>${esc(n.region)}</span>
          </div>
        </div>
      </article>`
    );

    // Insert Live Radio & Podcast card in the 8th slot (or end if fewer than 7 items)
    cards.push(buildRadioCardHtml());
    grid.innerHTML = cards.join('');

    grid.querySelectorAll('.news-card').forEach((card) => {
      card.addEventListener('click', () => openNewsModal(Number(card.dataset.newsId)));
    });

    const radioBtn = $('#radioToggleBtn');
    if (radioBtn) {
      radioBtn.addEventListener('click', toggleRadioPlayback);
    }
  }

  async function fetchFilteredNews() {
    if (!$('#articleReaderSection').hidden) {
      closeArticleReader(true);
    }
    const params = new URLSearchParams();
    if (state.activeCategory && state.activeCategory !== 'Semua') params.set('category', state.activeCategory);
    if (state.activeRegion) params.set('region', state.activeRegion);
    if (state.searchQuery) params.set('q', state.searchQuery);
    try {
      const res = await fetch(`/api/news?${params.toString()}`);
      if (!res.ok) return;
      state.news = await res.json();
      renderNewsGrid();
    } catch (err) {
      console.error(err);
    }
  }

  const ID_MONTHS = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
  ];

  function formatIndonesianDateAndWit(dateStr) {
    if (!dateStr) return { dateLabel: 'Hari ini', timeLabel: '--.-- WIT' };
    const d = new Date(String(dateStr).replace(' ', 'T'));
    if (Number.isNaN(d.getTime())) return { dateLabel: dateStr, timeLabel: '' };
    const dateLabel = `${d.getDate()} ${ID_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return { dateLabel, timeLabel: `${hh}.${mm} WIT` };
  }

  function linkifyMarkdownCitations(html) {
    // Convert pasted markdown links like [[label]](https://...) or [label](https://...) into clean links
    return html.replace(/\[\\?\[?([^\]]+?)\\?\]?\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
      const cleanLabel = label.replace(/^\[|\]$/g, '').trim();
      return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(cleanLabel)}</a>`;
    });
  }

  function formatEditorialArticleHtml(raw) {
    const str = String(raw || '').trim();
    if (!str) return '<p>Isi berita belum tersedia.</p>';

    // If HTML from contenteditable editor (often wraps lines in <div> or <br>), normalize cleanly to <p> tags so Drop-Cap & airy spacing ALWAYS apply!
    if (/<(p|div|h2|h3|ul|ol|blockquote|br)\b/i.test(str)) {
      let clean = str
        .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
        .replace(/on\w+\s*=\s*("[^"]*"|'[^']*')/gi, '');

      // Convert top-level <div>...</div> lines (Chrome contenteditable default) into clean <p>...</p>
      clean = clean
        .replace(/<div[^>]*>\s*(?:<br\s*\/?>)?\s*<\/div>/gi, '')
        .replace(/<div[^>]*>/gi, '<p>')
        .replace(/<\/div>/gi, '</p>');

      // Wrap leading bare text node before first <p> so first-of-type Drop-Cap applies cleanly
      if (!/^\s*<(p|h2|h3|blockquote|ul|ol)\b/i.test(clean)) {
        const firstBlockIdx = clean.search(/<(p|h2|h3|blockquote|ul|ol)\b/i);
        if (firstBlockIdx > 0) {
          const lead = clean.slice(0, firstBlockIdx).replace(/(<br\s*\/?>)+$/gi, '').trim();
          const rest = clean.slice(firstBlockIdx);
          clean = (lead ? `<p>${lead}</p>` : '') + rest;
        } else {
          clean = clean
            .split(/(?:<br\s*\/?>\s*){1,}/i)
            .map((seg) => seg.trim())
            .filter(Boolean)
            .map((seg) => `<p>${seg}</p>`)
            .join('');
        }
      }
      return linkifyMarkdownCitations(clean);
    }

    // Plain-text / broadcast script -> clean, well-spaced editorial paragraphs
    const normalized = str.replace(/\r\n/g, '\n');
    const rawBlocks = normalized.includes('\n\n')
      ? normalized.split(/\n{2,}/)
      : normalized.includes('//')
      ? normalized.split(/\/\/+/).map((b) => b.replace(/\n+/g, ' ').trim()).filter(Boolean)
      : normalized.split('\n').map((s) => s.trim()).filter(Boolean);

    return rawBlocks
      .map((para) => `<p>${linkifyMarkdownCitations(esc(para.replace(/\s+/g, ' ').trim()))}</p>`)
      .join('');
  }

  function closeArticleReader(pushUrl = true) {
    const reader = $('#articleReaderSection');
    const vodReader = $('#vodReaderSection');
    const hero = $('#live-section');
    const newsSec = $('#berita-section');
    if (reader) reader.hidden = true;
    const arVid = $('#arVideoWrap');
    if (arVid) { arVid.innerHTML = ''; arVid.hidden = true; }
    if (vodReader) {
      vodReader.hidden = true;
      const stage = $('#vodInlineStage');
      if (stage) stage.innerHTML = '';
    }
    if (hero) hero.hidden = false;
    if (newsSec) newsSec.hidden = false;
    if (pushUrl && (window.location.search.includes('article=') || window.location.search.includes('vod='))) {
      window.history.pushState({}, '', '/');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function openNewsModal(idOrSlug, updateUrl = true) {
    try {
      const res = await fetch(`/api/news/${encodeURIComponent(idOrSlug)}`);
      if (!res.ok) return;
      const article = await res.json();

      // Update shareable URL inside homepage dashboard (?article=<slug>)
      const shareSlug = article.slug || article.id;
      const shareUrl = `${window.location.origin}/?article=${encodeURIComponent(shareSlug)}`;
      if (updateUrl) {
        window.history.pushState({ article: shareSlug }, '', `/?article=${encodeURIComponent(shareSlug)}`);
      }

      const { dateLabel, timeLabel } = formatIndonesianDateAndWit(article.published_at);
      const accessTag = article.access_level && article.access_level !== 'Free'
        ? ` • <strong>${esc(article.access_level)}</strong>`
        : '';

      $('#arCategory').textContent = article.category || article.region || 'Maluku';
      $('#arTimeWit').textContent = timeLabel;
      $('#arTitle').textContent = article.title;
      $('#arByline').innerHTML = `
        <span>Penulis: <strong>${esc(article.author || 'Redaksi TV Maluku Online')}</strong></span>
        <span>&bull;</span>
        <span>${esc(dateLabel)}</span>
        <span>&bull;</span>
        <span>${Number(article.views || 1).toLocaleString('id-ID')} pembaca</span>
        ${accessTag}
      `;

      // Share links
      const encUrl = encodeURIComponent(shareUrl);
      const encTitle = encodeURIComponent(`${article.title} — TV Maluku Online`);
      $('#arShareWa').href = `https://wa.me/?text=${encTitle}%20${encUrl}`;
      $('#arShareFb').href = `https://www.facebook.com/sharer/sharer.php?u=${encUrl}`;
      $('#arShareX').href = `https://twitter.com/intent/tweet?text=${encTitle}&url=${encUrl}`;
      const copyBtn = $('#arShareCopy');
      copyBtn.textContent = 'Salin Link';
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(shareUrl);
          copyBtn.textContent = '✓ Tersalin!';
          setTimeout(() => { copyBtn.textContent = 'Salin Link'; }, 2000);
        } catch {}
      };

      const heroImgEl = $('#arHeroImg');
      const vidWrapEl = $('#arVideoWrap');
      const vidUrl = String(article.video_url || '').trim();
      const showVideo = vidUrl && (article.media_mode === 'video' || !article.image_url);

      if (showVideo && vidWrapEl) {
        if (heroImgEl) heroImgEl.hidden = true;
        const ytId = extractYoutubeId(vidUrl);
        if (ytId) {
          vidWrapEl.innerHTML = `<iframe src="https://www.youtube.com/embed/${encodeURIComponent(ytId)}?rel=0" style="width:100%;height:100%;border:0;" allowfullscreen></iframe>`;
        } else {
          vidWrapEl.innerHTML = `<video src="${esc(vidUrl)}" poster="${esc(article.image_url || '/images/news-banda.jpg')}" controls playsinline preload="metadata" style="width:100%;height:100%;object-fit:contain;background:#000;"></video>`;
        }
        vidWrapEl.hidden = false;
      } else {
        if (vidWrapEl) { vidWrapEl.innerHTML = ''; vidWrapEl.hidden = true; }
        if (heroImgEl) {
          heroImgEl.hidden = false;
          heroImgEl.src = article.image_url || '/images/news-banda.jpg';
          heroImgEl.alt = article.title;
        }
      }

      const capEl = $('#arCaption');
      if (article.image_caption && article.image_caption.trim()) {
        capEl.textContent = article.image_caption;
        capEl.hidden = false;
      } else {
        capEl.hidden = true;
      }

      $('#arContent').innerHTML = formatEditorialArticleHtml(article.content || article.excerpt);
      $('#arFooterSign').textContent = `(${article.author || 'Redaksi TV Maluku Online'})`;

      // Render 3 related articles at bottom
      const related = (state.news || []).filter((n) => n.id !== article.id).slice(0, 3);
      const relGrid = $('#arRelatedGrid');
      if (related.length) {
        $('#arRelatedWrap').hidden = false;
        relGrid.innerHTML = related
          .map(
            (r) => `
          <article class="news-card" data-rel-id="${r.id}">
            <div class="news-thumb-wrap">
              <img class="news-thumb" src="${esc(r.image_url)}" alt="${esc(r.title)}" loading="lazy" />
            </div>
            <div class="news-card-body">
              <span class="news-cat ${getCategoryClass(r.category)}">${esc(r.category)}</span>
              <h4 class="news-title">${esc(r.title)}</h4>
            </div>
          </article>`
          )
          .join('');
        relGrid.querySelectorAll('[data-rel-id]').forEach((el) => {
          el.addEventListener('click', () => openNewsModal(Number(el.dataset.relId)));
        });
      } else {
        $('#arRelatedWrap').hidden = true;
      }

      // Show inline inside the homepage primary column (keeping navbar & right sidebar intact!)
      $('#live-section').hidden = true;
      $('#berita-section').hidden = true;
      if ($('#vodReaderSection')) {
        $('#vodReaderSection').hidden = true;
        $('#vodInlineStage').innerHTML = '';
      }
      $('#articleReaderSection').hidden = false;
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      console.error(err);
    }
  }

  function closeVodSidebarPlayer() {
    activeVodId = null;
    const box = $('#vodSidebarPlayer');
    const screen = $('#vodSidebarScreen');
    if (screen) screen.innerHTML = '';
    if (box) box.hidden = true;
    renderVodGrid();
  }

  // Play VOD strictly inside the VIDEO ON DEMAND sidebar card (never replacing the main Live Streaming Hero!)
  function openVodModal(id) {
    const vod = state.vodPrograms.find((v) => String(v.id) === String(id)) || state.vodPrograms[0];
    if (!vod) return;
    activeVodId = vod.id;

    const box = $('#vodSidebarPlayer');
    const screen = $('#vodSidebarScreen');
    const url = (vod.video_url || '').trim();
    const ytId = extractYouTubeId(url);

    if (ytId) {
      screen.innerHTML = `<iframe src="https://www.youtube.com/embed/${encodeURIComponent(ytId)}?autoplay=1&rel=0" allow="autoplay; encrypted-media; fullscreen" allowfullscreen></iframe>`;
    } else if (url && url.endsWith('.m3u8')) {
      screen.innerHTML = `<video id="vodSidebarHlsEl" controls autoplay playsinline poster="${esc(vod.thumbnail_url)}"></video>`;
      const vEl = $('#vodSidebarHlsEl');
      if (window.Hls && window.Hls.isSupported()) {
        const h = new window.Hls();
        h.loadSource(url);
        h.attachMedia(vEl);
        h.on(window.Hls.Events.MANIFEST_PARSED, () => vEl.play().catch(() => {}));
      } else {
        vEl.src = url;
        vEl.play().catch(() => {});
      }
    } else if (url) {
      screen.innerHTML = `<video src="${esc(url)}" poster="${esc(vod.thumbnail_url)}" controls autoplay playsinline></video>`;
    } else {
      screen.innerHTML = `
        <img src="${esc(vod.thumbnail_url)}" alt="${esc(vod.title)}" style="object-fit:cover;" />
        <div class="vod-sim-badge" style="font-size:11.5px;padding:7px 10px;">
          <span>▶ Belum ada file/URL video untuk "${esc(vod.title)}"</span>
        </div>`;
    }

    $('#vodSidebarCat').textContent = vod.category || 'Program TV';
    $('#vodSidebarDur').textContent = `${vod.duration || '00:00'} • ${Number((vod.views || 0) + 1).toLocaleString('id-ID')}x`;
    $('#vodSidebarTitle').textContent = vod.title;
    $('#vodSidebarDesc').textContent = vod.description || 'Program unggulan TV Maluku Online.';

    box.hidden = false;
    renderVodGrid();
    $('#vod-section')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    fetch(`/api/vod/${encodeURIComponent(vod.id)}/view`, { method: 'POST' })
      .then((r) => r.json())
      .then((d) => {
        if (d.views) vod.views = d.views;
      })
      .catch(() => {});
  }

  function toggleRadioPlayback() {
    const audioEl = $('#radioAudioEl');
    const radioUrl = state.radio && state.radio.audio_url ? state.radio.audio_url.trim() : '';

    state.isPlayingRadio = !state.isPlayingRadio;
    const card = $('#radioCard');
    const btn = $('#radioToggleBtn');

    if (state.isPlayingRadio) {
      if (card) card.classList.add('playing');
      if (btn) btn.textContent = '❚❚ Hentikan Radio';
      if (radioUrl) {
        audioEl.src = radioUrl;
        audioEl.play().catch(() => {});
      }
    } else {
      if (card) card.classList.remove('playing');
      if (btn) btn.textContent = '▶ Dengarkan Live';
      audioEl.pause();
      audioEl.removeAttribute('src');
    }
  }

  function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    modal.hidden = true;
    if (modalId === 'vodModal') {
      $('#vodPlayerBox').innerHTML = '';
    }
  }

  // Event Bindings
  function bindEvents() {
    $('#heroPlayBtn').addEventListener('click', startLivePlayback);
    $('#watchLiveBtn').addEventListener('click', () => {
      window.location.href = '/live';
    });
    $('#simPauseBtn').addEventListener('click', toggleSimPause);
    $('#simMuteBtn').addEventListener('click', () => {
      state.isMuted = !state.isMuted;
      const v = $('#liveVideoEl');
      if (v) v.muted = state.isMuted;
      if (state.audioCtx && state.audioCtx.state === 'suspended') {
        state.audioCtx.resume().catch(() => {});
      }
      $('#simMuteBtn').textContent = state.isMuted ? '🔇' : '🔊';
    });
    $('#simFullscreenBtn').addEventListener('click', () => {
      const el = $('#videoStage');
      if (!document.fullscreenElement) {
        el.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.();
      }
    });

    // Category filter pills
    $$('#newsCategoryFilters .cat-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        $$('#newsCategoryFilters .cat-pill').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.activeCategory = btn.dataset.cat;
        fetchFilteredNews();
      });
    });

    $('#clearFilterBtn').addEventListener('click', () => {
      state.activeCategory = 'Semua';
      state.activeRegion = null;
      state.searchQuery = '';
      $('#globalSearchInput').value = '';
      $$('#newsCategoryFilters .cat-pill').forEach((b) => b.classList.toggle('active', b.dataset.cat === 'Semua'));
      fetchFilteredNews();
    });

    // Nav links active state & Budaya filter shortcut
    $$('.nav-link[data-nav]').forEach((link) => {
      link.addEventListener('click', (e) => {
        if (link.dataset.nav === 'program' && state.vodPrograms.length) {
          e.preventDefault();
          $$('.nav-link[data-nav]').forEach((l) => l.classList.remove('active'));
          link.classList.add('active');
          $('#navLinks').classList.remove('mobile-open');
          openVodModal(state.vodPrograms[0].id, true);
          return;
        }
        if (( !$('#articleReaderSection').hidden || !$('#vodReaderSection').hidden ) && link.dataset.nav !== 'live') {
          closeArticleReader(true);
        }
        $$('.nav-link[data-nav]').forEach((l) => l.classList.remove('active'));
        link.classList.add('active');
        $('#navLinks').classList.remove('mobile-open');
        if (link.dataset.filterCat) {
          state.activeCategory = link.dataset.filterCat;
          $$('#newsCategoryFilters .cat-pill').forEach((b) => b.classList.toggle('active', b.dataset.cat === link.dataset.filterCat));
          fetchFilteredNews();
        }
      });
    });

    $('#arBackHomeBtn')?.addEventListener('click', () => closeArticleReader(true));
    $('#arBackHomeBtnBottom')?.addEventListener('click', () => closeArticleReader(true));
    $('#vodBackHomeBtn')?.addEventListener('click', () => closeArticleReader(true));
    $('#vodSidebarClose')?.addEventListener('click', closeVodSidebarPlayer);
    $('#vodToggleAllBtn')?.addEventListener('click', () => {
      showAllVodItems = !showAllVodItems;
      renderVodGrid();
    });
    $('#brandLink')?.addEventListener('click', (e) => {
      if (!$('#articleReaderSection').hidden || !$('#vodReaderSection').hidden) {
        e.preventDefault();
        closeArticleReader(true);
      }
    });
    window.addEventListener('popstate', () => {
      const sp = new URLSearchParams(window.location.search);
      const slug = sp.get('article');
      const vodId = sp.get('vod');
      if (slug) openNewsModal(slug, false);
      else if (vodId) openVodModal(vodId, false);
      else closeArticleReader(false);
    });

    // Region dropdown
    $('#regionDropdownBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      const dd = $('.nav-dropdown');
      dd.classList.toggle('open');
    });
    document.addEventListener('click', () => $('.nav-dropdown')?.classList.remove('open'));

    // About modal
    $('#aboutNavBtn').addEventListener('click', (e) => {
      e.preventDefault();
      $('#aboutModal').hidden = false;
    });

    // Search drawer
    $('#searchToggleBtn').addEventListener('click', () => {
      const drawer = $('#searchDrawer');
      drawer.hidden = !drawer.hidden;
      if (!drawer.hidden) $('#globalSearchInput').focus();
    });
    $('#globalSearchClose').addEventListener('click', () => {
      $('#searchDrawer').hidden = true;
    });
    const runSearch = () => {
      state.searchQuery = $('#globalSearchInput').value.trim();
      fetchFilteredNews();
      $('#berita-section').scrollIntoView({ behavior: 'smooth' });
    };
    $('#globalSearchSubmit').addEventListener('click', runSearch);
    $('#globalSearchInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runSearch();
    });

    // Mobile nav toggle
    $('#mobileMenuBtn').addEventListener('click', () => {
      $('#navLinks').classList.toggle('mobile-open');
    });

    // Modal close buttons & backdrop clicks
    $$('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    $$('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop.id);
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        ['newsModal', 'vodModal', 'aboutModal'].forEach(closeModal);
      }
    });
  }

  // ============================================================
  // REAL-TIME VIEWER & CLICK ANALYTICS TRACKING (STARTS FROM 0)
  // ============================================================
  function getVisitorId() {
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
    return vid;
  }

  function trackAnalyticsEvent(eventType, targetLabel = '') {
    const visitorId = getVisitorId();
    fetch('/api/analytics/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        visitor_id: visitorId,
        event_type: eventType,
        page: window.location.pathname + window.location.search,
        target_label: String(targetLabel || '').slice(0, 110)
      })
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && typeof d.onlineNow === 'number') {
          $('#liveViewerCount').textContent = Number(d.onlineNow).toLocaleString('id-ID');
        }
      })
      .catch(() => {});
  }

  function startRealtimePresence() {
    const visitorId = getVisitorId();
    // Log initial homepage visit
    trackAnalyticsEvent('visit', 'Halaman Utama TV Maluku Online');

    const ping = () => {
      if (document.visibilityState === 'hidden') return;
      fetch('/api/analytics/ping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visitor_id: visitorId, page: '/' })
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d && typeof d.onlineNow === 'number') {
            $('#liveViewerCount').textContent = Number(d.onlineNow).toLocaleString('id-ID');
          }
        })
        .catch(() => {});
    };

    setInterval(ping, 8000);

    // Track meaningful website clicks (news, VOD, live play, nav, filters, radio)
    document.addEventListener('click', (e) => {
      const target = e.target.closest('.news-card, .vod-item, .nav-link, .cat-pill, .region-pill, #heroPlayBtn, #watchLiveBtn, #radioToggleBtn, .ar-share-btn');
      if (!target) return;
      if (target.classList.contains('news-card')) {
        const title = target.querySelector('.news-title')?.textContent?.trim() || 'Berita';
        trackAnalyticsEvent('news_read', title);
      } else if (target.classList.contains('vod-item')) {
        const title = target.querySelector('.vod-label')?.textContent?.trim() || 'VOD';
        trackAnalyticsEvent('vod_watch', title);
      } else if (target.id === 'radioToggleBtn') {
        trackAnalyticsEvent('radio_play', 'Live Radio & Podcast');
      } else {
        const label = (target.textContent || target.id || 'Klik').replace(/\s+/g, ' ').trim().slice(0, 60);
        trackAnalyticsEvent('click', label);
      }
    });
  }

  // Init
  bindEvents();
  updateWitClock();
  setInterval(updateWitClock, 1000);
  loadHomeData();
  startRealtimePresence();
})();
