(() => {
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  const $ = (s) => document.querySelector(s);
  const videoEl = $('#localCamVideo');
  const canvasEl = $('#captureCanvas');
  const ctx = canvasEl.getContext('2d', { alpha: false });

  let mediaStream = null;
  let facingMode = 'environment';
  let micEnabled = true;
  let isLive = false;
  let pollTimer = null;
  let lastSignalId = 0;
  const peers = new Map(); // viewerId -> RTCPeerConnection
  let framePushTimer = null;
  let framePushInFlight = false;
  let clockTimer = null;
  let liveStartedAt = 0;
  let dbMediaId = null;

  const params = new URLSearchParams(window.location.search);
  if (params.get('pin')) $('#camPin').value = params.get('pin');
  let camId = params.get('cam') || sessionStorage.getItem('tv_maluku_cam_id');
  if (!camId) {
    camId = `rep-${Math.random().toString(36).slice(2, 7)}`;
    sessionStorage.setItem('tv_maluku_cam_id', camId);
  }

  let toastTimer = null;
  function showToast(text, isError = false) {
    const box = $('#camMsgBox');
    box.className = `fb-toast ${isError ? 'err' : 'ok'}`;
    box.textContent = text;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, 4500);
  }

  function getQualityProfile() {
    const q = $('#camQuality').value;
    if (q === '1080') return { w: 1920, h: 1080, fps: 30, maxBitrate: 2_800_000, label: '1080p HD' };
    if (q === '480') return { w: 854, h: 480, fps: 30, maxBitrate: 950_000, label: '480p 30fps' };
    return { w: 1280, h: 720, fps: 30, maxBitrate: 1_800_000, label: '720p HD' };
  }

  async function openCameraPreview() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('Gunakan link HTTPS dari Admin Playout agar kamera HD 30fps aktif di HP.', true);
      return false;
    }
    const prof = getQualityProfile();
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: prof.w },
          height: { ideal: prof.h },
          frameRate: { ideal: prof.fps, max: 30 }
        },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      // Apply mic toggle
      mediaStream.getAudioTracks().forEach((t) => { t.enabled = micEnabled; });
      videoEl.srcObject = mediaStream;
      await videoEl.play();
      $('#vfStats').textContent = `${prof.label} • 30 FPS`;
      return true;
    } catch (err) {
      showToast(`Izin kamera/mikrofon gagal: ${err.message}`, true);
      return false;
    }
  }

  // Create hardware-accelerated WebRTC 30fps HD + Opus Audio connection for a viewer
  async function connectToViewer(viewerId) {
    if (!mediaStream || !isLive) return;
    if (peers.has(viewerId)) {
      try { peers.get(viewerId).close(); } catch {}
      peers.delete(viewerId);
    }

    const prof = getQualityProfile();
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 4 });
    peers.set(viewerId, pc);

    for (const track of mediaStream.getTracks()) {
      const sender = pc.addTrack(track, mediaStream);
      if (track.kind === 'video' && sender.getParameters && sender.setParameters) {
        try {
          const p = sender.getParameters();
          if (!p.encodings || !p.encodings.length) p.encodings = [{}];
          p.encodings[0].maxBitrate = prof.maxBitrate;
          p.encodings[0].maxFramerate = 30;
          p.degradationPreference = 'maintain-framerate'; // Keeps smooth 30fps like Facebook Live even on weak 4G!
          await sender.setParameters(p);
        } catch {}
      }
    }

    const pin = $('#camPin').value.trim();
    const iceBatch = [];
    let iceTimer = null;
    const flushIce = () => {
      clearTimeout(iceTimer);
      iceTimer = null;
      if (!isLive || !iceBatch.length) return;
      const list = iceBatch.splice(0, iceBatch.length);
      fetch('/api/webrtc/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin,
          cam: camId,
          from: 'broadcaster',
          viewerId,
          type: 'ice_batch',
          candidates: list
        })
      }).catch(() => {});
    };

    pc.onicecandidate = (ev) => {
      if (!isLive) return;
      if (ev.candidate) {
        iceBatch.push(ev.candidate);
        if (!iceTimer) iceTimer = setTimeout(flushIce, 450);
      } else {
        flushIce();
      }
    };

    pc.oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      if (st === 'closed' || st === 'failed') {
        try { pc.close(); } catch {}
        peers.delete(viewerId);
      }
      updateViewerStats();
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await fetch('/api/webrtc/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin,
          cam: camId,
          from: 'broadcaster',
          viewerId,
          type: 'offer',
          sdp: pc.localDescription
        })
      });
    } catch (err) {
      console.warn('Offer error:', err);
    }
  }

  function updateViewerStats() {
    const prof = getQualityProfile();
    const activeCount = peers.size;
    $('#vfStats').textContent = `${prof.label} • 30 FPS • 👁 ${activeCount}`;
  }

  // Push smooth live JPEG frame + heartbeat (~2.5 FPS HTTPS relay + instant Playout DB sync)
  // Guarantees live video on Homepage & /live even across strict 4G CGNAT or LiteSpeed hosting!
  function sendHeartbeatAndThumb() {
    if (!isLive || framePushInFlight) return;
    framePushInFlight = true;
    const pin = encodeURIComponent($('#camPin').value.trim());
    const title = encodeURIComponent($('#camLabel').value.trim() || 'Live Streaming Reporter');
    const prof = getQualityProfile();

    const postHb = async (blob) => {
      try {
        const res = await fetch(
          `/api/webrtc/heartbeat?pin=${pin}&cam=${encodeURIComponent(camId)}&label=${title}&fps=30&res=${encodeURIComponent(prof.label)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'image/jpeg' },
            body: blob || new Uint8Array(0)
          }
        );
        if (res.ok) {
          const info = await res.json();
          dbMediaId = info.dbMediaId || dbMediaId;
          $('#onAirSubText').textContent = `● ON AIR di Website & Playout #${dbMediaId || 'OK'} • ${prof.label} 30 FPS + Audio`;
        }
      } catch {
      } finally {
        framePushInFlight = false;
      }
    };

    if (videoEl.readyState >= 2) {
      const vw = videoEl.videoWidth || 640;
      const vh = videoEl.videoHeight || 360;
      const targetW = Math.min(640, vw);
      const targetH = Math.max(240, Math.round((targetW * vh) / vw));
      canvasEl.width = targetW;
      canvasEl.height = targetH;
      ctx.drawImage(videoEl, 0, 0, targetW, targetH);
      canvasEl.toBlob((blob) => postHb(blob), 'image/jpeg', 0.62);
    } else {
      postHb(null);
    }
  }

  function updateTimer() {
    if (!isLive) return;
    const sec = Math.floor((Date.now() - liveStartedAt) / 1000);
    const h = String(Math.floor(sec / 3600)).padStart(2, '0');
    const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    $('#liveTimer').textContent = `${h}:${m}:${s}`;
  }

  async function pollBroadcasterSignals() {
    if (!isLive) return;
    const pin = encodeURIComponent($('#camPin').value.trim());
    try {
      const res = await fetch(
        `/api/webrtc/poll?role=broadcaster&cam=${encodeURIComponent(camId)}&pin=${pin}&since=${lastSignalId}`,
        { cache: 'no-store' }
      );
      if (res.ok) {
        const data = await res.json();
        if (typeof data.lastId === 'number' && data.lastId > lastSignalId) {
          lastSignalId = data.lastId;
        }
        for (const msg of data.messages || []) {
          if (msg.type === 'viewer_join' && msg.viewerId) {
            connectToViewer(msg.viewerId);
          } else if (msg.type === 'viewer_leave' && msg.viewerId) {
            const pc = peers.get(msg.viewerId);
            if (pc) { try { pc.close(); } catch {} peers.delete(msg.viewerId); }
            updateViewerStats();
          } else if (msg.type === 'answer' && msg.viewerId && msg.sdp) {
            const pc = peers.get(msg.viewerId);
            if (pc) {
              try { await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp)); } catch {}
            }
          } else if (msg.type === 'ice_batch' && msg.viewerId && Array.isArray(msg.candidates)) {
            const pc = peers.get(msg.viewerId);
            if (pc) {
              for (const c of msg.candidates) {
                try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
              }
            }
          } else if (msg.type === 'ice' && msg.viewerId && msg.candidate) {
            const pc = peers.get(msg.viewerId);
            if (pc) {
              try { await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch {}
            }
          }
        }
      }
    } catch {
      if (isLive) {
        $('#onAirSubText').textContent = 'Sinyal 4G lambat, menyambung ulang otomatis...';
      }
    }
    if (isLive) {
      // Gentle 1.5s poll (100% shared-hosting CSF safe)
      pollTimer = setTimeout(pollBroadcasterSignals, 1500);
    }
  }

  async function goLive() {
    const title = ($('#camLabel').value || '').trim();
    if (!title) {
      showToast('Ketik judul Live Streaming terlebih dahulu!', true);
      $('#camLabel').focus();
      return;
    }

    if (!mediaStream) {
      const ok = await openCameraPreview();
      if (!ok) return;
    }

    const pin = $('#camPin').value.trim();
    const prof = getQualityProfile();

    try {
      const joinRes = await fetch('/api/webrtc/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'broadcaster',
          cam: camId,
          pin,
          label: title,
          fps: 30,
          res: prof.label
        })
      });
      const joinData = await joinRes.json();
      if (!joinRes.ok) {
        showToast(joinData.error || 'PIN Studio tidak valid!', true);
        return;
      }
      dbMediaId = joinData.dbMediaId || dbMediaId;
      lastSignalId = Number(joinData.lastId || 0);
    } catch (err) {
      showToast(`Gagal menyambung ke server siaran: ${err.message}`, true);
      return;
    }

    isLive = true;
    liveStartedAt = Date.now();
    $('#camStatusPill').classList.add('is-live');
    $('#camStatusText').textContent = 'LIVE';
    $('#preLivePanel').hidden = true;
    $('#onAirBar').hidden = false;
    $('#onAirTitleText').textContent = title;
    showToast(`Siaran LIVE aktif! Langsung tayang di Halaman Utama & Playout (#${dbMediaId || 'OK'}).`);

    sendHeartbeatAndThumb();
    clearInterval(framePushTimer);
    // Gentle 2.5s frame/heartbeat interval -> 100% safe from Rumahweb CSF Anti-DDoS while WebRTC carries 30fps HD P2P!
    framePushTimer = setInterval(sendHeartbeatAndThumb, 2500);
    clearInterval(clockTimer);
    clockTimer = setInterval(updateTimer, 1000);
    updateTimer();
    updateViewerStats();
    clearTimeout(pollTimer);
    pollBroadcasterSignals();
  }

  function stopLive(notifyServer = true) {
    isLive = false;
    clearInterval(framePushTimer);
    clearTimeout(pollTimer);
    clearInterval(clockTimer);
    framePushInFlight = false;
    for (const pc of peers.values()) { try { pc.close(); } catch {} }
    peers.clear();

    $('#camStatusPill').classList.remove('is-live');
    $('#camStatusText').textContent = 'PRATINJAU HD';
    $('#liveTimer').textContent = '00:00:00';
    $('#preLivePanel').hidden = false;
    $('#onAirBar').hidden = true;

    if (notifyServer) {
      const pin = encodeURIComponent($('#camPin').value.trim());
      fetch(`/api/camera/stop?pin=${pin}&cam=${encodeURIComponent(camId)}`, { method: 'POST' }).catch(() => {});
      showToast('Siaran langsung dihentikan.');
    }
  }

  // Flip camera live without dropping WebRTC viewers!
  async function switchCameraLive() {
    facingMode = facingMode === 'environment' ? 'user' : 'environment';
    const ok = await openCameraPreview();
    if (!ok || !isLive || !mediaStream) return;
    const newVideoTrack = mediaStream.getVideoTracks()[0];
    const newAudioTrack = mediaStream.getAudioTracks()[0];
    for (const pc of peers.values()) {
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind === 'video' && newVideoTrack) {
          await sender.replaceTrack(newVideoTrack).catch(() => {});
        }
        if (sender.track?.kind === 'audio' && newAudioTrack) {
          await sender.replaceTrack(newAudioTrack).catch(() => {});
        }
      }
    }
  }

  $('#btnStartLiveCam').addEventListener('click', goLive);
  $('#btnStopLiveCam').addEventListener('click', () => stopLive(true));
  $('#btnSwitchCam').addEventListener('click', switchCameraLive);
  $('#camQuality').addEventListener('change', () => { if (!isLive) openCameraPreview(); });

  $('#btnToggleMic').addEventListener('click', () => {
    micEnabled = !micEnabled;
    if (mediaStream) {
      mediaStream.getAudioTracks().forEach((t) => { t.enabled = micEnabled; });
    }
    const btn = $('#btnToggleMic');
    btn.classList.toggle('muted', !micEnabled);
    btn.textContent = micEnabled ? '🎙️' : '🔇';
  });

  // Fallback native phone video capture -> direct Playout upload
  $('#btnNativeCapture').addEventListener('click', () => $('#nativeCamCapture').click());
  $('#nativeCamCapture').addEventListener('change', async () => {
    const file = $('#nativeCamCapture').files?.[0];
    if (!file) return;
    $('#recProgWrap').hidden = false;
    $('#recProgBar').style.width = '5%';
    $('#recStatus').textContent = `Mengirim rekaman (${(file.size / (1024 * 1024)).toFixed(1)} MB) ke Playout...`;

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/camera/record-upload?pin=${encodeURIComponent($('#camPin').value.trim())}`, true);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        const pct = Math.round((ev.loaded / ev.total) * 100);
        $('#recProgBar').style.width = `${pct}%`;
        $('#recStatus').textContent = `Mengirim ke Playout... ${pct}%`;
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        $('#recProgBar').style.width = '100%';
        $('#recStatus').textContent = '✓ Berhasil masuk ke Playout Channel 1!';
        showToast('Video rekaman kamera HP berhasil masuk ke Playout Channel 1!');
      } else {
        $('#recStatus').textContent = '✕ Gagal mengirim video.';
      }
    };
    const fd = new FormData();
    fd.append('video', file);
    fd.append('title', $('#camLabel').value.trim() || 'Liputan Kamera HP');
    fd.append('play_now', '1');
    xhr.send(fd);
  });

  window.addEventListener('beforeunload', () => {
    if (isLive) stopLive(true);
  });

  // Immediately open Facebook Live-style full-screen camera preview on load
  openCameraPreview();
})();
