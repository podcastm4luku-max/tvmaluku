// Shared WebRTC 30fps HD Broadcast Viewer (CSF/Shared-Hosting Safe: Batched ICE + Low-Rate Polling + Gentle Fallback)
window.TvWebRtcViewer = (() => {
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  function create(camId, videoEl, opts = {}) {
    const viewerId = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    let activeCam = camId || 'main';
    let pc = null;
    let destroyed = false;
    let lastSignalId = 0;
    let pollTimer = null;
    let webrtcConnected = false;
    let fallbackImg = null;
    let fallbackTimer = null;
    let fallbackDelayTimer = null;
    let fallbackLoading = false;
    let rejoinCounter = 0;
    let iceQueue = [];
    let iceFlushTimer = null;

    function flushIceBatch() {
      clearTimeout(iceFlushTimer);
      iceFlushTimer = null;
      if (destroyed || !iceQueue.length) return;
      const batch = iceQueue.splice(0, iceQueue.length);
      fetch('/api/webrtc/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cam: activeCam,
          from: 'viewer',
          viewerId,
          type: 'ice_batch',
          candidates: batch
        })
      }).catch(() => {});
    }

    function closePeer() {
      clearTimeout(iceFlushTimer);
      iceQueue = [];
      if (pc) {
        try { pc.close(); } catch {}
        pc = null;
      }
      webrtcConnected = false;
    }

    function stopFallbackRelay() {
      clearTimeout(fallbackDelayTimer);
      clearInterval(fallbackTimer);
      fallbackTimer = null;
      if (fallbackImg && fallbackImg.parentNode) {
        fallbackImg.parentNode.removeChild(fallbackImg);
      }
      fallbackImg = null;
    }

    function startFallbackRelay() {
      if (destroyed || webrtcConnected || fallbackTimer || !videoEl || !videoEl.parentNode) return;
      const parent = videoEl.parentNode;
      if (getComputedStyle(parent).position === 'static') {
        parent.style.position = 'relative';
      }
      fallbackImg = document.createElement('img');
      fallbackImg.className = 'webrtc-relay-frame';
      fallbackImg.alt = 'Siaran Langsung TV Maluku Online';
      fallbackImg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:2;background:#000;pointer-events:none;';
      parent.appendChild(fallbackImg);

      let firstFrameShown = false;
      const pullFrame = () => {
        if (destroyed || webrtcConnected || fallbackLoading || !fallbackImg || document.hidden) return;
        fallbackLoading = true;
        const loader = new Image();
        const url = `/api/camera/snapshot.jpg?cam=${encodeURIComponent(activeCam)}&t=${Date.now()}`;
        loader.onload = () => {
          fallbackLoading = false;
          if (destroyed || webrtcConnected || !fallbackImg) return;
          fallbackImg.src = url;
          if (!firstFrameShown) {
            firstFrameShown = true;
            opts.onStream?.(null);
          }
        };
        loader.onerror = () => { fallbackLoading = false; };
        loader.src = url;
      };

      pullFrame();
      // Gentle 2s interval so shared hosting CSF firewall NEVER flags viewer traffic as DDoS!
      fallbackTimer = setInterval(pullFrame, 2000);
    }

    async function handleSignalMessage(msg) {
      if (!msg || destroyed) return;

      if (msg.type === 'offer' && msg.sdp) {
        closePeer();
        pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 2 });

        pc.ontrack = (trackEv) => {
          if (destroyed) return;
          const stream = trackEv.streams && trackEv.streams[0];
          if (stream && videoEl.srcObject !== stream) {
            webrtcConnected = true;
            stopFallbackRelay();
            videoEl.srcObject = stream;
            videoEl.playsInline = true;
            if (opts.muted !== undefined) videoEl.muted = opts.muted;
            videoEl.play().catch(() => {
              videoEl.muted = true;
              videoEl.play().catch(() => {});
            });
            opts.onStream?.(stream);
          }
        };

        pc.onicecandidate = (iceEv) => {
          if (destroyed) return;
          if (iceEv.candidate) {
            iceQueue.push(iceEv.candidate);
            if (!iceFlushTimer) {
              iceFlushTimer = setTimeout(flushIceBatch, 450);
            }
          } else {
            flushIceBatch();
          }
        };

        pc.oniceconnectionstatechange = () => {
          if (!pc || destroyed) return;
          const st = pc.iceConnectionState;
          if (st === 'connected' || st === 'completed') {
            webrtcConnected = true;
            stopFallbackRelay();
          } else if (st === 'failed' || st === 'disconnected') {
            webrtcConnected = false;
            startFallbackRelay();
          }
        };

        try {
          await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await fetch('/api/webrtc/signal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              cam: activeCam,
              from: 'viewer',
              viewerId,
              type: 'answer',
              sdp: pc.localDescription
            })
          });
        } catch (err) {
          console.warn('WebRTC viewer answer error:', err);
          startFallbackRelay();
        }
      } else if (msg.type === 'ice_batch' && Array.isArray(msg.candidates) && pc) {
        for (const c of msg.candidates) {
          try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
        }
      } else if (msg.type === 'ice' && msg.candidate && pc) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {}
      } else if (msg.type === 'broadcaster_offline') {
        closePeer();
        stopFallbackRelay();
        if (videoEl) videoEl.srcObject = null;
        opts.onOffline?.();
      }
    }

    async function joinBroadcaster() {
      if (destroyed) return;
      try {
        const res = await fetch('/api/webrtc/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'viewer', cam: activeCam, viewerId })
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data.cam) activeCam = data.cam;
        if (typeof data.lastId === 'number' && lastSignalId === 0) {
          lastSignalId = Math.max(0, data.lastId - 5);
        }
        if (data.live && !webrtcConnected) {
          clearTimeout(fallbackDelayTimer);
          fallbackDelayTimer = setTimeout(() => {
            if (!destroyed && !webrtcConnected) startFallbackRelay();
          }, 4000);
        }
      } catch {}
    }

    async function pollLoop() {
      if (destroyed) return;
      if (!document.hidden) {
        try {
          const url = `/api/webrtc/poll?role=viewer&cam=${encodeURIComponent(activeCam)}&viewerId=${encodeURIComponent(viewerId)}&since=${lastSignalId}`;
          const res = await fetch(url, { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            if (data.cam && data.cam !== activeCam) {
              activeCam = data.cam;
              if (!webrtcConnected) joinBroadcaster();
            }
            if (typeof data.lastId === 'number' && data.lastId > lastSignalId) {
              lastSignalId = data.lastId;
            }
            if (Array.isArray(data.messages)) {
              for (const msg of data.messages) {
                await handleSignalMessage(msg);
              }
            }
            if (data.live && !webrtcConnected) {
              rejoinCounter += 1;
              if (rejoinCounter === 4 && !fallbackTimer) startFallbackRelay();
              if (rejoinCounter % 10 === 0) joinBroadcaster();
            }
          }
        } catch {}
      }
      if (!destroyed) {
        // Low request rate (1.2s during handshake, 8s once connected) -> 100% CSF-safe!
        const nextDelay = webrtcConnected ? 8000 : 1200;
        pollTimer = setTimeout(pollLoop, nextDelay);
      }
    }

    joinBroadcaster().then(() => {
      if (!destroyed) pollLoop();
    });

    return {
      camId,
      destroy() {
        destroyed = true;
        clearTimeout(pollTimer);
        stopFallbackRelay();
        closePeer();
        if (videoEl) {
          videoEl.srcObject = null;
        }
        fetch('/api/webrtc/signal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cam: activeCam, from: 'viewer', viewerId, type: 'viewer_leave' })
        }).catch(() => {});
      }
    };
  }

  return { create };
})();
