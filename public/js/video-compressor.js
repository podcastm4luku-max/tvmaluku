/* TV Maluku Online — Client-Side Hardware GPU Video Compressor (WebCodecs + MP4Box + Mp4Muxer)
 * Mengecilkan ukuran file video (mis. 1080p 30–140 MB -> 720p HD 3–18 MB) secara cepat di browser
 * sebelum diunggah ke server agar upload cepat di jaringan Indonesia sambil menjaga gambar tetap tajam.
 */
(() => {
  const PRESETS = {
    hd720: {
      id: 'hd720',
      label: '720p HD (Cepat & Jernih)',
      maxShortSide: 720,
      maxLongSide: 1280,
      bitrate: 1_250_000,
      maxFps: 30
    },
    sd540: {
      id: 'sd540',
      label: '540p Jernih (Super Cepat)',
      maxShortSide: 540,
      maxLongSide: 960,
      bitrate: 800_000,
      maxFps: 30
    },
    original: {
      id: 'original',
      label: 'Asli (Tanpa Kompres)',
      maxShortSide: 0,
      maxLongSide: 0,
      bitrate: 0,
      maxFps: 60
    }
  };

  function evenDim(n) {
    const v = Math.max(2, Math.round(n));
    return v % 2 === 0 ? v : v - 1;
  }

  function extractVideoDescription(mp4boxfile, trackId) {
    try {
      const trak = mp4boxfile.getTrackById(trackId);
      const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
      for (const entry of entries) {
        const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
        if (box) {
          const stream = new window.MP4Box.DataStream(undefined, 0, window.MP4Box.DataStream.BIG_ENDIAN);
          box.write(stream);
          const len = stream.position > 8 ? stream.position - 8 : Math.max(0, stream.buffer.byteLength - 8);
          return new Uint8Array(stream.buffer, 8, len);
        }
      }
    } catch {}
    return undefined;
  }

  function getTrackRotation(mp4boxfile, trackId) {
    try {
      const trak = mp4boxfile.getTrackById(trackId);
      const m = trak?.tkhd?.matrix;
      if (!m || m.length < 6) return 0;
      // Fixed-point 16.16 matrix [a, b, u, c, d, v, ...]
      const a = m[0] / 65536;
      const b = m[1] / 65536;
      const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
      return ((deg % 360) + 360) % 360;
    } catch {
      return 0;
    }
  }

  function computeTargetSize(srcW, srcH, rotation, preset) {
    const rotated = rotation === 90 || rotation === 270;
    const dispW = rotated ? srcH : srcW;
    const dispH = rotated ? srcW : srcH;
    const isLandscape = dispW >= dispH;
    const maxW = isLandscape ? preset.maxLongSide : preset.maxShortSide;
    const maxH = isLandscape ? preset.maxShortSide : preset.maxLongSide;

    const scale = Math.min(1, maxW / dispW, maxH / dispH);
    const outW = evenDim(dispW * scale);
    const outH = evenDim(dispH * scale);
    return { outW, outH, dispW, dispH, rotation };
  }

  async function pickSupportedAvcCodec(width, height, bitrate, framerate) {
    // Try H.264 Main Profile first (crisper quality per bit), then Baseline
    const candidates = ['avc1.4d001f', 'avc1.4d0028', 'avc1.64001f', 'avc1.42001f', 'avc1.42e01e'];
    for (const codec of candidates) {
      for (const accel of ['prefer-hardware', 'no-preference']) {
        try {
          const cfg = {
            codec,
            width,
            height,
            bitrate,
            framerate,
            hardwareAcceleration: accel,
            bitrateMode: 'variable',
            latencyMode: 'quality'
          };
          const support = await window.VideoEncoder.isConfigSupported(cfg);
          if (support && support.supported) {
            return support.config || cfg;
          }
        } catch {}
      }
    }
    return null;
  }

  function parseMp4File(arrayBuffer) {
    return new Promise((resolve, reject) => {
      const mp4boxfile = window.MP4Box.createFile();
      let resolved = false;
      const videoSamples = [];
      const audioSamples = [];
      let videoTrack = null;
      let audioTrack = null;
      let infoRef = null;

      const finish = () => {
        if (resolved) return;
        resolved = true;
        resolve({ mp4boxfile, info: infoRef, videoTrack, audioTrack, videoSamples, audioSamples });
      };

      mp4boxfile.onError = (e) => {
        if (!resolved) {
          resolved = true;
          reject(new Error(String(e || 'MP4 parse error')));
        }
      };

      mp4boxfile.onReady = (info) => {
        infoRef = info;
        videoTrack = (info.videoTracks && info.videoTracks[0]) || null;
        audioTrack = (info.audioTracks && info.audioTracks[0]) || null;
        if (!videoTrack) {
          finish();
          return;
        }
        mp4boxfile.setExtractionOptions(videoTrack.id, 'video', { nbSamples: 100000 });
        if (audioTrack) {
          mp4boxfile.setExtractionOptions(audioTrack.id, 'audio', { nbSamples: 200000 });
        }
        mp4boxfile.start();
      };

      mp4boxfile.onSamples = (id, user, samples) => {
        if (user === 'video') {
          for (let i = 0; i < samples.length; i++) videoSamples.push(samples[i]);
        } else if (user === 'audio') {
          for (let i = 0; i < samples.length; i++) audioSamples.push(samples[i]);
        }
      };

      // Feed buffer in 16MB slices so MP4Box stays fast & responsive
      const buf = arrayBuffer;
      buf.fileStart = 0;
      try {
        mp4boxfile.appendBuffer(buf);
        mp4boxfile.flush();
        setTimeout(finish, 30);
      } catch (err) {
        if (!resolved) {
          resolved = true;
          reject(err);
        }
      }
    });
  }

  async function compressWithWebCodecs(file, preset, onProgress) {
    if (
      typeof window.VideoDecoder === 'undefined' ||
      typeof window.VideoEncoder === 'undefined' ||
      typeof window.EncodedVideoChunk === 'undefined' ||
      !window.MP4Box ||
      !window.Mp4Muxer
    ) {
      return null;
    }

    const report = (pct, msg) => {
      if (onProgress) onProgress(Math.max(0, Math.min(100, Math.round(pct))), msg);
    };

    report(2, `Membaca video (${(file.size / (1024 * 1024)).toFixed(1)} MB)...`);
    const ab = await file.arrayBuffer();
    report(6, 'Menganalisis track video & audio...');

    const parsed = await parseMp4File(ab);
    const { mp4boxfile, videoTrack, audioTrack, videoSamples, audioSamples } = parsed;
    if (!videoTrack || !videoSamples.length) return null;

    const srcW = videoTrack.video?.width || videoTrack.track_width || 1280;
    const srcH = videoTrack.video?.height || videoTrack.track_height || 720;
    const durationSec = Math.max(0.5, (videoTrack.duration || 1) / (videoTrack.timescale || 1));
    const srcFps = Math.max(15, Math.min(60, Math.round(videoSamples.length / durationSec) || 30));
    const targetFps = Math.min(srcFps, preset.maxFps || 30);

    // If video already has low bitrate (< target * 1.15) AND already <= target resolution, skip!
    const currentBitrate = (file.size * 8) / durationSec;
    const rotation = getTrackRotation(mp4boxfile, videoTrack.id);
    const { outW, outH } = computeTargetSize(srcW, srcH, rotation, preset);
    if (outW >= srcW && outH >= srcH && currentBitrate <= preset.bitrate * 1.15) {
      return null;
    }

    const description = extractVideoDescription(mp4boxfile, videoTrack.id);
    const decConfig = {
      codec: videoTrack.codec,
      codedWidth: srcW,
      codedHeight: srcH,
      hardwareAcceleration: 'prefer-hardware'
    };
    if (description) decConfig.description = description;

    let decSupport = null;
    try {
      decSupport = await window.VideoDecoder.isConfigSupported(decConfig);
    } catch {}
    if (!decSupport || !decSupport.supported) {
      delete decConfig.hardwareAcceleration;
      decSupport = await window.VideoDecoder.isConfigSupported(decConfig).catch(() => null);
      if (!decSupport || !decSupport.supported) return null;
    }

    const encConfig = await pickSupportedAvcCodec(outW, outH, preset.bitrate, targetFps);
    if (!encConfig) return null;

    // Check if audio track is AAC-compatible for lossless zero-cost pass-through
    const audioCodecStr = String(audioTrack?.codec || '').toLowerCase();
    const canCopyAac = Boolean(
      audioTrack &&
      audioSamples.length > 0 &&
      (audioCodecStr.startsWith('mp4a.40') || audioCodecStr === 'mp4a')
    );

    const target = new window.Mp4Muxer.ArrayBufferTarget();
    const muxerOpts = {
      target,
      video: {
        codec: 'avc',
        width: outW,
        height: outH
      },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'cross-track-offset'
    };
    if (canCopyAac) {
      muxerOpts.audio = {
        codec: 'aac',
        numberOfChannels: audioTrack.audio?.channel_count || 2,
        sampleRate: audioTrack.audio?.sample_rate || 48000
      };
    }

    const muxer = new window.Mp4Muxer.Muxer(muxerOpts);

    // Prepare scaling canvas
    let canvas;
    let ctx;
    if (typeof window.OffscreenCanvas !== 'undefined') {
      canvas = new window.OffscreenCanvas(outW, outH);
      ctx = canvas.getContext('2d', { alpha: false });
    } else {
      canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      ctx = canvas.getContext('2d', { alpha: false });
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    let fatalError = null;
    let encodedCount = 0;
    let decodedCount = 0;
    let lastEncodedTs = -1;
    const minFrameGapUs = srcFps > targetFps + 4 ? Math.floor(1_000_000 / (targetFps + 1)) : 0;
    const keyframeInterval = Math.max(24, targetFps * 2);

    const encoder = new window.VideoEncoder({
      output: (chunk, meta) => {
        try {
          muxer.addVideoChunk(chunk, meta);
        } catch (err) {
          fatalError = err;
        }
      },
      error: (err) => {
        fatalError = err;
      }
    });
    encoder.configure(encConfig);

    const decoder = new window.VideoDecoder({
      output: (frame) => {
        decodedCount++;
        try {
          const ts = frame.timestamp;
          if (minFrameGapUs > 0 && lastEncodedTs >= 0 && ts - lastEncodedTs < minFrameGapUs) {
            frame.close();
            return;
          }
          lastEncodedTs = ts;

          // Draw frame onto target canvas (handling phone rotation cleanly!)
          ctx.save();
          if (rotation === 90) {
            ctx.translate(outW, 0);
            ctx.rotate(Math.PI / 2);
            ctx.drawImage(frame, 0, 0, outH, outW);
          } else if (rotation === 180) {
            ctx.translate(outW, outH);
            ctx.rotate(Math.PI);
            ctx.drawImage(frame, 0, 0, outW, outH);
          } else if (rotation === 270) {
            ctx.translate(0, outH);
            ctx.rotate(-Math.PI / 2);
            ctx.drawImage(frame, 0, 0, outH, outW);
          } else {
            ctx.drawImage(frame, 0, 0, outW, outH);
          }
          ctx.restore();

          const outFrame = new window.VideoFrame(canvas, {
            timestamp: ts,
            duration: frame.duration || Math.round(1_000_000 / targetFps)
          });
          frame.close();

          const isKey = encodedCount % keyframeInterval === 0;
          encodedCount++;
          encoder.encode(outFrame, { keyFrame: isKey });
          outFrame.close();
        } catch (err) {
          try { frame.close(); } catch {}
          fatalError = err;
        }
      },
      error: (err) => {
        fatalError = err;
      }
    });
    decoder.configure(decSupport.config || decConfig);

    const totalFrames = videoSamples.length;
    const vTimescale = videoTrack.timescale || 1000;
    const waitTick = () => new Promise((r) => setTimeout(r, 4));

    for (let i = 0; i < totalFrames; i++) {
      if (fatalError) break;
      const s = videoSamples[i];
      const tsUs = Math.max(0, Math.round((s.cts * 1_000_000) / vTimescale));
      const durUs = Math.max(1, Math.round((s.duration * 1_000_000) / vTimescale));
      const chunk = new window.EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: tsUs,
        duration: durUs,
        data: s.data
      });
      decoder.decode(chunk);

      // Backpressure so GPU/RAM stays smooth and UI stays responsive
      while (!fatalError && (decoder.decodeQueueSize > 8 || encoder.encodeQueueSize > 8)) {
        await waitTick();
      }
      if (i % 15 === 0 || i === totalFrames - 1) {
        const pct = 8 + (decodedCount / totalFrames) * 82;
        report(pct, `⚡ Mengecilkan video (${outW}×${outH}): ${Math.round((decodedCount / totalFrames) * 100)}%`);
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    if (!fatalError) {
      await decoder.flush();
      await encoder.flush();
    }
    try { decoder.close(); } catch {}
    try { encoder.close(); } catch {}

    if (fatalError || encodedCount < 2) {
      throw fatalError || new Error('Kompresi video gagal');
    }

    // Direct zero-cost AAC audio pass-through (100% original audio clarity!)
    if (canCopyAac) {
      report(93, 'Menggabungkan audio asli...');
      const aTimescale = audioTrack.timescale || 48000;
      for (let i = 0; i < audioSamples.length; i++) {
        const as = audioSamples[i];
        const tsUs = Math.max(0, Math.round((as.cts * 1_000_000) / aTimescale));
        const durUs = Math.max(1, Math.round((as.duration * 1_000_000) / aTimescale));
        const data = as.data instanceof Uint8Array ? as.data : new Uint8Array(as.data);
        muxer.addAudioChunkRaw(data, 'key', tsUs, durUs);
      }
    }

    report(97, 'Menyusun file MP4 siap streaming...');
    muxer.finalize();

    const outBuf = target.buffer;
    if (!outBuf || outBuf.byteLength < 4096) return null;

    const baseName = file.name.replace(/\.[^.]+$/, '');
    const outFile = new File([outBuf], `${baseName}_${outH}p.mp4`, { type: 'video/mp4' });
    report(100, `✓ Ukuran diperkecil (${outW}×${outH})`);
    return {
      file: outFile,
      compressed: true,
      originalSize: file.size,
      compressedSize: outFile.size,
      width: outW,
      height: outH
    };
  }

  async function compressVideoFile(file, opts = {}, onProgress) {
    const presetId = opts.preset || 'hd720';
    const preset = PRESETS[presetId] || PRESETS.hd720;

    if (!file || presetId === 'original') {
      return { file, compressed: false, originalSize: file?.size || 0, compressedSize: file?.size || 0 };
    }
    // Skip already tiny files (<= 3.5 MB) or massive broadcast archives (> 450 MB)
    if (file.size <= 3.5 * 1024 * 1024 || file.size > 450 * 1024 * 1024) {
      return { file, compressed: false, originalSize: file.size, compressedSize: file.size };
    }

    const isMp4Like = /\.(mp4|m4v|mov)$/i.test(file.name) || /mp4|quicktime/i.test(file.type || '');
    if (!isMp4Like) {
      return { file, compressed: false, originalSize: file.size, compressedSize: file.size };
    }

    try {
      const res = await compressWithWebCodecs(file, preset, onProgress);
      if (res && res.file && res.file.size > 4096 && res.file.size < file.size * 0.92) {
        return res;
      }
    } catch (err) {
      console.warn('[VideoCompressor] Fallback ke file asli:', err?.message || err);
    }
    return { file, compressed: false, originalSize: file.size, compressedSize: file.size };
  }

  window.TVMalukuVideoCompressor = {
    PRESETS,
    compressVideoFile
  };
})();
