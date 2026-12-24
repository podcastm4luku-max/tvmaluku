(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  // Saved Studio Config (auto-reads ?pin=... & ?cam=... from Admin Playout / WhatsApp link!)
  const urlParams = new URLSearchParams(window.location.search);
  const DEFAULT_ORIGIN = window.location.origin.startsWith('http')
    ? window.location.origin
    : 'https://tv.maluku.detikambon.com';

  const cfg = {
    serverUrl: (urlParams.get('server') || localStorage.getItem('vmix_m_server') || DEFAULT_ORIGIN).replace(/\/+$/, ''),
    pin: (urlParams.get('pin') || localStorage.getItem('vmix_m_pin') || '123456').trim(),
    camId: (urlParams.get('cam') || localStorage.getItem('vmix_m_camid') || 'vmix-hp').trim(),
    autoCut: localStorage.getItem('vmix_m_autocut') !== '0'
  };
  if (urlParams.get('pin')) localStorage.setItem('vmix_m_pin', cfg.pin);
  if (urlParams.get('cam')) localStorage.setItem('vmix_m_camid', cfg.camId);

  // Switcher State
  const state = {
    pvw: 'cam_back',
    pgm: 'slate',
    prevPgm: 'slate',
    ftb: false,
    transition: null, // { type: 'fade'|'wipe', startMs, durationMs }
    overlays: { logo: true, lower3rd: true, ticker: false, clock: true },
    tickerOffset: 0,
    activeCamFacing: null, // 'environment' | 'user'
    camStream: null,
    micEnabled: true,
    isLive: false,
    liveStartedAt: 0,
    isRecording: false,
    playoutNowTitle: 'TV Maluku Online — Channel 1'
  };

  const INPUT_NAMES = {
    cam_back: '1: Kamera Belakang',
    cam_front: '2: Kamera Depan',
    image_slide: '3: Gambar / Slide',
    video_clip: '4: Klip Video MP4',
    playout_db: '5: Playout DB TV Maluku',
    slate: '6: Standby TV Maluku'
  };

  const pvwCanvas = $('#pvwCanvas');
  const pvwCtx = pvwCanvas.getContext('2d', { alpha: false });
  const pgmCanvas = $('#pgmCanvas');
  const pgmCtx = pgmCanvas.getContext('2d', { alpha: false });
  const thumbCanvas = document.createElement('canvas');
  const thumbCtx = thumbCanvas.getContext('2d', { alpha: false });

  const camVideo = $('#srcCamVideo');
  const clipVideo = $('#srcClipVideo');
  const slideImg = $('#srcSlideImg');
  const playoutImg = $('#srcPlayoutImg');

  // Audio Mixer (Web Audio API -> mixed into WebRTC + Local Recorder!)
  let audioCtx = null;
  let audioDest = null;
  let micGainNode = null;
  let analyserNode = null;
  let vuBuffer = null;
  let micSourceNode = null;

  function ensureAudioMixer() {
    if (audioCtx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = new AC();
    audioDest = audioCtx.createMediaStreamDestination();
    micGainNode = audioCtx.createGain();
    micGainNode.gain.value = Number($('#micGainSlider').value || 100) / 100;
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 128;
    vuBuffer = new Uint8Array(analyserNode.frequencyBinCount);
    micGainNode.connect(analyserNode);
    analyserNode.connect(audioDest);
  }

  function attachStreamAudio(stream) {
    if (!stream || !stream.getAudioTracks().length) return;
    ensureAudioMixer();
    if (!audioCtx || !micGainNode) return;
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    if (micSourceNode) {
      try { micSourceNode.disconnect(); } catch {}
      micSourceNode = null;
    }
    try {
      micSourceNode = audioCtx.createMediaStreamSource(stream);
      micSourceNode.connect(micGainNode);
    } catch {}
  }

  let toastTimer = null;
  function showToast(msg, isError = false) {
    const el = $('#toast');
    el.textContent = msg;
    el.style.borderLeftColor = isError ? '#ef4444' : '#22c55e';
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3800);
  }

  function apiBase(path) {
    if (cfg.serverUrl === window.location.origin) return path;
    return `${cfg.serverUrl}${path}`;
  }

  function formatWitClock() {
    const d = new Date(Date.now() + 9 * 3600 * 1000);
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss} WIT`;
  }

  // ============================================================
  // CAMERA & MEDIA INPUTS
  // ============================================================
  async function activatePhoneCamera(facing) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('Kamera HP membutuhkan koneksi HTTPS (buka via https://tv.maluku.detikambon.com/vmix-mobile/).', true);
      return false;
    }
    if (state.camStream && state.activeCamFacing === facing) return true;

    const q = $('#qualitySelect').value;
    const w = q === '1080' ? 1920 : q === '480' ? 854 : 1280;
    const h = q === '1080' ? 1080 : q === '480' ? 480 : 720;

    if (state.camStream) {
      state.camStream.getTracks().forEach((t) => t.stop());
      state.camStream = null;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facing },
          width: { ideal: w },
          height: { ideal: h },
          frameRate: { ideal: 30, max: 30 }
        },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      state.camStream = stream;
      state.activeCamFacing = facing;
      stream.getAudioTracks().forEach((t) => { t.enabled = state.micEnabled; });
      camVideo.srcObject = stream;
      await camVideo.play();
      attachStreamAudio(stream);

      $('#statusCamBack').textContent = facing === 'environment' ? '● Aktif HD 30fps' : 'Siap (Tap untuk pindah)';
      $('#statusCamFront').textContent = facing === 'user' ? '● Aktif Selfie HD' : 'Siap (Tap untuk pindah)';
      return true;
    } catch (err) {
      showToast(`Izin kamera/mikrofon gagal: ${err.message}`, true);
      return false;
    }
  }

  // Draw any input source cleanly onto target canvas context (16:9 cover)
  function drawSourceTo(ctx, sourceId, W, H) {
    ctx.fillStyle = '#050811';
    ctx.fillRect(0, 0, W, H);

    const drawMediaCover = (el, sw, sh) => {
      if (!sw || !sh) return false;
      const scale = Math.max(W / sw, H / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      ctx.drawImage(el, (W - dw) / 2, (H - dh) / 2, dw, dh);
      return true;
    };

    if ((sourceId === 'cam_back' || sourceId === 'cam_front') && camVideo.readyState >= 2) {
      const wantFacing = sourceId === 'cam_back' ? 'environment' : 'user';
      if (state.activeCamFacing === wantFacing) {
        drawMediaCover(camVideo, camVideo.videoWidth, camVideo.videoHeight);
        return;
      }
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#94a3b8';
      ctx.font = `700 ${Math.round(H * 0.045)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(`Tap "${INPUT_NAMES[sourceId]}" untuk mengaktifkan kamera`, W / 2, H / 2);
      ctx.textAlign = 'left';
      return;
    }

    if (sourceId === 'image_slide' && slideImg.complete && slideImg.naturalWidth > 0) {
      drawMediaCover(slideImg, slideImg.naturalWidth, slideImg.naturalHeight);
      return;
    }

    if (sourceId === 'video_clip' && clipVideo.readyState >= 2) {
      drawMediaCover(clipVideo, clipVideo.videoWidth, clipVideo.videoHeight);
      return;
    }

    if (sourceId === 'playout_db') {
      if (playoutImg.complete && playoutImg.naturalWidth > 0) {
        drawMediaCover(playoutImg, playoutImg.naturalWidth, playoutImg.naturalHeight);
      }
      ctx.fillStyle = 'rgba(2, 6, 23, 0.58)';
      ctx.fillRect(0, H - Math.round(H * 0.14), W, Math.round(H * 0.14));
      ctx.fillStyle = '#f8fafc';
      ctx.font = `700 ${Math.round(H * 0.036)}px sans-serif`;
      ctx.fillText(`PLAYOUT CH 1: ${state.playoutNowTitle}`, Math.round(W * 0.03), H - Math.round(H * 0.055));
      return;
    }

    // Default / Input 6: Broadcast SMPTE Color Bars + TV Maluku Online Slate
    const colors = ['#e2e8f0', '#facc15', '#22d3ee', '#22c55e', '#d946ef', '#ef4444', '#2563eb'];
    const bw = W / colors.length;
    colors.forEach((c, i) => {
      ctx.fillStyle = c;
      ctx.fillRect(i * bw, 0, Math.ceil(bw), Math.round(H * 0.68));
    });
    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, Math.round(H * 0.68), W, H - Math.round(H * 0.68));

    ctx.fillStyle = 'rgba(11, 17, 32, 0.84)';
    const boxW = Math.round(W * 0.54);
    const boxH = Math.round(H * 0.28);
    ctx.fillRect((W - boxW) / 2, (H - boxH) / 2 - Math.round(H * 0.04), boxW, boxH);
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = Math.max(2, Math.round(H * 0.005));
    ctx.strokeRect((W - boxW) / 2, (H - boxH) / 2 - Math.round(H * 0.04), boxW, boxH);

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.font = `900 ${Math.round(H * 0.065)}px sans-serif`;
    ctx.fillText('TV MALUKU ONLINE', W / 2, H / 2 - Math.round(H * 0.045));
    ctx.fillStyle = '#94a3b8';
    ctx.font = `700 ${Math.round(H * 0.034)}px sans-serif`;
    ctx.fillText('vMix MOBILE BROADCAST • STANDBY SIGNAL', W / 2, H / 2 + Math.round(H * 0.025));
    ctx.textAlign = 'left';
  }

  function drawOverlays(ctx, W, H) {
    // 1. Station Logo + LIVE Bug (Top Left)
    if (state.overlays.logo) {
      const pad = Math.round(H * 0.032);
      const pillH = Math.round(H * 0.062);
      const pillW = Math.round(W * 0.25);
      ctx.fillStyle = 'rgba(11, 17, 32, 0.84)';
      ctx.fillRect(pad, pad, pillW, pillH);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(pad, pad, Math.round(pillW * 0.34), pillH);

      ctx.fillStyle = '#ffffff';
      ctx.font = `900 ${Math.round(pillH * 0.46)}px sans-serif`;
      ctx.fillText(state.isLive ? '● LIVE' : '● vMix', pad + Math.round(pillH * 0.22), pad + Math.round(pillH * 0.66));
      ctx.font = `800 ${Math.round(pillH * 0.42)}px sans-serif`;
      ctx.fillText('TV MALUKU', pad + Math.round(pillW * 0.38), pad + Math.round(pillH * 0.65));
    }

    // 4. WIT Clock (Top Right)
    if (state.overlays.clock) {
      const pad = Math.round(H * 0.032);
      const pillH = Math.round(H * 0.056);
      const pillW = Math.round(W * 0.165);
      ctx.fillStyle = 'rgba(11, 17, 32, 0.82)';
      ctx.fillRect(W - pad - pillW, pad, pillW, pillH);
      ctx.fillStyle = '#f8fafc';
      ctx.font = `700 ${Math.round(pillH * 0.48)}px monospace`;
      ctx.textAlign = 'center';
      ctx.fillText(formatWitClock(), W - pad - pillW / 2, pad + Math.round(pillH * 0.67));
      ctx.textAlign = 'left';
    }

    // 2. Lower Third Broadcast Graphic
    if (state.overlays.lower3rd) {
      const tickerShift = state.overlays.ticker ? Math.round(H * 0.078) : 0;
      const l3H = Math.round(H * 0.125);
      const l3W = Math.round(W * 0.66);
      const x = Math.round(W * 0.03);
      const y = H - Math.round(H * 0.04) - l3H - tickerShift;

      ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
      ctx.fillRect(x, y, l3W, l3H);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(x, y, Math.round(W * 0.008), l3H);

      const titleTxt = ($('#l3TitleInput').value || 'TV MALUKU ONLINE').trim();
      const subTxt = ($('#l3SubInput').value || 'Ambon • Maluku').trim();
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.round(l3H * 0.36)}px sans-serif`;
      ctx.fillText(titleTxt, x + Math.round(W * 0.022), y + Math.round(l3H * 0.45));
      ctx.fillStyle = '#cbd5e1';
      ctx.font = `600 ${Math.round(l3H * 0.27)}px sans-serif`;
      ctx.fillText(subTxt, x + Math.round(W * 0.022), y + Math.round(l3H * 0.8));
    }

    // 3. Running Text / Breaking News Ticker
    if (state.overlays.ticker) {
      const barH = Math.round(H * 0.068);
      const y = H - barH;
      const tagW = Math.round(W * 0.16);
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, y, W, barH);

      const txt = `${($('#tickerInput').value || 'TV MALUKU ONLINE').trim()}   •   `;
      ctx.font = `700 ${Math.round(barH * 0.46)}px sans-serif`;
      const textW = Math.max(300, ctx.measureText(txt).width);
      state.tickerOffset = (state.tickerOffset + Math.max(1.8, W / 550)) % textW;

      ctx.save();
      ctx.beginPath();
      ctx.rect(tagW, y, W - tagW, barH);
      ctx.clip();
      ctx.fillStyle = '#f8fafc';
      let drawX = tagW - state.tickerOffset;
      while (drawX < W + textW) {
        ctx.fillText(txt, drawX, y + Math.round(barH * 0.66));
        drawX += textW;
      }
      ctx.restore();

      ctx.fillStyle = '#dc2626';
      ctx.fillRect(0, y, tagW, barH);
      ctx.fillStyle = '#ffffff';
      ctx.font = `900 ${Math.round(barH * 0.44)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText('TV MALUKU', tagW / 2, y + Math.round(barH * 0.66));
      ctx.textAlign = 'left';
    }
  }

  // Main 30 FPS Broadcast Render Loop
  let lastRenderMs = 0;
  function renderLoop(now) {
    requestAnimationFrame(renderLoop);
    if (now - lastRenderMs < 31) return; // ~30 FPS lightweight cap for HP battery!
    lastRenderMs = now;

    // 1. Render Preview Canvas
    drawSourceTo(pvwCtx, state.pvw, pvwCanvas.width, pvwCanvas.height);

    // 2. Render Program Canvas (with Transitions + Overlays + FTB)
    const W = pgmCanvas.width;
    const H = pgmCanvas.height;
    if (state.ftb) {
      pgmCtx.fillStyle = '#000000';
      pgmCtx.fillRect(0, 0, W, H);
    } else if (state.transition) {
      const t = Math.min(1, (now - state.transition.startMs) / state.transition.durationMs);
      drawSourceTo(pgmCtx, state.prevPgm, W, H);
      if (state.transition.type === 'fade') {
        pgmCtx.save();
        pgmCtx.globalAlpha = t;
        drawSourceTo(pgmCtx, state.pgm, W, H);
        pgmCtx.restore();
      } else if (state.transition.type === 'wipe') {
        pgmCtx.save();
        pgmCtx.beginPath();
        pgmCtx.rect(0, 0, Math.round(W * t), H);
        pgmCtx.clip();
        drawSourceTo(pgmCtx, state.pgm, W, H);
        pgmCtx.restore();
      }
      if (t >= 1) state.transition = null;
      drawOverlays(pgmCtx, W, H);
    } else {
      drawSourceTo(pgmCtx, state.pgm, W, H);
      drawOverlays(pgmCtx, W, H);
    }

    // 3. Update VU Meter
    if (analyserNode && vuBuffer) {
      analyserNode.getByteTimeDomainData(vuBuffer);
      let peak = 0;
      for (let i = 0; i < vuBuffer.length; i++) {
        const v = Math.abs(vuBuffer[i] - 128) / 128;
        if (v > peak) peak = v;
      }
      const pct = Math.min(100, Math.round(peak * 220));
      $('#vuFill').style.width = `${Math.max(4, pct)}%`;
    }
  }

  // ============================================================
  // SWITCHER ACTIONS (PVW / PGM / TRANSITIONS)
  // ============================================================
  function syncInputTilesUi() {
    $$('.input-tile').forEach((el) => {
      const id = el.dataset.input;
      el.classList.toggle('is-pvw', id === state.pvw);
      el.classList.toggle('is-pgm', id === state.pgm);
    });
    $('#pvwLabel').textContent = INPUT_NAMES[state.pvw] || state.pvw;
    $('#pgmLabel').textContent = state.ftb ? 'FADE TO BLACK' : (INPUT_NAMES[state.pgm] || state.pgm);
  }

  async function selectPreview(inputId) {
    if (inputId === 'cam_back') await activatePhoneCamera('environment');
    if (inputId === 'cam_front') await activatePhoneCamera('user');
    state.pvw = inputId;
    syncInputTilesUi();
  }

  async function takeToProgram(type = 'cut', directInputId = null) {
    const target = directInputId || state.pvw;
    if (target === 'cam_back') await activatePhoneCamera('environment');
    if (target === 'cam_front') await activatePhoneCamera('user');

    state.ftb = false;
    $('#btnFtb').classList.remove('active');

    if (target === state.pgm) {
      syncInputTilesUi();
      return;
    }

    const oldPgm = state.pgm;
    state.prevPgm = oldPgm;
    state.pgm = target;
    if (!directInputId) state.pvw = oldPgm; // Classic vMix PVW/PGM swap!

    if (type === 'fade' || type === 'wipe') {
      state.transition = { type, startMs: performance.now(), durationMs: 480 };
    } else {
      state.transition = null;
    }

    if (target === 'video_clip' && clipVideo.src) {
      clipVideo.play().catch(() => {});
    }
    syncInputTilesUi();
  }

  // ============================================================
  // LIVE STREAMING TO TV MALUKU ONLINE DB + vMix/OBS RECEIVER (CSF-SAFE!)
  // ============================================================
  let pgmStream = null;
  let pollTimer = null;
  let heartbeatTimer = null;
  let heartbeatBusy = false;
  let lastSignalId = 0;
  const peers = new Map();

  function buildPgmOutputStream() {
    const q = $('#qualitySelect').value;
    pgmCanvas.width = q === '1080' ? 1920 : q === '480' ? 854 : 1280;
    pgmCanvas.height = q === '1080' ? 1080 : q === '480' ? 480 : 720;

    const canvasStream = pgmCanvas.captureStream(30);
    const tracks = [...canvasStream.getVideoTracks()];
    if (audioDest && audioDest.stream.getAudioTracks().length) {
      tracks.push(...audioDest.stream.getAudioTracks());
    } else if (state.camStream && state.camStream.getAudioTracks().length) {
      tracks.push(...state.camStream.getAudioTracks());
    }
    return new MediaStream(tracks);
  }

  async function connectToViewer(viewerId) {
    if (!state.isLive || !pgmStream) return;
    if (peers.has(viewerId)) {
      try { peers.get(viewerId).close(); } catch {}
      peers.delete(viewerId);
    }

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 2 });
    peers.set(viewerId, pc);
    const q = $('#qualitySelect').value;
    const maxBitrate = q === '1080' ? 3_500_000 : q === '480' ? 950_000 : 2_000_000;

    for (const tr of pgmStream.getTracks()) {
      const sender = pc.addTrack(tr, pgmStream);
      if (tr.kind === 'video' && sender.getParameters && sender.setParameters) {
        try {
          const p = sender.getParameters();
          if (!p.encodings || !p.encodings.length) p.encodings = [{}];
          p.encodings[0].maxBitrate = maxBitrate;
          p.encodings[0].maxFramerate = 30;
          // Maintain sharp HD clarity instead of turning blurry/pixelated on weak networks!
          p.degradationPreference = 'maintain-resolution';
          await sender.setParameters(p);
        } catch {}
      }
    }

    const iceBatch = [];
    let iceTimer = null;
    const flushIce = () => {
      clearTimeout(iceTimer);
      iceTimer = null;
      if (!state.isLive || !iceBatch.length) return;
      const list = iceBatch.splice(0, iceBatch.length);
      fetch(apiBase('/api/webrtc/signal'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: cfg.pin,
          cam: cfg.camId,
          from: 'broadcaster',
          viewerId,
          type: 'ice_batch',
          candidates: list
        })
      }).catch(() => {});
    };

    pc.onicecandidate = (ev) => {
      if (!state.isLive) return;
      if (ev.candidate) {
        iceBatch.push(ev.candidate);
        if (!iceTimer) iceTimer = setTimeout(flushIce, 450);
      } else {
        flushIce();
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await fetch(apiBase('/api/webrtc/signal'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: cfg.pin,
          cam: cfg.camId,
          from: 'broadcaster',
          viewerId,
          type: 'offer',
          sdp: pc.localDescription
        })
      });
    } catch {}
  }

  function pushPgmHeartbeat() {
    if (!state.isLive || heartbeatBusy) return;
    heartbeatBusy = true;
    const title = encodeURIComponent(($('#broadcastTitleInput').value || 'LIVE vMix Mobile').trim());
    const q = $('#qualitySelect').value;
    const resLabel = encodeURIComponent(q === '1080' ? '1080p Full HD' : q === '480' ? '480p' : '720p HD');

    thumbCanvas.width = 854;
    thumbCanvas.height = 480;
    thumbCtx.drawImage(pgmCanvas, 0, 0, 854, 480);
    thumbCanvas.toBlob((blob) => {
      fetch(
        apiBase(`/api/webrtc/heartbeat?pin=${encodeURIComponent(cfg.pin)}&cam=${encodeURIComponent(cfg.camId)}&label=${title}&fps=30&res=${resLabel}`),
        {
          method: 'POST',
          headers: { 'Content-Type': 'image/jpeg' },
          body: blob || new Uint8Array(0)
        }
      )
        .catch(() => {})
        .finally(() => { heartbeatBusy = false; });
    }, 'image/jpeg', 0.78);
  }

  async function pollSignals() {
    if (!state.isLive) return;
    try {
      const res = await fetch(
        apiBase(`/api/webrtc/poll?role=broadcaster&cam=${encodeURIComponent(cfg.camId)}&pin=${encodeURIComponent(cfg.pin)}&since=${lastSignalId}`),
        { cache: 'no-store' }
      );
      if (res.ok) {
        const data = await res.json();
        if (typeof data.lastId === 'number' && data.lastId > lastSignalId) lastSignalId = data.lastId;
        for (const msg of data.messages || []) {
          if (msg.type === 'viewer_join' && msg.viewerId) {
            connectToViewer(msg.viewerId);
          } else if (msg.type === 'answer' && msg.viewerId && peers.has(msg.viewerId)) {
            await peers.get(msg.viewerId).setRemoteDescription(new RTCSessionDescription(msg.sdp)).catch(() => {});
          } else if (msg.type === 'ice_batch' && msg.viewerId && Array.isArray(msg.candidates) && peers.has(msg.viewerId)) {
            for (const c of msg.candidates) {
              await peers.get(msg.viewerId).addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
            }
          } else if (msg.type === 'ice' && msg.viewerId && msg.candidate && peers.has(msg.viewerId)) {
            await peers.get(msg.viewerId).addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
          } else if (msg.type === 'viewer_leave' && peers.has(msg.viewerId)) {
            try { peers.get(msg.viewerId).close(); } catch {}
            peers.delete(msg.viewerId);
          }
        }
      }
    } catch {}
    if (state.isLive) {
      pollTimer = setTimeout(pollSignals, 1500); // CSF-safe 1.5s interval
    }
  }

  async function startLiveStream() {
    if (!state.camStream && (state.pgm === 'cam_back' || state.pgm === 'cam_front')) {
      await activatePhoneCamera(state.pgm === 'cam_back' ? 'environment' : 'user');
    }
    ensureAudioMixer();
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    pgmStream = buildPgmOutputStream();

    const title = ($('#broadcastTitleInput').value || 'LIVE vMix Mobile — TV Maluku Online').trim();
    const q = $('#qualitySelect').value;
    const resLabel = q === '1080' ? '1080p Full HD' : q === '480' ? '480p' : '720p HD';

    try {
      const joinRes = await fetch(apiBase('/api/webrtc/join'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'broadcaster',
          cam: cfg.camId,
          pin: cfg.pin,
          label: title,
          fps: 30,
          res: resLabel,
          autoCut: cfg.autoCut
        })
      });
      const joinData = await joinRes.json();
      if (!joinRes.ok) {
        showToast(joinData.error || 'Gagal konek ke database TV Maluku (cek PIN Studio).', true);
        return;
      }
      lastSignalId = Number(joinData.lastId || 0);
    } catch (err) {
      showToast(`Tidak dapat terhubung ke ${cfg.serverUrl}: ${err.message}`, true);
      return;
    }

    state.isLive = true;
    state.liveStartedAt = Date.now();
    $('#btnGoLive').textContent = '■ STOP LIVE';
    $('#btnGoLive').classList.add('is-live');
    $('#liveStatusPill').textContent = '● ON AIR';
    $('#liveStatusPill').className = 'pill pill-onair';
    $('#pgmCard').classList.add('is-onair');
    $('#pgmHead').classList.add('is-onair');
    $('#pgmTitleTag').textContent = '● ON AIR (PGM)';

    showToast(`LIVE aktif! Terhubung ke Database Playout (${cfg.camId}) & Receiver vMix/OBS.`);
    pushPgmHeartbeat();
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(pushPgmHeartbeat, 2500);
    clearTimeout(pollTimer);
    pollSignals();
  }

  function stopLiveStream(notify = true) {
    state.isLive = false;
    clearTimeout(pollTimer);
    clearInterval(heartbeatTimer);
    heartbeatBusy = false;
    for (const pc of peers.values()) { try { pc.close(); } catch {} }
    peers.clear();

    $('#btnGoLive').textContent = '● STREAM';
    $('#btnGoLive').classList.remove('is-live');
    $('#liveStatusPill').textContent = 'STANDBY';
    $('#liveStatusPill').className = 'pill pill-standby';
    $('#liveTimerBadge').textContent = '00:00:00';
    $('#pgmCard').classList.remove('is-onair');
    $('#pgmHead').classList.remove('is-onair');
    $('#pgmTitleTag').textContent = 'PROGRAM (PGM)';

    if (notify) {
      fetch(apiBase(`/api/camera/stop?pin=${encodeURIComponent(cfg.pin)}&cam=${encodeURIComponent(cfg.camId)}`), {
        method: 'POST'
      }).catch(() => {});
      showToast('Siaran vMix Mobile dihentikan.');
    }
  }

  // ============================================================
  // LOCAL PGM RECORDER (Backup directly on HP!)
  // ============================================================
  let recorder = null;
  let recChunks = [];

  function toggleRecording() {
    if (state.isRecording && recorder) {
      recorder.stop();
      return;
    }
    if (typeof MediaRecorder === 'undefined') {
      showToast('Browser ini belum mendukung rekaman lokal.', true);
      return;
    }
    const stream = pgmStream || buildPgmOutputStream();
    recChunks = [];
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
      ? 'video/webm;codecs=vp9,opus'
      : 'video/webm';
    recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
    recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) recChunks.push(ev.data); };
    recorder.onstop = () => {
      state.isRecording = false;
      $('#btnRecord').textContent = '⏺ REC';
      $('#btnRecord').classList.remove('is-rec');
      const blob = new Blob(recChunks, { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vMix-TVMaluku-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.webm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast('Rekaman PGM berhasil disimpan ke HP!');
    };
    recorder.start(1000);
    state.isRecording = true;
    $('#btnRecord').textContent = '⏹ STOP REC';
    $('#btnRecord').classList.add('is-rec');
    showToast('Merekam output PGM ke penyimpanan HP...');
  }

  // ============================================================
  // SYNC PLAYOUT STATUS FROM TV MALUKU DATABASE
  // ============================================================
  async function syncPlayoutDbInfo() {
    if (document.hidden) return;
    try {
      const res = await fetch(apiBase('/api/playout/now'), { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const cur = data.currentItem;
      if (cur) {
        state.playoutNowTitle = cur.title || cur.filename || 'Channel 1';
        $('#statusPlayoutDb').textContent = `ON AIR: ${state.playoutNowTitle}`;
        $('#dbSyncHint').textContent = `DB Playout Ch 1: ${data.status} • ${state.playoutNowTitle}`;
        if (cur.thumbnail_url && !cur.thumbnail_url.includes('snapshot.jpg')) {
          const fullThumb = cur.thumbnail_url.startsWith('http') ? cur.thumbnail_url : apiBase(cur.thumbnail_url);
          $('#playoutDbThumb').src = fullThumb;
          playoutImg.src = fullThumb;
        }
      }
    } catch {
      $('#dbSyncHint').textContent = `Server: ${cfg.serverUrl}`;
    }
  }

  // ============================================================
  // MODAL, SETTINGS & PWA INSTALL
  // ============================================================
  function refreshModalLinks() {
    $('#cfgServerUrl').value = cfg.serverUrl;
    $('#cfgPin').value = cfg.pin;
    $('#cfgCamId').value = cfg.camId;
    $('#cfgAutoCut').checked = cfg.autoCut;
    $('#vmixReceiverUrl').textContent = `${cfg.serverUrl}/vmix-mobile/receiver.html?cam=${encodeURIComponent(cfg.camId)}`;
    $('#playoutOutUrl').textContent = `${cfg.serverUrl}/playout-out/`;
  }

  let deferredInstallPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    $('#btnInstallPwa').hidden = false;
  });

  $('#btnInstallPwa').addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    $('#btnInstallPwa').hidden = true;
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/vmix-mobile/sw.js', { scope: '/vmix-mobile/' }).catch(() => {});
  }

  // ============================================================
  // EVENT BINDINGS
  // ============================================================
  $('#btnGoLive').addEventListener('click', () => {
    if (state.isLive) stopLiveStream(true);
    else startLiveStream();
  });

  $('#btnRecord').addEventListener('click', toggleRecording);
  $('#btnCut').addEventListener('click', () => takeToProgram('cut'));
  $('#btnFade').addEventListener('click', () => takeToProgram('fade'));
  $('#btnWipe').addEventListener('click', () => takeToProgram('wipe'));
  $('#btnFtb').addEventListener('click', () => {
    state.ftb = !state.ftb;
    $('#btnFtb').classList.toggle('active', state.ftb);
    syncInputTilesUi();
  });

  $$('.ov-btn[data-ov]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.ov;
      state.overlays[key] = !state.overlays[key];
      btn.classList.toggle('active', state.overlays[key]);
    });
  });

  $('#btnToggleOverlayEditor').addEventListener('click', () => {
    const p = $('#overlayEditorPanel');
    p.hidden = !p.hidden;
  });

  $('#btnMicToggle').addEventListener('click', () => {
    state.micEnabled = !state.micEnabled;
    if (state.camStream) {
      state.camStream.getAudioTracks().forEach((t) => { t.enabled = state.micEnabled; });
    }
    if (micGainNode) {
      micGainNode.gain.value = state.micEnabled ? (Number($('#micGainSlider').value || 100) / 100) : 0;
    }
    const b = $('#btnMicToggle');
    b.classList.toggle('active', state.micEnabled);
    b.textContent = state.micEnabled ? '🎙️ Mic ON' : '🔇 Mic OFF';
  });

  $('#micGainSlider').addEventListener('input', (e) => {
    if (micGainNode && state.micEnabled) {
      micGainNode.gain.value = Number(e.target.value) / 100;
    }
  });

  $$('.input-tile').forEach((tile) => {
    tile.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.closest('input')) return;
      selectPreview(tile.dataset.input);
    });
  });

  $$('.tile-take').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      takeToProgram('fade', btn.dataset.take);
    });
  });

  $('#btnPickImage').addEventListener('click', (e) => { e.stopPropagation(); $('#imageFileInput').click(); });
  $('#imageFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    slideImg.src = url;
    $('#slideThumbPreview').src = url;
    $('#slideThumbPreview').hidden = false;
    $('#slideIcon').hidden = true;
    selectPreview('image_slide');
    showToast(`Slide "${file.name}" dimuat ke Preview (Input 3).`);
  });

  $('#btnPickVideo').addEventListener('click', (e) => { e.stopPropagation(); $('#videoFileInput').click(); });
  $('#videoFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    clipVideo.src = url;
    clipVideo.muted = false;
    clipVideo.play().catch(() => { clipVideo.muted = true; clipVideo.play().catch(() => {}); });
    $('#statusVideoClip').textContent = file.name.slice(0, 26);
    $('#btnVideoPlayPause').hidden = false;
    selectPreview('video_clip');
    showToast(`Video "${file.name}" siap di Input 4.`);
  });

  $('#btnVideoPlayPause').addEventListener('click', (e) => {
    e.stopPropagation();
    if (clipVideo.paused) clipVideo.play().catch(() => {});
    else clipVideo.pause();
  });

  $('#btnConnectModal').addEventListener('click', () => {
    refreshModalLinks();
    $('#connectModal').hidden = false;
  });
  $('#btnCloseModal').addEventListener('click', () => { $('#connectModal').hidden = true; });
  $('#connectModal').addEventListener('click', (e) => {
    if (e.target === $('#connectModal')) $('#connectModal').hidden = true;
  });

  $('#btnSaveCfg').addEventListener('click', () => {
    cfg.serverUrl = ($('#cfgServerUrl').value.trim() || DEFAULT_ORIGIN).replace(/\/+$/, '');
    cfg.pin = $('#cfgPin').value.trim() || '123456';
    cfg.camId = ($('#cfgCamId').value.trim() || 'vmix-hp').toLowerCase().replace(/[^a-z0-9-_]/g, '');
    cfg.autoCut = $('#cfgAutoCut').checked;
    localStorage.setItem('vmix_m_server', cfg.serverUrl);
    localStorage.setItem('vmix_m_pin', cfg.pin);
    localStorage.setItem('vmix_m_camid', cfg.camId);
    localStorage.setItem('vmix_m_autocut', cfg.autoCut ? '1' : '0');
    refreshModalLinks();
    syncPlayoutDbInfo();
    $('#connectModal').hidden = true;
    showToast('Pengaturan koneksi vMix Mobile disimpan!');
  });

  $$('[data-copy-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = document.getElementById(btn.dataset.copyTarget);
      if (!el) return;
      navigator.clipboard?.writeText(el.textContent).then(
        () => showToast('Link disalin! Tempel di vMix Web Browser / OBS Browser Source.'),
        () => showToast('Salin link secara manual dari kotak biru.', true)
      );
    });
  });

  // Clock & Live Timer
  setInterval(() => {
    $('#witClockBadge').textContent = formatWitClock();
    if (state.isLive) {
      const sec = Math.floor((Date.now() - state.liveStartedAt) / 1000);
      const h = String(Math.floor(sec / 3600)).padStart(2, '0');
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      const s = String(sec % 60).padStart(2, '0');
      $('#liveTimerBadge').textContent = `${h}:${m}:${s}`;
    }
  }, 1000);

  window.addEventListener('beforeunload', () => {
    if (state.isLive) stopLiveStream(true);
  });

  // Boot
  refreshModalLinks();
  syncInputTilesUi();
  syncPlayoutDbInfo();
  setInterval(syncPlayoutDbInfo, 10000);
  requestAnimationFrame(renderLoop);
})();
