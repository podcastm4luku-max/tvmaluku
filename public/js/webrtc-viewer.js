// Shared WebRTC 30fps HD Broadcast Viewer
// Ultra-resilient for weak networks: Zero grey/black screen, instant crisp HD fallback, auto stall-recovery, CSF-safe!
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
    let videoFrameReady = false;
    let fallbackImg = null;
    let fallbackTimer = null;
    let fallbackDelayTimer = null;
    let fallbackLoading = false;
    let stallWatchTimer = null;
    let lastVideoTime = -1;
    let stalledTicks = 0;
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

    function stopStallWatch() {
      clearInterval(stallWatchTimer);
      stallWatchTimer = null;
      lastVideoTime = -1;
      stalledTicks = 0;
    }

    function closePeer() {
      clearTimeout(iceFlushTimer);
      stopStallWatch();
      iceQueue = [];
      if (pc) {
        try { pc.close(); } catch {}
        pc = null;
      }
      webrtcConnected = false;
      videoFrameReady = false;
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

    // Crisp HTTPS Live Frame Relay (ONLY revealed AFTER a real image has loaded — NEVER shows a grey/black box!)
    function startFallbackRelay() {
      if (destroyed || (webrtcConnected && videoFrameReady) || fallbackTimer || !videoEl || !videoEl.parentNode) return;
      const parent = videoEl.parentNode;
      if (getComputedStyle(parent).position === 'static') {
        parent.style.position = 'relative';
      }
      if (!fallbackImg) {
        fallbackImg = document.createElement('img');
        fallbackImg.className = 'webrtc-relay-frame';
        fallbackImg.alt = 'Siaran Langsung TV Maluku Online';
        fallbackImg.hidden = true; // Stay hidden until actual JPEG frame is loaded!
        fallbackImg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:2;background:transparent;pointer-events:none;';
        parent.appendChild(fallbackImg);
      }

      let firstFrameShown = false;
      const pullFrame = () => {
        if (destroyed || (webrtcConnected && videoFrameReady) || fallbackLoading || !fallbackImg || document.hidden) return;
        fallbackLoading = true;
        const loader = new Image();
        const url = `/api/camera/snapshot.jpg?cam=${encodeURIComponent(activeCam)}&t=${Date.now()}`;
        const loadTimeout = setTimeout(() => { fallbackLoading = false; }, 6000);
        loader.onload = () => {
          clearTimeout(loadTimeout);
          fallbackLoading = false;
          if (destroyed || (webrtcConnected && videoFrameReady) || !fallbackImg) return;
          if (loader.naturalWidth > 0 && loader.naturalHeight > 0) {
            fallbackImg.src = url;
            fallbackImg.hidden = false;
            if (!firstFrameShown) {
              firstFrameShown = true;
              opts.onStream?.(null);
            }
          }
        };
        loader.onerror = () => {
          clearTimeout(loadTimeout);
          fallbackLoading = false;
        };
        loader.src = url;
      };

      pullFrame();
      // Gentle 2s interval (keeps last sharp frame visible if network drops, 100% CSF-safe!)
      fallbackTimer = setInterval(pullFrame, 2000);
    }

    function revealVideoWhenDecoded(stream) {
      if (destroyed || !videoEl) return;
      const onRealFrame = () => {
        if (destroyed || !videoEl || videoEl.srcObject !== stream) return;
        if (videoEl.videoWidth > 0 && videoEl.readyState >= 2) {
          videoFrameReady = true;
          webrtcConnected = true;
          stopFallbackRelay();
          opts.onStream?.(stream);
          startStallWatch(stream);
        }
      };

      videoEl.onloadeddata = onRealFrame;
      videoEl.onplaying = onRealFrame;
      if (videoEl.videoWidth > 0 && videoEl.readyState >= 2) {
        onRealFrame();
      } else {
        // While waiting for first decoded WebRTC frame on poor network, show crisp HD frame immediately!
        startFallbackRelay();
      }
    }

    // Watch for WebRTC video freezes on poor internet -> seamlessly hold sharp HD frames until WebRTC recovers!
    function startStallWatch(stream) {
      stopStallWatch();
      stallWatchTimer = setInterval(() => {
        if (destroyed || !videoEl || videoEl.srcObject !== stream || document.hidden) return;
        const cur = videoEl.currentTime;
        if (videoEl.readyState < 2 || videoEl.videoWidth === 0 || (lastVideoTime >= 0 && Math.abs(cur - lastVideoTime) < 0.01)) {
          stalledTicks += 1;
          if (stalledTicks >= 2) {
            videoFrameReady = false;
            startFallbackRelay();
          }
        } else {
          stalledTicks = 0;
          if (!videoFrameReady) {
            videoFrameReady = true;
            stopFallbackRelay();
            opts.onStream?.(stream);
          }
        }
        lastVideoTime = cur;
      }, 2000);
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
            videoEl.srcObject = stream;
            videoEl.playsInline = true;
            if (opts.muted !== undefined) videoEl.muted = opts.muted;
            videoEl.play().catch(() => {
              videoEl.muted = true;
              videoEl.play().catch(() => {});
            });
            revealVideoWhenDecoded(stream);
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
          if (st === 'failed' || st === 'disconnected') {
            webrtcConnected = false;
            videoFrameReady = false;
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
        // Start crisp HD fallback quickly if WebRTC takes >2s on weak network (zero grey/black screen!)
        clearTimeout(fallbackDelayTimer);
        fallbackDelayTimer = setTimeout(() => {
          if (!destroyed && !(webrtcConnected && videoFrameReady)) startFallbackRelay();
        }, data.live ? 1800 : 3500);
      } catch {
        // Even on network blip, display crisp snapshot so player never stays blank
        startFallbackRelay();
      }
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
            if (data.live && !(webrtcConnected && videoFrameReady)) {
              rejoinCounter += 1;
              if (rejoinCounter === 2 && !fallbackTimer) startFallbackRelay();
              if (rejoinCounter % 10 === 0) joinBroadcaster();
            }
          }
        } catch {}
      }
      if (!destroyed) {
        const nextDelay = (webrtcConnected && videoFrameReady) ? 8000 : 1500;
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
          videoEl.onloadeddata = null;
          videoEl.onplaying = null;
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
