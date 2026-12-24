// Shared WebRTC 30fps HD Broadcast Viewer (for Homepage, Full-Screen /live TV, and Admin Preview)
window.TvWebRtcViewer = (() => {
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  function create(camId, videoEl, opts = {}) {
    const viewerId = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    let pc = null;
    let es = null;
    let destroyed = false;
    let reconnectTimer = null;

    function closePeer() {
      if (pc) {
        try { pc.close(); } catch {}
        pc = null;
      }
    }

    function connect() {
      if (destroyed) return;
      if (es) {
        try { es.close(); } catch {}
        es = null;
      }
      closePeer();

      const url = `/api/webrtc/events?role=viewer&cam=${encodeURIComponent(camId)}&viewerId=${encodeURIComponent(viewerId)}`;
      es = new EventSource(url);

      es.onmessage = async (ev) => {
        if (destroyed) return;
        let msg = null;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (!msg || msg.type === 'ping') return;

        if (msg.type === 'offer' && msg.sdp) {
          closePeer();
          pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 4 });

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
              opts.onStream?.(stream);
            }
          };

          pc.onicecandidate = (iceEv) => {
            if (iceEv.candidate && !destroyed) {
              fetch('/api/webrtc/signal', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  cam: camId,
                  from: 'viewer',
                  viewerId,
                  type: 'ice',
                  candidate: iceEv.candidate
                })
              }).catch(() => {});
            }
          };

          pc.oniceconnectionstatechange = () => {
            if (!pc || destroyed) return;
            const st = pc.iceConnectionState;
            if (st === 'failed' || st === 'disconnected') {
              clearTimeout(reconnectTimer);
              reconnectTimer = setTimeout(connect, 2500);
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
                cam: camId,
                from: 'viewer',
                viewerId,
                type: 'answer',
                sdp: pc.localDescription
              })
            });
          } catch (err) {
            console.warn('WebRTC viewer answer error:', err);
          }
        } else if (msg.type === 'ice' && msg.candidate && pc) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
          } catch {}
        } else if (msg.type === 'broadcaster_offline') {
          closePeer();
          videoEl.srcObject = null;
          opts.onOffline?.();
        }
      };

      es.onerror = () => {
        if (destroyed) return;
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connect, 3000);
      };
    }

    connect();

    return {
      camId,
      destroy() {
        destroyed = true;
        clearTimeout(reconnectTimer);
        if (es) {
          try { es.close(); } catch {}
          es = null;
        }
        closePeer();
        if (videoEl) {
          videoEl.srcObject = null;
        }
      }
    };
  }

  return { create };
})();
