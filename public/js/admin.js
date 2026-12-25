(() => {
  const state = {
    admin: null,
    regions: [],
    news: [],
    schedules: [],
    vod: [],
    users: []
  };

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let toastTimer = null;
  function showToast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.style.borderLeftColor = isError ? '#ef4444' : '#10b981';
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
  }

  async function api(url, opts = {}) {
    const headers = opts.body instanceof FormData ? {} : { 'Content-Type': 'application/json' };
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers,
      ...opts
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !url.includes('/auth/login')) {
      showLogin();
      throw new Error(data.error || 'Sesi berakhir');
    }
    if (!res.ok) throw new Error(data.error || 'Permintaan gagal');
    return data;
  }

  async function uploadImageFile(file, silent = false) {
    const fd = new FormData();
    fd.append('image', file);
    const data = await api('/api/admin/upload', { method: 'POST', body: fd });
    if (!silent) showToast('Gambar berhasil diunggah!');
    return data.url;
  }

  function showLogin() {
    $('#loginScreen').hidden = false;
    $('#adminShell').hidden = true;
  }

  function showApp(admin) {
    state.admin = admin;
    $('#loginScreen').hidden = true;
    $('#adminShell').hidden = false;
    $('#adminUserBadge').textContent = `${admin.full_name} (${admin.role})`;
    switchTab('overview');
    loadRegionsCache();
    startSecurityMonitor();
  }

  async function checkSession() {
    try {
      const data = await api('/api/auth/me');
      showApp(data.admin);
    } catch {
      showLogin();
    }
  }

  async function loadRegionsCache() {
    try {
      state.regions = await api('/api/admin/regions');
    } catch {}
  }

  // TAB SWITCHING
  const TAB_TITLES = {
    overview: 'Dashboard Overview',
    playout: 'Playout Client — Channel 1 Automation',
    'broadcast-io': 'vMix / OBS Input & Output Live (YouTube / Facebook)',
    live: 'Kontrol Live Streaming TV',
    news: 'Kelola Berita Terbaru & Populer',
    schedules: 'Sedang Tayang / Jadwal Hari Ini',
    vod: 'Video On Demand / Program Unggulan',
    radio: 'Live Radio & Podcast',
    regions: 'Regional Maluku',
    security: 'Keamanan Berlapis & Deteksi Serangan (Anti-Hack)',
    users: 'Manajemen Akun Admin',
    database: 'SQLite Database Explorer & Backup',
    settings: 'Pengaturan Umum Website'
  };

  let playoutPollTimer = null;
  let cameraPollTimer = null;
  const selectedPlayoutMediaIds = new Set();

  function updatePlayoutMediaSelectionUi() {
    const mediaList = state.playoutMedia || [];
    const total = mediaList.length;
    const count = selectedPlayoutMediaIds.size;
    const selAll = $('#poMediaSelectAll');
    const delSelBtn = $('#poBulkDelSelectedBtn');
    const delAllBtn = $('#poBulkDelAllBtn');
    if (selAll) {
      selAll.checked = total > 0 && count === total;
      selAll.indeterminate = count > 0 && count < total;
      selAll.disabled = total === 0;
    }
    if (delSelBtn) {
      delSelBtn.textContent = `🗑 Hapus Terpilih (${count})`;
      delSelBtn.disabled = count === 0;
    }
    if (delAllBtn) {
      delAllBtn.disabled = total === 0;
    }
  }

  function switchTab(tab) {
    $$('.sb-link').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
    $('#pageTitle').textContent = TAB_TITLES[tab] || 'Dashboard';
    $('#adminSidebar').classList.remove('open');

    clearInterval(playoutPollTimer);
    clearInterval(cameraPollTimer);
    playoutPollTimer = null;
    cameraPollTimer = null;
    if (tab !== 'broadcast-io') stopBioVmixMobilePreview();

    if (tab === 'overview') {
      loadOverview();
      playoutPollTimer = setInterval(() => { if (!document.hidden) loadOverview(true); }, 8000);
    }
    if (tab === 'playout') {
      loadPlayout();
      loadCameraBoxInfo();
      playoutPollTimer = setInterval(() => {
        if (!document.hidden) loadPlayout(true);
      }, 3500);
      cameraPollTimer = setInterval(() => {
        if (!document.hidden) loadCameraBoxInfo();
      }, 6500);
    }
    if (tab === 'broadcast-io') {
      loadBroadcastIo();
      playoutPollTimer = setInterval(() => { if (!document.hidden) loadBroadcastIo(true); }, 4500);
    }
    if (tab === 'live') loadLive();
    if (tab === 'news') loadNews();
    if (tab === 'schedules') loadSchedules();
    if (tab === 'vod') loadVod();
    if (tab === 'radio') loadRadio();
    if (tab === 'regions') loadRegions();
    if (tab === 'security') {
      loadSecurityCenter();
      playoutPollTimer = setInterval(() => { if (!document.hidden) loadSecurityCenter(true); }, 8000);
    }
    if (tab === 'users') loadUsers();
    if (tab === 'database') loadDatabaseInfo();
    if (tab === 'settings') loadSettings();
  }

  // PLAYOUT CLIENT (CHANNEL 1)
  function fmtSec(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  let playoutFetchInFlight = false;
  let playoutConsecutiveFails = 0;

  async function loadPlayout(silent = false) {
    if (silent && playoutFetchInFlight) return;
    playoutFetchInFlight = true;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const data = await api('/api/admin/playout', { signal: ctrl.signal });
      playoutConsecutiveFails = 0;
      renderPlayout(data);
    } catch (err) {
      playoutConsecutiveFails += 1;
      if (silent) {
        if (playoutConsecutiveFails >= 2) {
          const linkEl = $('#poLinkStatus');
          if (linkEl) {
            linkEl.textContent = 'Reconnecting...';
            linkEl.style.color = '#fb923c';
          }
        }
      } else {
        showToast(err.message, true);
      }
    } finally {
      clearTimeout(timer);
      playoutFetchInFlight = false;
    }
  }

  function renderPlayout(data) {
    const st = data.state || {};
    const statusLabel = st.status === 'PLAYING' ? 'PLAY' : st.status === 'PAUSED' ? 'PAUSE' : 'STOP';
    $('#poChannelTitle').textContent = `[${st.channel_name || 'Channel 1'} - ${statusLabel}]`;
    $('#poDigitalClock').textContent = data.serverWitClock || '00.00.00';
    const standby = data.standby || { enabled: false, image_url: '/images/studio-live.jpg', title: 'STANDBY — SIARAN SEGERA DIMULAI', subtitle: 'TV Maluku Online • Televisi Terpercaya Maluku' };
    state.playoutStandby = standby;
    if (standby.enabled) {
      $('#poLinkStatus').textContent = 'STANDBY FOTO AKTIF';
      $('#poLinkStatus').style.color = '#fbbf24';
    } else {
      $('#poLinkStatus').textContent = st.is_enabled ? 'Link OK • ON AIR' : 'Link Standby';
      $('#poLinkStatus').style.color = st.is_enabled ? '#4ade80' : '#fbbf24';
    }

    if ($('#poStandbyBtn') && $('#poStandbyLabel')) {
      $('#poStandbyLabel').textContent = standby.enabled ? 'ON' : 'OFF';
      $('#poStandbyBtn').classList.toggle('active', !!standby.enabled);
      $('#poStandbyBtn').style.background = standby.enabled ? '#d97706' : '';
      $('#poStandbyBtn').style.borderColor = standby.enabled ? '#fbbf24' : '';
    }
    syncStandbyInlineUi(standby);

    $('#poSyncLabel').textContent = st.is_enabled ? 'ON' : 'OFF';
    $('#poToggleSync').classList.toggle('active', !!st.is_enabled);
    $('#poLoopLabel').textContent = st.loop_playlist ? 'ON' : 'OFF';
    $('#poToggleLoop').classList.toggle('active', !!st.loop_playlist);
    if ($('#poAutoLiveLabel') && data.autoLiveTerkini !== undefined) {
      $('#poAutoLiveLabel').textContent = data.autoLiveTerkini ? 'ON' : 'OFF';
      $('#poToggleAutoLive').classList.toggle('active', !!data.autoLiveTerkini);
    }

    state.playoutItems = data.items || [];
    state.playoutMedia = data.mediaLibrary || [];

    const cur = data.currentItem;
    $('#poNowPlayingName').textContent = standby.enabled
      ? `🖼 MODE STANDBY FOTO — ${standby.title}`
      : (cur ? `${cur.filename} — ${cur.title}` : 'Belum ada klip di Channel 1');
    $('#poCountdown').textContent = `-${fmtSec(data.remainingSec)}`;
    $('#poProgressFill').style.width = `${data.progressPct || 0}%`;

    const items = data.items || [];
    $('#poRundownBody').innerHTML = items.length
      ? items
          .map((it) => {
            const rt = it.runtime_status;
            const rowCls = rt === 'playing' ? 'row-playing' : rt === 'next' ? 'row-next' : rt === 'played' ? 'row-played' : '';
            const statusIcon =
              rt === 'playing'
                ? '<span class="po-arrow-pill">▶▶</span>'
                : rt === 'played'
                ? '<span class="po-check">✓</span>'
                : rt === 'next'
                ? '<span class="po-next-pill">NEXT</span>'
                : '•';
            return `
              <tr class="${rowCls}">
                <td class="po-status-cell">${statusIcon}</td>
                <td class="po-time-mono">${esc(it.scheduled_start || '--.--.--')}</td>
                <td><img class="po-thumb" src="${esc(it.thumbnail_url)}" alt="" /></td>
                <td>
                  <div><strong>${esc(it.filename)}</strong></div>
                  <div style="font-size:11.5px;opacity:0.85;">${esc(it.title)} • ${esc(it.category)}</div>
                </td>
                <td><code>${esc(it.media_type)}</code></td>
                <td class="po-time-mono">${fmtSec(it.duration_sec)}</td>
                <td>
                  <div class="btn-row" style="flex-wrap:nowrap;gap:4px;">
                    <button type="button" class="po-mini-btn" data-po-jump="${it.id}" title="Putar Sekarang">▶</button>
                    <button type="button" class="po-mini-btn" data-po-edit="${it.id}" title="Edit Klip">✎</button>
                    <button type="button" class="po-mini-btn" data-po-insert="${it.id}" title="Sisipkan File / Siaran Terkini tepat di bawah baris ini" style="background:#0f766e;color:#fff;border-color:#0f766e;">+</button>
                    <button type="button" class="po-mini-btn" data-po-move="${it.id}:up" title="Naikkan">↑</button>
                    <button type="button" class="po-mini-btn" data-po-move="${it.id}:down" title="Turunkan">↓</button>
                    <button type="button" class="po-mini-btn danger" data-po-del="${it.id}" title="Hapus">✕</button>
                  </div>
                </td>
              </tr>`;
          })
          .join('')
      : '<tr><td colspan="7" style="text-align:center;padding:24px;color:#64748b;">Playlist Channel 1 kosong. Tambahkan klip dari Media Library di bawah.</td></tr>';

    $$('[data-po-jump]').forEach((b) =>
      b.addEventListener('click', () => sendPlayoutControl('jump', Number(b.dataset.poJump)))
    );
    $$('[data-po-edit]').forEach((b) =>
      b.addEventListener('click', () => openPlayoutEditModal('item', Number(b.dataset.poEdit)))
    );
    $$('[data-po-insert]').forEach((b) =>
      b.addEventListener('click', () => openPlayoutInsertModal(Number(b.dataset.poInsert)))
    );
    $$('[data-po-move]').forEach((b) =>
      b.addEventListener('click', async () => {
        const [id, direction] = b.dataset.poMove.split(':');
        await api(`/api/admin/playout/items/${id}/move`, {
          method: 'POST',
          body: JSON.stringify({ direction })
        });
        loadPlayout();
      })
    );
    $$('[data-po-del]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm('Hapus klip ini dari rundown Channel 1?')) return;
        await api(`/api/admin/playout/items/${b.dataset.poDel}`, { method: 'DELETE' });
        showToast('Klip dihapus dari Channel 1.');
        loadPlayout();
      })
    );

    const mediaList = data.mediaLibrary || [];
    const validIds = new Set(mediaList.map((m) => m.id));
    for (const sid of Array.from(selectedPlayoutMediaIds)) {
      if (!validIds.has(sid)) selectedPlayoutMediaIds.delete(sid);
    }

    $('#poMediaBinBody').innerHTML = mediaList.length
      ? mediaList
          .map(
            (m) => `
      <tr>
        <td style="width:36px;text-align:center;">
          <input type="checkbox" class="po-media-chk" data-po-chk="${m.id}" ${selectedPlayoutMediaIds.has(m.id) ? 'checked' : ''} style="cursor:pointer;width:16px;height:16px;" />
        </td>
        <td>#${m.id}</td>
        <td><img class="po-thumb" src="${esc(m.thumbnail_url)}" alt="" /></td>
        <td><strong>${esc(m.filename)}</strong></td>
        <td>${esc(m.title)}</td>
        <td><code>${esc(m.media_type)}</code></td>
        <td class="po-time-mono">${fmtSec(m.duration_sec)}</td>
        <td>
          <div class="btn-row">
            <button type="button" class="btn-edit" data-po-enqueue="${m.id}">⬆ Tambah ke Ch 1</button>
            <button type="button" class="po-mini-btn" data-po-editmedia="${m.id}" title="Edit Klip">✎ Edit</button>
            <button type="button" class="btn-danger" data-po-delmedia="${m.id}">Hapus</button>
          </div>
        </td>
      </tr>`
          )
          .join('')
      : '<tr><td colspan="8" style="text-align:center;padding:20px;color:#64748b;">Belum ada klip di Media Library. Klik "+ Upload Video / Tambah Klip" untuk menambahkan.</td></tr>';

    $$('.po-media-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        const mid = Number(chk.dataset.poChk);
        if (chk.checked) selectedPlayoutMediaIds.add(mid);
        else selectedPlayoutMediaIds.delete(mid);
        updatePlayoutMediaSelectionUi();
      });
    });
    updatePlayoutMediaSelectionUi();

    $$('[data-po-enqueue]').forEach((b) =>
      b.addEventListener('click', async () => {
        await api('/api/admin/playout/items', {
          method: 'POST',
          body: JSON.stringify({ media_id: Number(b.dataset.poEnqueue) })
        });
        showToast('Klip ditambahkan ke rundown Channel 1!');
        loadPlayout();
      })
    );
    $$('[data-po-editmedia]').forEach((b) =>
      b.addEventListener('click', () => openPlayoutEditModal('media', Number(b.dataset.poEditmedia)))
    );
    $$('[data-po-delmedia]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm('Hapus klip ini dari Media Library?')) return;
        await api(`/api/admin/playout/media/${b.dataset.poDelmedia}`, { method: 'DELETE' });
        loadPlayout();
      })
    );
  }

  function openPlayoutEditModal(kind, id) {
    const list = kind === 'media' ? (state.playoutMedia || []) : (state.playoutItems || []);
    const item = list.find((x) => x.id === id);
    if (!item) return;

    const types = [
      ['mp4', 'Video MP4 / File Upload'],
      ['camera', 'Kamera HP Live (WebRTC HD / IP Cam)'],
      ['youtube', 'YouTube Video / Live URL'],
      ['hls', 'HLS Live Stream (.m3u8)'],
      ['studio', 'Mode Studio Visual']
    ];
    const typeOpts = types
      .map(([v, lbl]) => `<option value="${v}" ${item.media_type === v ? 'selected' : ''}>${lbl}</option>`)
      .join('');

    openCrudModal(
      kind === 'media' ? `Edit Klip Media #${item.id}` : `Edit Rundown Channel 1 #${item.id}`,
      `
      <div class="form-group">
        <label>Judul Program (Tampil di Jadwal &amp; Playout)</label>
        <input type="text" name="title" value="${esc(item.title)}" required />
      </div>
      <div class="form-grid">
        <div class="form-group"><label>Nama File</label><input type="text" name="filename" value="${esc(item.filename)}" required /></div>
        <div class="form-group"><label>Kategori</label><input type="text" name="category" value="${esc(item.category || 'Program TV')}" /></div>
      </div>
      <div class="form-grid">
        <div class="form-group"><label>Tipe Media</label><select name="media_type">${typeOpts}</select></div>
        <div class="form-group"><label>Durasi Tayang (detik)</label><input type="number" name="duration_sec" value="${esc(item.duration_sec || 30)}" min="5" required /></div>
      </div>
      <div class="form-group">
        <label>Upload Video MP4 / File Pengganti (Opsional)</label>
        <input type="file" id="poEditVideoFile" accept="video/*,.mp4,.webm,.mov,.mkv" />
        <div id="poEditUploadProg" style="display:none;margin-top:6px;">
          <div style="height:8px;background:#e2e8f0;border-radius:99px;overflow:hidden;">
            <div id="poEditUploadBar" style="height:100%;width:0%;background:#16a34a;transition:width 0.15s;"></div>
          </div>
          <small id="poEditUploadText" style="color:#0f766e;font-weight:600;">0%</small>
        </div>
      </div>
      <div class="form-group">
        <label>URL Video / Stream</label>
        <input type="text" name="media_url" id="poEditMediaUrl" value="${esc(item.media_url || '')}" />
      </div>
      <div class="form-group">
        <label>Thumbnail / Foto Tampilan</label>
        <div class="upload-inline">
          <input type="text" name="thumbnail_url" id="poEditThumb" value="${esc(item.thumbnail_url || '/images/studio-live.jpg')}" />
          <label class="btn-outline btn-upload">Upload<input type="file" accept="image/*" hidden data-upload-target="#poEditThumb" /></label>
        </div>
      </div>
      <button type="submit" class="btn-primary">Simpan Perubahan</button>
    `,
      async (fd) => {
        const payload = Object.fromEntries(fd.entries());
        const endpoint = kind === 'media' ? `/api/admin/playout/media/${item.id}` : `/api/admin/playout/items/${item.id}`;
        await api(endpoint, { method: 'PUT', body: JSON.stringify(payload) });
        showToast('Perubahan klip Playout berhasil disimpan!');
        closeCrudModal();
        loadPlayout();
      }
    );

    const editFileEl = $('#poEditVideoFile');
    if (editFileEl) {
      editFileEl.addEventListener('change', () => {
        const file = editFileEl.files?.[0];
        if (!file) return;
        uploadVideoToBox(file, '#poEditUploadProg', '#poEditUploadBar', '#poEditUploadText', (res) => {
          $('#poEditMediaUrl').value = res.url;
          const form = $('#crudModalForm');
          if (form?.media_type) form.media_type.value = 'mp4';
          if (form?.filename && res.filename) form.filename.value = res.filename;
          showToast('Video pengganti berhasil diunggah!');
        });
      });
    }
  }

  function uploadVideoToBox(file, wrapSel, barSel, txtSel, onDone, onFail, opts = {}) {
    const wrap = $(wrapSel);
    const bar = $(barSel);
    const txt = $(txtSel);
    const origMb = (file.size / (1024 * 1024)).toFixed(1);
    if (wrap) wrap.style.display = 'block';
    if (bar) {
      bar.style.width = '2%';
      bar.style.background = '#2563eb';
    }
    if (txt) txt.textContent = `⚡ Menyiapkan optimasi video (${origMb} MB)...`;

    uploadVideoWithProgress(
      file,
      (pct, loaded, total, meta) => {
        if (meta && meta.phase === 'compress') {
          if (bar) {
            bar.style.background = '#2563eb';
            bar.style.width = `${Math.max(3, pct)}%`;
          }
          if (txt) txt.textContent = meta.label || `⚡ Mengecilkan video: ${pct}%`;
        } else {
          const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
          const totalMb = (total / (1024 * 1024)).toFixed(1);
          const speedStr = meta?.speedMbps ? ` • ${meta.speedMbps}` : '';
          const savedTag = meta?.savedNote ? `${meta.savedNote} • ` : '';
          if (bar) {
            bar.style.background = '#16a34a';
            bar.style.width = `${Math.max(2, pct)}%`;
          }
          if (txt) txt.textContent = `${savedTag}Mengunggah: ${pct}% (${loadedMb} / ${totalMb} MB${speedStr})`;
        }
      },
      opts
    )
      .then((data) => {
        const finalMb = ((data.compressedSize || data.size || file.size) / (1024 * 1024)).toFixed(1);
        const savedPct = data.compressed && data.originalSize
          ? Math.max(1, Math.round((1 - data.compressedSize / data.originalSize) * 100))
          : 0;
        if (bar) {
          bar.style.background = '#16a34a';
          bar.style.width = '100%';
        }
        if (txt) {
          txt.textContent = savedPct > 0
            ? `✓ Selesai 100% — ${finalMb} MB (diperkecil ${savedPct}% dari ${origMb} MB • ${data.height || 720}p HD)`
            : `✓ Selesai 100% (${finalMb} MB) — ${data.filename || file.name}`;
        }
        if (onDone) onDone(data);
      })
      .catch((err) => {
        const msg = err?.message || 'Gagal mengunggah video.';
        if (bar) bar.style.background = '#dc2626';
        if (txt) txt.textContent = `✕ Gagal: ${msg}`;
        showToast(msg, true);
        if (onFail) onFail(msg);
      });
  }

  let sbInlineUserClosed = false;

  function syncStandbyInlineUi(sb) {
    if (!sb) return;
    const panel = $('#poStandbyInlinePanel');
    const img = $('#poSbInlineImg');
    const badge = $('#poSbInlineBadge');
    const titleEl = $('#poSbInlineTitle');
    const urlEl = $('#poSbInlineUrl');
    const audioUrlEl = $('#poSbInlineAudioUrl');
    const audioPlayer = $('#poSbInlineAudioPlayer');
    const volEl = $('#poSbInlineVolume');
    const volValEl = $('#poSbInlineVolVal');
    const toggleBtn = $('#poSbInlineToggleBtn');

    // Keep panel visible automatically whenever Standby is active (unless user explicitly closed it)
    if (panel && sb.enabled && !sbInlineUserClosed) {
      panel.hidden = false;
    }
    if (img && document.activeElement !== urlEl) {
      const wantSrc = sb.image_url || '/images/studio-live.jpg';
      if (!img.src.endsWith(wantSrc)) img.src = wantSrc;
    }
    if (urlEl && document.activeElement !== urlEl) {
      urlEl.value = sb.image_url || '/images/studio-live.jpg';
    }
    if (titleEl && document.activeElement !== titleEl) {
      titleEl.value = sb.title || 'STANDBY — SIARAN SEGERA DIMULAI';
    }
    if (audioUrlEl && document.activeElement !== audioUrlEl) {
      audioUrlEl.value = sb.audio_url || '';
    }
    if (volEl && document.activeElement !== volEl) {
      const v = sb.audio_volume !== undefined ? Number(sb.audio_volume) : 80;
      volEl.value = String(v);
      if (volValEl) volValEl.textContent = `${v}%`;
      if (audioPlayer) audioPlayer.volume = Math.max(0, Math.min(1, v / 100));
    }
    if (audioPlayer) {
      const wantAudio = (sb.audio_url || '').trim();
      if (wantAudio) {
        if (audioPlayer.dataset.src !== wantAudio) {
          audioPlayer.dataset.src = wantAudio;
          audioPlayer.src = wantAudio;
        }
        audioPlayer.hidden = false;
      } else {
        audioPlayer.pause();
        audioPlayer.hidden = true;
        audioPlayer.dataset.src = '';
      }
    }
    if (badge) {
      badge.textContent = sb.enabled ? (sb.audio_url ? '● STANDBY + MUSIK' : '● STANDBY ON AIR') : 'STANDBY OFF';
      badge.classList.toggle('live', !!sb.enabled);
    }
    if (toggleBtn) {
      if (sb.enabled) {
        toggleBtn.textContent = '🟢 Matikan Standby (Kembali ke Siaran)';
        toggleBtn.style.background = '#16a34a';
        toggleBtn.style.borderColor = '#16a34a';
      } else {
        toggleBtn.textContent = '🟡 Aktifkan Standby Foto Sekarang';
        toggleBtn.style.background = '#d97706';
        toggleBtn.style.borderColor = '#d97706';
      }
    }
  }

  async function saveStandbyInline(forceEnabled = null) {
    const cur = state.playoutStandby || { enabled: false };
    const enabled = forceEnabled !== null ? !!forceEnabled : !!cur.enabled;
    const image_url = ($('#poSbInlineUrl')?.value || '/images/studio-live.jpg').trim();
    const title = ($('#poSbInlineTitle')?.value || 'STANDBY — SIARAN SEGERA DIMULAI').trim();
    const audio_url = ($('#poSbInlineAudioUrl')?.value || '').trim();
    const audio_volume = Number($('#poSbInlineVolume')?.value || 80);
    try {
      const updated = await api('/api/admin/playout/standby', {
        method: 'PUT',
        body: JSON.stringify({
          enabled,
          image_url,
          title,
          subtitle: 'TV Maluku Online • Televisi Terpercaya Maluku',
          audio_url,
          audio_volume,
          audio_loop: true
        })
      });
      renderPlayout(updated);
      showToast(
        forceEnabled === true
          ? (audio_url ? 'Mode Standby Foto + Musik AKTIF di Website & TV Digital (/live)!' : 'Mode Standby Foto AKTIF di Halaman Utama & TV Digital (/live)!')
          : forceEnabled === false
          ? 'Mode Standby Foto dimatikan — kembali ke siaran langsung.'
          : 'Foto & Musik Standby berhasil disimpan!'
      );
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function openStandbyPhotoModal() {
    const panel = $('#poStandbyInlinePanel');
    if (!panel) return;
    panel.hidden = !panel.hidden;
    sbInlineUserClosed = panel.hidden;
    if (!panel.hidden && state.playoutStandby) {
      syncStandbyInlineUi(state.playoutStandby);
    }
  }

  function openPlayoutInsertModal(afterItemId) {
    const anchor = (state.playoutItems || []).find((x) => x.id === afterItemId);
    const mediaOpts = (state.playoutMedia || [])
      .map((m) => `<option value="${m.id}">${esc(m.title)} (${esc(m.media_type)} • ${fmtSec(m.duration_sec)})</option>`)
      .join('');

    openCrudModal(
      '➕ Sisipkan File / Siaran Terkini di Sela Siaran',
      `
      <div style="background:#f0fdfa;border:1px solid #99f6e4;border-radius:8px;padding:8px 10px;font-size:12px;color:#0f766e;margin-bottom:10px;">
        Posisi sisipan: <strong>Tepat setelah "${esc(anchor ? anchor.title : 'Baris Terpilih')}"</strong> (urutan rundown otomatis bergeser rapi)
      </div>
      <div class="form-group">
        <label>Pilih Cepat dari Media Library (atau isi file baru di bawah)</label>
        <select name="media_id" id="insMediaSelect">
          <option value="">— Buat / Upload File Baru atau Siaran Terkini —</option>
          ${mediaOpts}
        </select>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
        <button type="button" class="po-mini-btn" id="insPresetVmixBtn" style="background:#dc2626;color:#fff;border-color:#dc2626;">🔴 Isi Siaran Terkini (vMix Mobile HP)</button>
        <button type="button" class="po-mini-btn" id="insPresetPhotoBtn">🖼 Isi Slot Foto / Banner Jeda</button>
      </div>
      <div class="form-group">
        <label>Upload Video MP4 Langsung (Otomatis terisi)</label>
        <input type="file" id="insVideoFile" accept="video/*,.mp4,.webm,.mov,.mkv" />
        <div id="insUploadProg" style="display:none;margin-top:6px;">
          <div style="height:8px;background:#e2e8f0;border-radius:99px;overflow:hidden;">
            <div id="insUploadBar" style="height:100%;width:0%;background:#16a34a;transition:width 0.15s;"></div>
          </div>
          <small id="insUploadText" style="color:#0f766e;font-weight:600;">0%</small>
        </div>
      </div>
      <div class="form-group">
        <label>Judul Siaran / Program</label>
        <input type="text" name="title" id="insTitle" placeholder="Contoh: BREAKING NEWS — Laporan Langsung Ambon" required />
      </div>
      <div class="form-grid">
        <div class="form-group"><label>Nama File</label><input type="text" name="filename" id="insFilename" placeholder="siaran-terkini.mp4" /></div>
        <div class="form-group"><label>Kategori</label><input type="text" name="category" id="insCategory" value="Siaran Terkini" /></div>
      </div>
      <div class="form-grid">
        <div class="form-group">
          <label>Tipe Media</label>
          <select name="media_type" id="insMediaType">
            <option value="mp4">Video MP4 / Upload</option>
            <option value="camera">Siaran Terkini Kamera HP / vMix Mobile</option>
            <option value="youtube">YouTube Video / Live</option>
            <option value="hls">HLS Live (.m3u8)</option>
            <option value="studio">Foto / Banner Studio (Standby Jeda)</option>
          </select>
        </div>
        <div class="form-group"><label>Durasi Tayang (detik)</label><input type="number" name="duration_sec" id="insDuration" value="60" min="5" required /></div>
      </div>
      <div class="form-group">
        <label>URL Video / Live Stream (kosongkan jika tipe Foto Studio)</label>
        <input type="text" name="media_url" id="insMediaUrl" placeholder="/uploads/videos/... atau webrtc://vmix-hp atau YouTube URL" />
      </div>
      <div class="form-group">
        <label>Foto / Thumbnail</label>
        <div class="upload-inline">
          <input type="text" name="thumbnail_url" id="insThumb" value="/images/studio-live.jpg" />
          <label class="btn-outline btn-upload">Upload Foto<input type="file" accept="image/*" hidden data-upload-target="#insThumb" /></label>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;margin:8px 0 12px;">
        <label class="switch-label"><input type="checkbox" id="insPlayNow" /> <span>🔴 Langsung Tayangkan ON AIR Sekarang (potong siaran saat ini)</span></label>
        <label class="switch-label"><input type="checkbox" id="insSaveLib" checked /> <span>Simpan juga ke Media Library agar bisa dipakai lagi</span></label>
      </div>
      <button type="submit" class="btn-primary">➕ Sisipkan ke Rundown Channel 1</button>
    `,
      async (fd) => {
        const payload = {
          media_id: fd.get('media_id') ? Number(fd.get('media_id')) : null,
          title: (fd.get('title') || '').trim(),
          filename: (fd.get('filename') || fd.get('title') || 'sisipan.mp4').trim(),
          category: (fd.get('category') || 'Siaran Terkini').trim(),
          media_type: fd.get('media_type') || 'mp4',
          media_url: (fd.get('media_url') || '').trim(),
          thumbnail_url: (fd.get('thumbnail_url') || '/images/studio-live.jpg').trim(),
          duration_sec: Number(fd.get('duration_sec') || 60),
          after_item_id: afterItemId,
          play_now: $('#insPlayNow')?.checked || false,
          save_to_library: $('#insSaveLib')?.checked || false
        };
        await api('/api/admin/playout/items', { method: 'POST', body: JSON.stringify(payload) });
        showToast(payload.play_now ? 'Siaran sisipan langsung ON AIR di Channel 1!' : 'File berhasil disisipkan di sela rundown Channel 1!');
        closeCrudModal();
        loadPlayout();
      }
    );

    $('#insMediaSelect')?.addEventListener('change', (e) => {
      const m = (state.playoutMedia || []).find((x) => x.id === Number(e.target.value));
      if (!m) return;
      $('#insTitle').value = m.title || '';
      $('#insFilename').value = m.filename || '';
      $('#insCategory').value = m.category || 'Program';
      $('#insMediaType').value = m.media_type || 'mp4';
      $('#insDuration').value = m.duration_sec || 60;
      $('#insMediaUrl').value = m.media_url || '';
      $('#insThumb').value = m.thumbnail_url || '/images/studio-live.jpg';
    });

    $('#insPresetVmixBtn')?.addEventListener('click', () => {
      $('#insMediaSelect').value = '';
      $('#insTitle').value = 'SIARAN TERKINI: Laporan Langsung Maluku';
      $('#insFilename').value = 'LIVE_TERKINI_VMIX_MOBILE.live';
      $('#insCategory').value = 'Siaran Terkini';
      $('#insMediaType').value = 'camera';
      $('#insDuration').value = 3600;
      $('#insMediaUrl').value = 'webrtc://vmix-hp';
      $('#insThumb').value = '/api/camera/snapshot.jpg?cam=vmix-hp';
    });

    $('#insPresetPhotoBtn')?.addEventListener('click', () => {
      $('#insMediaSelect').value = '';
      $('#insTitle').value = 'Jeda Siaran / Info TV Maluku Online';
      $('#insFilename').value = 'BANNER_JEDA_STUDIO.jpg';
      $('#insCategory').value = 'Standby / Jeda';
      $('#insMediaType').value = 'studio';
      $('#insDuration').value = 30;
      $('#insMediaUrl').value = '';
      $('#insThumb').value = (state.playoutStandby && state.playoutStandby.image_url) || '/images/studio-live.jpg';
    });

    $('#insVideoFile')?.addEventListener('change', () => {
      const file = $('#insVideoFile').files?.[0];
      if (!file) return;
      uploadVideoToBox(file, '#insUploadProg', '#insUploadBar', '#insUploadText', (res) => {
        $('#insMediaSelect').value = '';
        $('#insMediaType').value = 'mp4';
        $('#insMediaUrl').value = res.url;
        $('#insFilename').value = res.filename || file.name;
        if (!$('#insTitle').value.trim()) {
          $('#insTitle').value = file.name.replace(/\.[^.]+$/, '');
        }
        showToast('Video berhasil diunggah & siap disisipkan!');
      });
    });
  }

  function openLiveTerkiniModal() {
    openCrudModal(
      '🔴 Live Terkini — Masuk Langsung ON AIR (Channel 1)',
      `
      <div class="form-group">
        <label>Judul Siaran Live Terkini</label>
        <input type="text" name="title" value="LIVE TERKINI: Laporan Langsung Maluku" required />
      </div>
      <div class="form-grid">
        <div class="form-group">
          <label>Sumber Live Terkini</label>
          <select name="media_type" id="ltMediaType">
            <option value="camera">Kamera HP Reporter Live (WebRTC HD 30fps)</option>
            <option value="youtube">YouTube Live (URL)</option>
            <option value="hls">HLS Live Stream (.m3u8)</option>
            <option value="mp4">Video Breaking News (.mp4)</option>
          </select>
        </div>
        <div class="form-group">
          <label>Durasi Slot (detik)</label>
          <input type="number" name="duration_sec" value="3600" min="30" required />
        </div>
      </div>
      <div class="form-group">
        <label>URL Live Stream (kosongkan jika memakai Kamera HP Reporter yang sedang aktif)</label>
        <input type="text" name="media_url" placeholder="Otomatis dari Kamera HP Live, atau tempel link YouTube Live / .m3u8" />
      </div>
      <div class="form-group">
        <label>Thumbnail</label>
        <div class="upload-inline">
          <input type="text" name="thumbnail_url" id="ltThumb" value="/api/camera/snapshot.jpg" />
          <label class="btn-outline btn-upload">Upload<input type="file" accept="image/*" hidden data-upload-target="#ltThumb" /></label>
        </div>
      </div>
      <button type="submit" class="btn-primary">🔴 Masukkan &amp; Tayangkan LIVE TERKINI Sekarang</button>
    `,
      async (fd) => {
        const payload = Object.fromEntries(fd.entries());
        if (payload.media_type !== 'camera' && !String(payload.media_url || '').trim()) {
          showToast('Silakan tempel URL YouTube Live / HLS (.m3u8) / MP4 terlebih dahulu.', true);
          return;
        }
        try {
          const data = await api('/api/admin/playout/live-terkini', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          renderPlayout(data);
          showToast('LIVE TERKINI sekarang ON AIR di Channel 1!');
          closeCrudModal();
        } catch (err) {
          // Graceful fallback if user has not restarted server yet for /live-terkini
          if (payload.media_type === 'camera') {
            const data = await api('/api/admin/playout/camera-input', {
              method: 'POST',
              body: JSON.stringify({
                title: payload.title,
                stream_url: payload.media_url || '',
                duration_sec: payload.duration_sec || 3600,
                play_now: true
              })
            });
            renderPlayout(data);
            showToast('LIVE TERKINI sekarang ON AIR di Channel 1!');
            closeCrudModal();
          } else {
            throw err;
          }
        }
      }
    );
  }

  async function sendPlayoutControl(action, itemId = null) {
    try {
      const data = await api('/api/admin/playout/control', {
        method: 'POST',
        body: JSON.stringify({ action, item_id: itemId })
      });
      renderPlayout(data);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function uploadVideoSingleXhr(file, onProgress, savedNote = '') {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const startedAt = Date.now();
      xhr.open('POST', '/api/admin/upload-video', true);
      xhr.withCredentials = true;

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
          const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
          const bps = ev.loaded / elapsedSec;
          const speedMbps = bps >= 1024 * 1024 ? `${(bps / (1024 * 1024)).toFixed(1)} MB/s` : `${Math.round(bps / 1024)} KB/s`;
          onProgress(pct, ev.loaded, ev.total, { phase: 'upload', speedMbps, savedNote });
        }
      };

      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
        if (xhr.status >= 200 && xhr.status < 300 && data.url) {
          resolve(data);
        } else {
          reject(new Error(data.error || `Gagal mengunggah video (HTTP ${xhr.status}).`));
        }
      };

      xhr.onerror = () => reject(new Error('Koneksi terputus saat mengunggah video. Pastikan server aktif.'));
      xhr.ontimeout = () => reject(new Error('Waktu unggah video habis.'));

      const fd = new FormData();
      fd.append('video', file);
      xhr.send(fd);
    });
  }

  async function uploadVideoChunked(file, onProgress, savedNote = '') {
    const CHUNK_SIZE = 1.5 * 1024 * 1024; // 1.5 MB per chunk (fast on LiteSpeed/cPanel, CSF-safe!)
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    // For tiny files (<= 2 MB), 1 single request is already fastest
    if (totalChunks <= 1) {
      return uploadVideoSingleXhr(file, onProgress, savedNote);
    }

    const uploadId = `vid_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const startedAt = Date.now();
    const chunkLoaded = new Array(totalChunks).fill(0);
    let nextIdx = 0;
    let fallbackToSingle = false;

    const emitProgress = () => {
      if (!onProgress) return;
      const loaded = chunkLoaded.reduce((a, b) => a + b, 0);
      const pct = Math.min(98, Math.round((loaded / file.size) * 100));
      const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
      const bps = loaded / elapsedSec;
      const speedMbps = bps >= 1024 * 1024 ? `${(bps / (1024 * 1024)).toFixed(1)} MB/s` : `${Math.round(bps / 1024)} KB/s`;
      onProgress(pct, loaded, file.size, { phase: 'upload', speedMbps, savedNote });
    };

    const sendOneChunk = (idx) => new Promise((resolve, reject) => {
      const start = idx * CHUNK_SIZE;
      const end = Math.min(file.size, start + CHUNK_SIZE);
      const slice = file.slice(start, end);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/admin/upload-video-chunk', true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-Upload-Id', uploadId);
      xhr.setRequestHeader('X-Chunk-Index', String(idx));
      xhr.setRequestHeader('X-Total-Chunks', String(totalChunks));
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) {
          chunkLoaded[idx] = Math.min(slice.size, ev.loaded);
          emitProgress();
        }
      };
      xhr.onload = () => {
        if (xhr.status === 404) {
          const e = new Error('CHUNK_ENDPOINT_MISSING');
          e.code = 404;
          return reject(e);
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          chunkLoaded[idx] = slice.size;
          emitProgress();
          return resolve();
        }
        let data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
        reject(new Error(data.error || `Gagal upload chunk #${idx + 1} (HTTP ${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error(`Koneksi terputus pada potongan #${idx + 1}`));
      xhr.send(slice);
    });

    const sendWithRetry = async (idx) => {
      let lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await sendOneChunk(idx);
          return;
        } catch (err) {
          if (err.code === 404) throw err;
          lastErr = err;
          chunkLoaded[idx] = 0;
          if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 700));
        }
      }
      throw lastErr;
    };

    const worker = async () => {
      while (true) {
        if (fallbackToSingle) return;
        const idx = nextIdx++;
        if (idx >= totalChunks) return;
        try {
          await sendWithRetry(idx);
        } catch (err) {
          if (err.code === 404) {
            fallbackToSingle = true;
            return;
          }
          throw err;
        }
      }
    };

    // 2 concurrent chunk workers -> fast throughput while staying friendly to shared hosting firewall
    await Promise.all([worker(), worker()]);

    if (fallbackToSingle) {
      return uploadVideoSingleXhr(file, onProgress, savedNote);
    }

    if (onProgress) {
      onProgress(99, file.size, file.size, { phase: 'upload', speedMbps: 'Menyimpan...', savedNote });
    }
    const completeData = await api('/api/admin/upload-video-complete', {
      method: 'POST',
      body: JSON.stringify({ uploadId, totalChunks, filename: file.name })
    });
    return completeData;
  }

  async function uploadVideoWithProgress(file, onProgress, opts = {}) {
    const preset = opts.preset || 'hd720';
    let targetFile = file;
    let compInfo = { compressed: false, originalSize: file.size, compressedSize: file.size, width: 0, height: 0 };

    if (window.TVMalukuVideoCompressor && preset !== 'original') {
      compInfo = await window.TVMalukuVideoCompressor.compressVideoFile(file, { preset }, (pct, label) => {
        if (onProgress) onProgress(pct, 0, file.size, { phase: 'compress', label });
      });
      targetFile = compInfo.file || file;
    }

    let savedNote = '';
    if (compInfo.compressed && compInfo.originalSize > 0) {
      const oMb = (compInfo.originalSize / (1024 * 1024)).toFixed(1);
      const cMb = (compInfo.compressedSize / (1024 * 1024)).toFixed(1);
      const pctSaved = Math.max(1, Math.round((1 - compInfo.compressedSize / compInfo.originalSize) * 100));
      savedNote = `✓ ${oMb}→${cMb} MB (-${pctSaved}%)`;
    }

    const res = await uploadVideoChunked(targetFile, onProgress, savedNote);
    return {
      ...res,
      compressed: compInfo.compressed,
      originalSize: compInfo.originalSize,
      compressedSize: compInfo.compressedSize,
      width: compInfo.width,
      height: compInfo.height
    };
  }

  function extractVideoMetaAndThumb(file) {
    return new Promise((resolve) => {
      const tempUrl = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.muted = true;
      v.playsInline = true;
      let settled = false;

      const finish = (durationSec, thumbBlob) => {
        if (settled) return;
        settled = true;
        URL.revokeObjectURL(tempUrl);
        resolve({ durationSec, thumbBlob });
      };

      const fallbackTimer = setTimeout(() => finish(null, null), 6000);

      v.onloadedmetadata = () => {
        const dur = v.duration && Number.isFinite(v.duration) ? Math.max(5, Math.round(v.duration)) : null;
        try {
          v.currentTime = Math.min(1.5, Math.max(0.1, (v.duration || 2) * 0.1));
        } catch {
          clearTimeout(fallbackTimer);
          finish(dur, null);
        }
      };

      v.onseeked = () => {
        clearTimeout(fallbackTimer);
        const dur = v.duration && Number.isFinite(v.duration) ? Math.max(5, Math.round(v.duration)) : null;
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 480;
          canvas.height = 270;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => finish(dur, blob), 'image/jpeg', 0.82);
        } catch {
          finish(dur, null);
        }
      };

      v.onerror = () => {
        clearTimeout(fallbackTimer);
        finish(null, null);
      };

      v.src = tempUrl;
    });
  }

  function openPlayoutMediaModal() {
    let isUploadingVideo = false;

    openCrudModal(
      'Upload Video / Tambah Klip Playout',
      `
      <div class="form-group">
        <label>Upload File Video Langsung (MP4 / WEBM / MOV / MKV — maks. 5 GB)</label>
        <input type="file" id="poVideoFileInput" accept="video/*,.mp4,.webm,.mov,.m4v,.mkv,.avi,.mpeg,.mpg,.ts,.wmv,.flv" />
        <div class="upload-progress-wrap" id="poUploadProgressWrap" hidden>
          <div class="upload-progress-bar" id="poUploadProgressBar"></div>
        </div>
        <small class="muted-sub" id="poVideoUploadStatus">Pilih file video dari komputer untuk otomatis unggah, deteksi durasi, dan ambil thumbnail.</small>
      </div>
      <div class="form-grid">
        <div class="form-group"><label>Nama File (mis. promo_maluku.mp4)</label><input type="text" name="filename" id="poClipFilename" required /></div>
        <div class="form-group"><label>Judul Tampil di Layar TV</label><input type="text" name="title" id="poClipTitle" required /></div>
      </div>
      <div class="form-grid">
        <div class="form-group">
          <label>Tipe Media</label>
          <select name="media_type" id="poClipType">
            <option value="mp4">Video MP4 / File Upload</option>
            <option value="youtube">YouTube Video / Live URL</option>
            <option value="hls">HLS Live Stream (.m3u8)</option>
            <option value="studio">Mode Studio Visual (Poster + Ticker)</option>
          </select>
        </div>
        <div class="form-group"><label>Durasi Tayang (detik)</label><input type="number" name="duration_sec" id="poClipDuration" value="30" min="5" required /></div>
      </div>
      <div class="form-group">
        <label>URL Video / Stream (terisi otomatis setelah upload selesai)</label>
        <input type="text" name="media_url" id="poClipUrl" placeholder="/uploads/videos/... atau https://youtube.com/watch?v=..." />
      </div>
      <div class="form-grid">
        <div class="form-group"><label>Kategori</label><input type="text" name="category" value="Program TV" /></div>
        <div class="form-group">
          <label>Thumbnail</label>
          <div class="upload-inline">
            <input type="text" name="thumbnail_url" id="poClipThumb" value="/images/studio-live.jpg" />
            <label class="btn-outline btn-upload">Upload<input type="file" accept="image/*" hidden data-upload-target="#poClipThumb" /></label>
          </div>
        </div>
      </div>
      <label class="switch-label">
        <input type="checkbox" name="add_to_channel" checked />
        <span>Langsung masukkan ke Rundown Channel 1</span>
      </label>
      <button type="submit" class="btn-primary" id="poSubmitClipBtn">Simpan Klip Playout</button>
    `,
      async (fd) => {
        if (isUploadingVideo) {
          showToast('Tunggu sebentar, proses unggah video masih berjalan...', true);
          return;
        }
        const payload = Object.fromEntries(fd.entries());
        payload.add_to_channel = fd.get('add_to_channel') === 'on';
        if (payload.media_type === 'mp4' && !String(payload.media_url || '').trim()) {
          showToast('URL video masih kosong. Pilih file video atau masukkan URL MP4 terlebih dahulu.', true);
          return;
        }
        await api('/api/admin/playout/media', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Klip video berhasil disimpan ke Database Playout!');
        closeCrudModal();
        loadPlayout();
      }
    );

    // Wire video upload with real-time progress bar + auto duration & thumbnail extraction
    const vidInput = $('#poVideoFileInput');
    if (vidInput) {
      vidInput.addEventListener('change', async () => {
        const file = vidInput.files?.[0];
        if (!file) return;

        const statusEl = $('#poVideoUploadStatus');
        const progWrap = $('#poUploadProgressWrap');
        const progBar = $('#poUploadProgressBar');
        const submitBtn = $('#poSubmitClipBtn');
        const totalMb = (file.size / (1024 * 1024)).toFixed(1);

        // Immediately fill filename & title so user sees instant feedback
        $('#poClipFilename').value = file.name;
        $('#poClipTitle').value = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
        $('#poClipType').value = 'mp4';

        isUploadingVideo = true;
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = '⏳ Mengunggah video... 0%';
        }
        progWrap.hidden = false;
        progBar.style.width = '2%';
        statusEl.style.color = '#0369a1';
        statusEl.textContent = `Mengunggah ${file.name} (0 / ${totalMb} MB)...`;

        // Extract duration & thumbnail in parallel without blocking upload
        const metaPromise = extractVideoMetaAndThumb(file).then(async ({ durationSec, thumbBlob }) => {
          if (durationSec && $('#poClipDuration')) {
            $('#poClipDuration').value = durationSec;
          }
          if (thumbBlob) {
            try {
              const thumbFile = new File([thumbBlob], 'thumb.jpg', { type: 'image/jpeg' });
              const fdThumb = new FormData();
              fdThumb.append('image', thumbFile);
              const resThumb = await api('/api/admin/upload', { method: 'POST', body: fdThumb });
              if (resThumb.url && $('#poClipThumb')) {
                $('#poClipThumb').value = resThumb.url;
              }
            } catch {}
          }
        });

        try {
          const uploaded = await uploadVideoWithProgress(file, (pct, loaded, total, meta) => {
            progBar.style.width = `${pct}%`;
            if (meta && meta.phase === 'compress') {
              statusEl.textContent = meta.label || `⚡ Mengecilkan video (720p HD): ${pct}%`;
              if (submitBtn) submitBtn.textContent = `⚡ Optimasi video... ${pct}%`;
            } else {
              const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
              const tMb = (total / (1024 * 1024)).toFixed(1);
              const sp = meta?.speedMbps ? ` • ${meta.speedMbps}` : '';
              const sv = meta?.savedNote ? `${meta.savedNote} • ` : '';
              statusEl.textContent = `${sv}Mengunggah... ${pct}% (${loadedMb} / ${tMb} MB${sp})`;
              if (submitBtn) submitBtn.textContent = `⏳ Mengunggah video... ${pct}%`;
            }
          });

          await metaPromise;
          $('#poClipUrl').value = uploaded.url;
          $('#poClipType').value = 'mp4';
          progBar.style.width = '100%';
          statusEl.style.color = '#15803d';
          const finalMb = ((uploaded.compressedSize || uploaded.size || file.size) / (1024 * 1024)).toFixed(1);
          statusEl.textContent = uploaded.compressed
            ? `✓ Video berhasil diunggah (${finalMb} MB, diperkecil dari ${totalMb} MB • 720p HD) & siap disimpan!`
            : `✓ Video berhasil diunggah (${finalMb} MB) & siap disimpan ke database!`;
          showToast('Video berhasil diunggah! Klik "Simpan Klip Playout".');
        } catch (err) {
          progBar.style.width = '0%';
          statusEl.style.color = '#dc2626';
          statusEl.textContent = `✕ Gagal upload: ${err.message}`;
          showToast(err.message, true);
        } finally {
          isUploadingVideo = false;
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Simpan Klip Playout';
          }
        }
      });
    }
  }

  // 1. OVERVIEW (Real-Time Analytics from 0)
  const EVENT_LABELS = {
    visit: '🌐 Buka Website',
    live_watch: '📺 Nonton TV Live (/live)',
    news_read: '📰 Klik Baca Berita',
    vod_watch: '🎬 Putar Video VOD',
    radio_play: '🎙️ Putar Radio',
    click: '👆 Klik Menu / Tombol'
  };

  async function loadOverview(silent = false) {
    try {
      const data = await api('/api/admin/overview');
      const s = data.stats;
      const a = data.analytics || {
        onlineNow: 0, onlineLiveTv: 0, onlineHome: 0,
        totalVisits: 0, todayVisits: 0, totalClicks: 0, todayClicks: 0, uniqueVisitors: 0, recentEvents: []
      };

      $('#kpiGrid').innerHTML = `
        <div class="kpi-card crimson">
          <div class="kpi-label">🔴 Penonton Online (Real-Time)</div>
          <div class="kpi-value">${Number(a.onlineNow).toLocaleString('id-ID')}</div>
          <div class="kpi-sub">${a.onlineLiveTv} di TV Full (/live) • ${a.onlineHome} di Beranda</div>
        </div>
        <div class="kpi-card green">
          <div class="kpi-label">👆 Total Klik Website</div>
          <div class="kpi-value">${Number(a.totalClicks).toLocaleString('id-ID')}</div>
          <div class="kpi-sub">Hari ini: ${Number(a.todayClicks).toLocaleString('id-ID')} klik</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">🌐 Total Kunjungan Website</div>
          <div class="kpi-value">${Number(a.totalVisits).toLocaleString('id-ID')}</div>
          <div class="kpi-sub">Hari ini: ${a.todayVisits} • Pengunjung unik: ${a.uniqueVisitors}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">📰 Total Berita</div>
          <div class="kpi-value">${s.totalNews}</div>
          <div class="kpi-sub">${Number(s.totalNewsViews).toLocaleString('id-ID')} total dibaca</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">🎬 Program VOD</div>
          <div class="kpi-value">${s.totalVod}</div>
          <div class="kpi-sub">${Number(s.totalVodViews).toLocaleString('id-ID')} total tayangan</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">🕒 Jadwal &amp; Wilayah</div>
          <div class="kpi-value">${s.totalSchedules} / ${s.totalRegions}</div>
          <div class="kpi-sub">Jadwal harian / Daerah Maluku</div>
        </div>
      `;

      const pill = $('#overviewLiveCounterPill');
      if (pill) pill.textContent = `● ${a.onlineNow} Penonton Online`;

      const evBody = $('#overviewRealtimeEventsBody');
      if (evBody) {
        evBody.innerHTML = (a.recentEvents || []).length
          ? a.recentEvents
              .map((ev) => `<tr><td>${esc(ev.created_at)}</td><td><strong>${esc(EVENT_LABELS[ev.event_type] || ev.event_type)}</strong></td><td><code>${esc(ev.page)}</code></td><td>${esc(ev.target_label || '-')}</td></tr>`)
              .join('')
          : '<tr><td colspan="4" style="color:#64748b;">Belum ada pengunjung atau klik (dimulai dari 0).</td></tr>';
      }

      const live = data.liveStream || {};
      $('#overviewLiveBox').innerHTML = `
        <div style="display:flex;gap:14px;align-items:center;">
          <img src="${esc(live.poster_url || '/images/studio-live.jpg')}" style="width:130px;height:78px;object-fit:cover;border-radius:8px;" />
          <div>
            <span class="status-pill ${live.is_live ? 'live' : 'off'}">${live.is_live ? '● LIVE ON AIR' : 'OFF AIR'}</span>
            <h4 style="margin:6px 0 3px;color:#0b1836;">${esc(live.program_name || '-')}</h4>
            <p style="font-size:12px;color:#64748b;">Tipe: <strong>${esc(live.stream_type)}</strong> • Penonton Real-Time: <strong>${Number(a.onlineNow).toLocaleString('id-ID')}</strong></p>
          </div>
        </div>
      `;

      $('#overviewNewsBody').innerHTML = (data.recentNews || [])
        .map((n) => `<tr><td><strong>${esc(n.title)}</strong></td><td>${esc(n.category)}</td><td>${n.views}</td></tr>`)
        .join('');

      $('#overviewLogsBody').innerHTML = (data.activityLogs || []).length
        ? data.activityLogs
            .map((l) => `<tr><td>${esc(l.created_at)}</td><td>${esc(l.admin_name)}</td><td><strong>${esc(l.action)}</strong></td><td><code>${esc(l.target_table)}</code></td><td>${esc(l.detail)}</td></tr>`)
            .join('')
        : '<tr><td colspan="5" style="color:#64748b;">Belum ada log aktivitas.</td></tr>';
    } catch (err) {
      if (!silent) showToast(err.message, true);
    }
  }

  // 2. LIVE STREAMING
  async function loadLive() {
    const live = await api('/api/admin/live');
    const f = $('#liveForm');
    f.program_name.value = live.program_name || '';
    f.title.value = live.title || '';
    f.ticker_label.value = live.ticker_label || 'TV MALUKU ONLINE';
    f.stream_type.value = live.stream_type || 'demo';
    f.stream_url.value = live.stream_url || '';
    f.ticker_text.value = live.ticker_text || '';
    f.poster_url.value = live.poster_url || '/images/studio-live.jpg';
    f.viewer_count.value = live.viewer_count || 0;
    f.is_live.checked = !!live.is_live;

    const b = $('#liveBadgeAdmin');
    b.textContent = live.is_live ? '● LIVE ON AIR' : 'OFF AIR';
    b.className = `status-pill ${live.is_live ? 'live' : 'off'}`;
  }

  // 3. NEWS CRUD
  const NEWS_CATEGORIES = [
    'Ambon',
    'Berita Daerah',
    'Budaya',
    'Buru Selatan',
    'Ekonomi',
    'Hak Jawab & Koreksi',
    'Hukum',
    'Info Cuaca',
    'Kota Ambon',
    'Maluku Tengah',
    'Namrole',
    'Nasional',
    'Olahraga',
    'Pariwisata',
    'Parlemen',
    'Pemerintahan',
    'Politik',
    'Seram Bagian Timur',
    'Terkini',
    'Wisata'
  ];

  function toSlug(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 90);
  }

  function toDateTimeLocalValue(dbDateStr) {
    if (!dbDateStr) return '';
    const clean = String(dbDateStr).trim().replace(' ', 'T');
    return clean.slice(0, 16);
  }

  function nowDateTimeLocal() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  async function loadNews() {
    state.news = await api('/api/admin/news');
    $('#newsTableBody').innerHTML = state.news
      .map(
        (n) => `
      <tr>
        <td><img class="thumb-sm" src="${esc(n.image_url)}" alt="" /></td>
        <td>
          <strong>${esc(n.title)}</strong>
          <div class="muted-sub">
            Penulis: ${esc(n.author)} • ${esc(n.published_at)}
            ${n.rundown_time ? ` • Rundown ${esc(n.rundown_time)}` : ''}
          </div>
          <div style="margin-top:4px;display:flex;gap:5px;flex-wrap:wrap;">
            <span class="status-pill ${(n.status || 'Published') === 'Published' ? 'ok' : 'off'}">${esc(n.status || 'Published')}</span>
            <span class="status-pill ${(n.access_level || 'Free') === 'Free' ? 'off' : 'live'}">${esc(n.access_level || 'Free')}</span>
          </div>
        </td>
        <td>${esc(n.category)}</td>
        <td>${esc(n.region)}</td>
        <td>${n.views}</td>
        <td>
          <div class="btn-row">
            <button type="button" class="btn-edit" data-edit-news="${n.id}">Edit</button>
            <button type="button" class="btn-danger" data-del-news="${n.id}">Hapus</button>
          </div>
        </td>
      </tr>`
      )
      .join('');

    $$('[data-edit-news]').forEach((b) => b.addEventListener('click', () => openNewsForm(Number(b.dataset.editNews))));
    $$('[data-del-news]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm('Hapus berita ini dari database?')) return;
        await api(`/api/admin/news/${b.dataset.delNews}`, { method: 'DELETE' });
        showToast('Berita berhasil dihapus.');
        loadNews();
      })
    );
  }

  function openNewsForm(id = null) {
    const item = id ? state.news.find((x) => x.id === id) : null;
    const catOpts = [
      `<option value="" ${!item ? 'selected' : ''}>Pilih salah satu opsi</option>`,
      ...NEWS_CATEGORIES.map((c) => `<option value="${esc(c)}" ${item && item.category.toLowerCase() === c.toLowerCase() ? 'selected' : ''}>${esc(c)}</option>`)
    ].join('');

    const accessOpts = ['Free', 'Basic', 'Premium', 'Vip']
      .map((a) => `<option value="${a}" ${(item?.access_level || 'Free') === a ? 'selected' : ''}>${a}</option>`)
      .join('');

    const curStatus = item?.status || 'Published';
    const curPub = item?.published_at ? toDateTimeLocalValue(item.published_at) : nowDateTimeLocal();
    const curExp = item?.expires_at ? toDateTimeLocalValue(item.expires_at) : '';
    const initialContent = item?.content || '';
    let saveAndCreateAnother = false;
    let isUploadingVideo = false;
    let activeVideoSource = 'upload';
    let uploadedVideoUrl = '';
    let uploadedVideoName = '';

    const modalBox = $('#crudModal .modal-box');
    modalBox?.classList.add('modal-wide');

    openCrudModal(
      item ? 'TV Maluku Online — Edit Berita' : 'TV Maluku Online — Buat Berita',
      `
      <div class="news-breadcrumb">Berita &rsaquo; <strong>${item ? 'Edit Berita' : 'Buat'}</strong></div>
      <div class="news-editor-layout">
        <!-- KOLOM KIRI: DETAIL BERITA -->
        <div class="news-section-card">
          <div class="news-section-title">Detail Berita</div>

          <div class="form-group">
            <label>Title<span class="field-req">*</span></label>
            <input type="text" name="title" id="nfTitle" value="${esc(item?.title || '')}" placeholder="Ketik judul berita TV Maluku Online..." required />
          </div>

          <div class="form-group">
            <label>Slug<span class="field-req">*</span></label>
            <input type="text" name="slug" id="nfSlug" value="${esc(item?.slug || '')}" placeholder="judul-berita-otomatis" required />
          </div>

          <div class="form-group">
            <label>Content<span class="field-req">*</span></label>
            <div class="rte-wrap">
              <div class="rte-toolbar">
                <select id="rteHeadingSelect" title="Format Teks">
                  <option value="P">Default</option>
                  <option value="H2">Heading 2</option>
                  <option value="H3">Heading 3</option>
                  <option value="BLOCKQUOTE">Kutipan</option>
                </select>
                <button type="button" class="rte-btn" data-rte-cmd="bold" title="Tebal"><strong>B</strong></button>
                <button type="button" class="rte-btn" data-rte-cmd="italic" title="Miring"><em>I</em></button>
                <button type="button" class="rte-btn" data-rte-cmd="underline" title="Garis Bawah"><u>U</u></button>
                <button type="button" class="rte-btn" data-rte-cmd="insertUnorderedList" title="Daftar Poin">• List</button>
                <button type="button" class="rte-btn" data-rte-cmd="insertOrderedList" title="Daftar Nomor">1. List</button>
                <button type="button" class="rte-btn" id="rteLinkBtn" title="Sisipkan Tautan">🔗 Link</button>
                <button type="button" class="rte-btn" id="rteTidyBtn" title="Rapikan Paragraf & Drop-Cap Editorial" style="margin-left:auto;background:#eef2ff;color:#0b1836;border-color:#c7d2fe;">✨ Rapikan Paragraf</button>
              </div>
              <div class="rte-editable" id="nfContentEditor" contenteditable="true" data-placeholder="Tulis isi berita lengkap TV Maluku Online di sini..."></div>
              <div class="rte-footer">
                <span>TV Maluku Online Editor</span>
                <span id="nfCharCount">0 characters</span>
              </div>
            </div>
            <textarea name="content" id="nfContentHidden" hidden></textarea>
          </div>
        </div>

        <!-- KOLOM KANAN: META & STATUS -->
        <div class="news-section-card">
          <div class="news-section-title">Meta &amp; Status</div>

          <div class="form-group">
            <label>Kategori / Daerah Berita<span class="field-req">*</span></label>
            <select name="category" id="nfCategory" required>${catOpts}</select>
          </div>

          <div class="form-group">
            <label>Akses Berita (Premium)<span class="field-req">*</span></label>
            <select name="access_level" required>${accessOpts}</select>
            <span class="field-help">Tentukan tingkatan paket langganan yang dapat membaca artikel ini.</span>
          </div>

          <div class="form-group">
            <label>Penulis (Author)<span class="field-req">*</span></label>
            <input type="text" name="author" value="${esc(item?.author || state.admin?.full_name || 'Tim Redaksi TV Maluku Online')}" required />
            <span class="field-help">Nama yang ditulis di sini akan tampil di halaman berita sebagai: <strong>Penulis: [Nama Anda]</strong></span>
          </div>

          <div class="form-group">
            <label>Media Utama Berita (Pilih Salah Satu)</label>
            <input type="hidden" name="media_mode" id="nfMediaMode" value="${(item?.media_mode === 'video' && item?.video_url) ? 'video' : 'photo'}" />
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;">
              <button type="button" id="nfModePhotoBtn" style="padding:9px 10px;border-radius:8px;font-weight:700;font-size:13px;cursor:pointer;border:2px solid #0b1836;background:#0b1836;color:#fff;">📷 Pilih Foto</button>
              <button type="button" id="nfModeVideoBtn" style="padding:9px 10px;border-radius:8px;font-weight:700;font-size:13px;cursor:pointer;border:2px solid #cbd5e1;background:#fff;color:#334155;">🎬 Pilih Video</button>
            </div>

            <!-- PILIHAN 1: FOTO UTAMA -->
            <div id="nfPhotoSection">
              <div class="thumb-preview-box">
                <img id="nfThumbPreview" src="${esc(item?.image_url || '/images/news-banda.jpg')}" alt="Preview Thumbnail" onerror="this.onerror=null;this.src='/images/news-banda.jpg';" />
              </div>
              <div class="upload-inline" style="margin-top:6px;">
                <input type="text" name="image_url" id="modalNewsImg" value="${esc(item?.image_url || '/images/news-banda.jpg')}" />
                <label class="btn-outline btn-upload" id="nfThumbUploadLbl">Upload Foto<input type="file" id="nfThumbFileInput" accept="image/*,.jpg,.jpeg,.png,.webp,.gif,.jfif,.avif" hidden /></label>
              </div>
              <small id="nfThumbUploadStatus" class="field-help"></small>
            </div>

            <!-- PILIHAN 2: VIDEO BERITA -->
            <div id="nfVideoSection" hidden style="padding:10px;border:1px solid #dbe4f0;border-radius:10px;background:#f8fafc;">
              <input type="hidden" name="video_url" id="nfVideoUrl" value="${esc(item?.video_url || '')}" />

              <!-- 2 Pilihan Sumber Video: Upload Langsung (Tanpa URL) vs Link URL YouTube -->
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
                <button type="button" id="nfVidSrcUploadBtn" style="padding:7px 8px;border-radius:7px;font-weight:700;font-size:12px;cursor:pointer;border:1.5px solid #0b1836;background:#0b1836;color:#fff;">📁 Upload Video (Tanpa URL)</button>
                <button type="button" id="nfVidSrcYoutubeBtn" style="padding:7px 8px;border-radius:7px;font-weight:700;font-size:12px;cursor:pointer;border:1.5px solid #cbd5e1;background:#fff;color:#334155;">▶ Link URL YouTube</button>
              </div>

              <!-- Kotak Preview Video (tampil otomatis setelah upload selesai / link YouTube ditempel) -->
              <div id="nfVideoPreviewBox" style="border-radius:8px;overflow:hidden;background:#0f172a;aspect-ratio:16/9;display:flex;align-items:center;justify-content:center;color:#94a3b8;font-size:12px;text-align:center;padding:8px;">
                Pilih file video MP4 untuk diunggah ke server
              </div>

              <!-- SUB-PILIHAN A: UPLOAD VIDEO TANPA URL -->
              <div id="nfVidUploadWrap" style="margin-top:8px;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
                  <small style="color:#475569;font-weight:700;font-size:11.5px;">⚡ Optimasi Upload:</small>
                  <select id="nfVideoQuality" style="width:auto;padding:4px 8px;font-size:11.5px;border-radius:6px;">
                    <option value="hd720" selected>Cepat &amp; Jernih (720p HD — Hemat 80%)</option>
                    <option value="sd540">Super Cepat (540p Jernih — Hemat 90%)</option>
                    <option value="original">Asli Tanpa Kompresi</option>
                  </select>
                </div>
                <div style="display:flex;gap:6px;align-items:center;">
                  <label class="btn-outline btn-upload" style="flex:1;text-align:center;justify-content:center;padding:9px 12px;font-weight:700;">
                    📁 Pilih &amp; Upload Video (MP4 / WebM / MOV)
                    <input type="file" id="nfVideoFileInput" accept="video/*,.mp4,.webm,.mov,.mkv" hidden />
                  </label>
                  <button type="button" class="po-mini-btn" id="nfVideoClearBtn" title="Hapus video">✕</button>
                </div>
                <div id="nfVideoProgWrap" style="display:none;margin-top:8px;padding:8px 10px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;">
                    <small id="nfVideoProgText" style="color:#065f46;font-weight:700;font-size:12px;">Mengunggah video: 0%</small>
                  </div>
                  <div style="height:10px;background:#d1fae5;border-radius:99px;overflow:hidden;">
                    <div id="nfVideoProgBar" style="height:100%;width:0%;background:#16a34a;transition:width 0.15s;"></div>
                  </div>
                </div>
                <div id="nfUploadedVidInfo" style="display:none;margin-top:6px;padding:7px 10px;background:#f0fdf4;border:1px solid #86efac;border-radius:8px;color:#166534;font-size:12px;font-weight:700;"></div>
              </div>

              <!-- SUB-PILIHAN B: LINK URL YOUTUBE -->
              <div id="nfVidYoutubeWrap" hidden style="margin-top:8px;">
                <div class="upload-inline">
                  <input type="text" id="nfYoutubeUrlInput" value="" placeholder="Tempel link YouTube: https://www.youtube.com/watch?v=..." />
                  <button type="button" class="po-mini-btn" id="nfYoutubeClearBtn" title="Hapus link YouTube">✕</button>
                </div>
                <small class="field-help">Contoh: https://www.youtube.com/watch?v=... atau https://youtu.be/...</small>
              </div>

              <span class="field-help" style="display:block;margin-top:6px;">Hanya <strong>Video</strong> yang akan tampil di halaman berita website (thumbnail kartu berita otomatis diambil dari video).</span>
            </div>
          </div>

          <div class="form-group">
            <label>Keterangan Gambar</label>
            <input type="text" name="image_caption" value="${esc(item?.image_caption || '')}" placeholder="Contoh: Suasana Festival Budaya Banda Neira (Foto: TV Maluku Online)" />
            <span class="field-help">Teks ini akan tampil dengan ukuran kecil di bawah foto pada halaman artikel</span>
          </div>

          <div class="form-group">
            <label>Status<span class="field-req">*</span></label>
            <select name="status" required>
              <option value="Published" ${curStatus === 'Published' ? 'selected' : ''}>Published (Terbit)</option>
              <option value="Draft" ${curStatus === 'Draft' ? 'selected' : ''}>Draft (Simpan Sementara)</option>
            </select>
          </div>

          <div class="form-group">
            <label>Tanggal &amp; Waktu Terbit (Mulai)</label>
            <input type="datetime-local" name="published_at" value="${esc(curPub)}" />
            <span class="field-help">Tanggal &amp; jam berita mulai terbit di website.</span>
          </div>

          <div class="form-group">
            <label>Tanggal &amp; Waktu Selesai Terbit (Optional)</label>
            <input type="datetime-local" name="expires_at" value="${esc(curExp)}" />
            <span class="field-help">Kosongkan jika berita ini terus tayang tanpa batas waktu.</span>
          </div>

          <div class="form-group">
            <label>Jam Tayang / Rundown</label>
            <input type="time" name="rundown_time" value="${esc(item?.rundown_time || '')}" />
            <span class="field-help">Isi ini jika postingan ini ingin masuk dalam daftar Rundown di halaman utama.</span>
          </div>
        </div>
      </div>

      <div class="news-form-footer">
        <button type="submit" class="btn-primary" id="nfSubmitBtn">${item ? 'Simpan Perubahan' : 'Buat'}</button>
        ${!item ? '<button type="button" class="btn-outline" id="nfCreateAnotherBtn">Buat &amp; buat lainnya</button>' : ''}
        <button type="button" class="btn-outline" id="nfCancelBtn">Batal</button>
      </div>
    `,
      async (fd) => {
        const editorEl = $('#nfContentEditor');
        const plainText = (editorEl?.innerText || '').trim();
        const htmlContent = (editorEl?.innerHTML || '').trim();
        if (!plainText) {
          showToast('Isi Berita (Content) wajib diisi.', true);
          editorEl?.focus();
          return;
        }
        const payload = Object.fromEntries(fd.entries());
        payload.content = htmlContent;
        payload.is_featured = true;
        payload.media_mode = ($('#nfMediaMode')?.value === 'video') ? 'video' : 'photo';
        if (payload.media_mode === 'photo') {
          payload.video_url = '';
        } else {
          if (isUploadingVideo) {
            showToast('Tunggu upload video selesai 100% terlebih dahulu sebelum menyimpan.', true);
            return;
          }
          const chosenVidUrl = activeVideoSource === 'youtube'
            ? ($('#nfYoutubeUrlInput')?.value || '').trim()
            : (uploadedVideoUrl || ($('#nfVideoUrl')?.value || '')).trim();
          payload.video_url = chosenVidUrl;
          if (!payload.video_url) {
            showToast(
              activeVideoSource === 'youtube'
                ? 'Silakan tempel link URL YouTube terlebih dahulu.'
                : 'Silakan pilih & upload file video terlebih dahulu sampai selesai 100%.',
              true
            );
            return;
          }
          const ytMatch = payload.video_url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|live\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
          if (ytMatch && (!payload.image_url || payload.image_url.startsWith('/images/'))) {
            payload.image_url = `https://img.youtube.com/vi/${ytMatch[1]}/hqdefault.jpg`;
          }
        }

        if (item) {
          await api(`/api/admin/news/${item.id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast('Berita TV Maluku Online berhasil diperbarui.');
          closeCrudModal();
          loadNews();
        } else {
          await api('/api/admin/news', { method: 'POST', body: JSON.stringify(payload) });
          showToast('Berita TV Maluku Online berhasil dibuat!');
          loadNews();
          if (saveAndCreateAnother) {
            saveAndCreateAnother = false;
            openNewsForm(null);
          } else {
            closeCrudModal();
          }
        }
      }
    );

    // Initialize rich text content, live char count, slug auto-fill & preview sync
    const editorEl = $('#nfContentEditor');
    const charCountEl = $('#nfCharCount');
    const titleEl = $('#nfTitle');
    const slugEl = $('#nfSlug');
    const imgInput = $('#modalNewsImg');
    const imgPreview = $('#nfThumbPreview');
    let slugManuallyEdited = !!item;

    if (editorEl) {
      if (initialContent.includes('<')) {
        editorEl.innerHTML = initialContent;
      } else if (initialContent) {
        editorEl.innerHTML = initialContent
          .replace(/\r\n/g, '\n')
          .split(/\n+/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => `<p>${esc(line)}</p>`)
          .join('');
      }
      const updateChars = () => {
        const len = (editorEl.innerText || '').replace(/\n$/g, '').length;
        if (charCountEl) charCountEl.textContent = `${len} characters`;
      };
      editorEl.addEventListener('input', updateChars);
      updateChars();
    }

    titleEl?.addEventListener('input', () => {
      if (!slugManuallyEdited && slugEl) {
        slugEl.value = toSlug(titleEl.value);
      }
    });
    slugEl?.addEventListener('input', () => { slugManuallyEdited = true; });

    imgInput?.addEventListener('input', () => {
      if (imgPreview && imgInput.value.trim()) imgPreview.src = imgInput.value.trim();
    });

    // Dedicated instant-preview + reliable XHR image upload for Thumbnail Berita
    const thumbFileEl = $('#nfThumbFileInput');
    const thumbStatusEl = $('#nfThumbUploadStatus');
    thumbFileEl?.addEventListener('change', async () => {
      const file = thumbFileEl.files?.[0];
      if (!file) return;
      const localUrl = URL.createObjectURL(file);
      if (imgPreview) imgPreview.src = localUrl;
      if (thumbStatusEl) thumbStatusEl.textContent = `Mengunggah ${file.name}...`;
      try {
        const url = await uploadImageFile(file);
        if (imgInput) imgInput.value = url;
        if (imgPreview) imgPreview.src = `${url}?t=${Date.now()}`;
        if (thumbStatusEl) thumbStatusEl.textContent = `✓ Berhasil diunggah: ${url}`;
      } catch (err) {
        if (thumbStatusEl) thumbStatusEl.textContent = `✕ Gagal upload: ${err.message}`;
        showToast(err.message, true);
      } finally {
        URL.revokeObjectURL(localUrl);
        thumbFileEl.value = '';
      }
    });

    // Exclusive 2-mode toggle: Foto vs Video, and inside Video: Upload (Tanpa URL) vs Link URL YouTube
    const vidUrlEl = $('#nfVideoUrl');
    const vidBoxEl = $('#nfVideoPreviewBox');
    const vidModeEl = $('#nfMediaMode');
    const photoSecEl = $('#nfPhotoSection');
    const videoSecEl = $('#nfVideoSection');
    const modePhotoBtn = $('#nfModePhotoBtn');
    const modeVideoBtn = $('#nfModeVideoBtn');
    const vidSrcUploadBtn = $('#nfVidSrcUploadBtn');
    const vidSrcYoutubeBtn = $('#nfVidSrcYoutubeBtn');
    const vidUploadWrap = $('#nfVidUploadWrap');
    const vidYoutubeWrap = $('#nfVidYoutubeWrap');
    const ytInputEl = $('#nfYoutubeUrlInput');
    const uploadedVidInfoEl = $('#nfUploadedVidInfo');
    const submitBtnEl = $('#nfSubmitBtn');
    const defaultSubmitLabel = submitBtnEl ? submitBtnEl.textContent : 'Simpan';

    const extractNewsYt = (u) => {
      const m = String(u || '').match(/(?:youtube\.com\/(?:watch\?v=|embed\/|live\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
      return m ? m[1] : null;
    };

    const renderNewsVideoPreview = () => {
      if (!vidBoxEl) return;
      if (activeVideoSource === 'youtube') {
        const u = (ytInputEl?.value || '').trim();
        if (vidUrlEl) vidUrlEl.value = u;
        if (!u) {
          vidBoxEl.innerHTML = 'Tempel link URL YouTube di bawah untuk pratinjau video';
          return;
        }
        const ytId = extractNewsYt(u);
        if (ytId) {
          vidBoxEl.innerHTML = `<iframe src="https://www.youtube.com/embed/${encodeURIComponent(ytId)}?rel=0" style="width:100%;height:100%;border:0;" allowfullscreen></iframe>`;
          if (imgInput && (!imgInput.value || imgInput.value.startsWith('/images/'))) {
            imgInput.value = `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
          }
        } else {
          vidBoxEl.innerHTML = `<div style="padding:12px;color:#fca5a5;font-size:12px;">Format link YouTube belum valid. Contoh: https://www.youtube.com/watch?v=...</div>`;
        }
      } else {
        const u = uploadedVideoUrl.trim();
        if (vidUrlEl) vidUrlEl.value = u;
        if (!u) {
          vidBoxEl.innerHTML = 'Pilih file video MP4 untuk diunggah ke server (tanpa perlu URL)';
          if (uploadedVidInfoEl) uploadedVidInfoEl.style.display = 'none';
          return;
        }
        vidBoxEl.innerHTML = `<video src="${esc(u)}" controls playsinline preload="metadata" style="width:100%;height:100%;object-fit:contain;background:#000;"></video>`;
        if (uploadedVidInfoEl) {
          uploadedVidInfoEl.style.display = 'block';
          uploadedVidInfoEl.textContent = `✓ Video selesai diupload & siap dikirim: ${uploadedVideoName || u.split('/').pop()}`;
        }
      }
    };

    const applyVideoSourceUi = (src) => {
      activeVideoSource = src === 'youtube' ? 'youtube' : 'upload';
      const isYt = activeVideoSource === 'youtube';
      if (vidUploadWrap) vidUploadWrap.hidden = isYt;
      if (vidYoutubeWrap) vidYoutubeWrap.hidden = !isYt;
      if (vidSrcUploadBtn) {
        vidSrcUploadBtn.style.background = isYt ? '#fff' : '#0b1836';
        vidSrcUploadBtn.style.color = isYt ? '#334155' : '#fff';
        vidSrcUploadBtn.style.borderColor = isYt ? '#cbd5e1' : '#0b1836';
      }
      if (vidSrcYoutubeBtn) {
        vidSrcYoutubeBtn.style.background = isYt ? '#dc2626' : '#fff';
        vidSrcYoutubeBtn.style.color = isYt ? '#fff' : '#334155';
        vidSrcYoutubeBtn.style.borderColor = isYt ? '#dc2626' : '#cbd5e1';
      }
      renderNewsVideoPreview();
    };

    const applyMediaModeUi = (mode) => {
      const isVid = mode === 'video';
      if (vidModeEl) vidModeEl.value = isVid ? 'video' : 'photo';
      if (photoSecEl) photoSecEl.hidden = isVid;
      if (videoSecEl) videoSecEl.hidden = !isVid;
      if (modePhotoBtn) {
        modePhotoBtn.style.background = isVid ? '#fff' : '#0b1836';
        modePhotoBtn.style.color = isVid ? '#334155' : '#fff';
        modePhotoBtn.style.borderColor = isVid ? '#cbd5e1' : '#0b1836';
      }
      if (modeVideoBtn) {
        modeVideoBtn.style.background = isVid ? '#dc2626' : '#fff';
        modeVideoBtn.style.color = isVid ? '#fff' : '#334155';
        modeVideoBtn.style.borderColor = isVid ? '#dc2626' : '#cbd5e1';
      }
      if (isVid) renderNewsVideoPreview();
    };

    modePhotoBtn?.addEventListener('click', () => applyMediaModeUi('photo'));
    modeVideoBtn?.addEventListener('click', () => applyMediaModeUi('video'));
    vidSrcUploadBtn?.addEventListener('click', () => applyVideoSourceUi('upload'));
    vidSrcYoutubeBtn?.addEventListener('click', () => applyVideoSourceUi('youtube'));

    ytInputEl?.addEventListener('input', () => {
      activeVideoSource = 'youtube';
      renderNewsVideoPreview();
    });
    $('#nfYoutubeClearBtn')?.addEventListener('click', () => {
      if (ytInputEl) ytInputEl.value = '';
      renderNewsVideoPreview();
    });

    $('#nfVideoFileInput')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      applyMediaModeUi('video');
      applyVideoSourceUi('upload');
      isUploadingVideo = true;
      if (submitBtnEl) {
        submitBtnEl.disabled = true;
        submitBtnEl.textContent = 'Mengunggah Video...';
      }
      if (uploadedVidInfoEl) uploadedVidInfoEl.style.display = 'none';

      const localVidUrl = URL.createObjectURL(file);
      if (vidBoxEl) {
        vidBoxEl.innerHTML = `<video id="nfLocalPreviewVid" src="${localVidUrl}" controls playsinline muted style="width:100%;height:100%;object-fit:contain;background:#000;"></video>`;
        // Auto-capture crisp poster thumbnail from video frame silently for homepage news card
        const lv = $('#nfLocalPreviewVid');
        if (lv) {
          lv.addEventListener('loadeddata', () => {
            try { lv.currentTime = Math.min(1, lv.duration / 3 || 0.2); } catch {}
          }, { once: true });
          lv.addEventListener('seeked', () => {
            try {
              const cv = document.createElement('canvas');
              cv.width = 640;
              cv.height = 360;
              cv.getContext('2d').drawImage(lv, 0, 0, 640, 360);
              cv.toBlob(async (blob) => {
                if (!blob) return;
                try {
                  const thumbUrl = await uploadImageFile(new File([blob], 'video-thumb.jpg', { type: 'image/jpeg' }), true);
                  if (imgInput) imgInput.value = thumbUrl;
                  if (imgPreview) imgPreview.src = thumbUrl;
                } catch {}
              }, 'image/jpeg', 0.8);
            } catch {}
          }, { once: true });
        }
      }

      uploadVideoToBox(
        file,
        '#nfVideoProgWrap',
        '#nfVideoProgBar',
        '#nfVideoProgText',
        (res) => {
          isUploadingVideo = false;
          if (submitBtnEl) {
            submitBtnEl.disabled = false;
            submitBtnEl.textContent = defaultSubmitLabel;
          }
          URL.revokeObjectURL(localVidUrl);
          uploadedVideoUrl = res.url;
          uploadedVideoName = res.filename || file.name;
          if (vidUrlEl) vidUrlEl.value = res.url;
          applyMediaModeUi('video');
          applyVideoSourceUi('upload');
          showToast('Video selesai diupload (100%) & tampil siap dikirim!');
        },
        () => {
          isUploadingVideo = false;
          if (submitBtnEl) {
            submitBtnEl.disabled = false;
            submitBtnEl.textContent = defaultSubmitLabel;
          }
          URL.revokeObjectURL(localVidUrl);
          renderNewsVideoPreview();
        },
        { preset: $('#nfVideoQuality')?.value || 'hd720' }
      );
      e.target.value = '';
    });

    $('#nfVideoClearBtn')?.addEventListener('click', () => {
      uploadedVideoUrl = '';
      uploadedVideoName = '';
      if (vidUrlEl) vidUrlEl.value = '';
      const progWrap = $('#nfVideoProgWrap');
      if (progWrap) progWrap.style.display = 'none';
      if (uploadedVidInfoEl) uploadedVidInfoEl.style.display = 'none';
      renderNewsVideoPreview();
    });

    // Initialize existing item's video state (YouTube vs Uploaded MP4)
    const initVidUrl = String(item?.video_url || '').trim();
    if (initVidUrl) {
      if (extractNewsYt(initVidUrl)) {
        if (ytInputEl) ytInputEl.value = initVidUrl;
        activeVideoSource = 'youtube';
      } else {
        uploadedVideoUrl = initVidUrl;
        uploadedVideoName = initVidUrl.split('/').pop();
        activeVideoSource = 'upload';
      }
    }
    applyVideoSourceUi(activeVideoSource);
    applyMediaModeUi((item?.media_mode === 'video' && initVidUrl) ? 'video' : 'photo');

    // Rich text toolbar commands
    $$('#crudModalForm [data-rte-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => {
        editorEl?.focus();
        document.execCommand(btn.dataset.rteCmd, false, null);
        editorEl?.dispatchEvent(new Event('input'));
      });
    });
    $('#rteHeadingSelect')?.addEventListener('change', (e) => {
      editorEl?.focus();
      document.execCommand('formatBlock', false, e.target.value);
    });
    $('#rteLinkBtn')?.addEventListener('click', () => {
      const url = prompt('Masukkan URL tautan (https://...):');
      if (url) {
        editorEl?.focus();
        document.execCommand('createLink', false, url);
      }
    });
    $('#rteTidyBtn')?.addEventListener('click', () => {
      if (!editorEl) return;
      const lines = (editorEl.innerText || '')
        .replace(/\r\n/g, '\n')
        .split(/\n+/)
        .map((l) => l.trim())
        .filter(Boolean);
      editorEl.innerHTML = lines.map((l) => `<p>${esc(l)}</p>`).join('');
      editorEl.dispatchEvent(new Event('input'));
      showToast('Paragraf dirapikan dengan gaya editorial Drop-Cap!');
    });

    $('#nfCreateAnotherBtn')?.addEventListener('click', () => {
      saveAndCreateAnother = true;
      $('#crudModalForm').requestSubmit();
    });
    $('#nfCancelBtn')?.addEventListener('click', closeCrudModal);
  }

  // 4. SCHEDULES CRUD
  async function loadSchedules() {
    state.schedules = await api('/api/admin/schedules');
    $('#schedulesTableBody').innerHTML = state.schedules
      .map(
        (s) => `
      <tr>
        <td><img class="thumb-sm" src="${esc(s.thumbnail_url)}" alt="" /></td>
        <td><strong>${esc(s.time_slot)}</strong></td>
        <td><strong>${esc(s.title)}</strong></td>
        <td>${esc(s.subtitle || s.region)}</td>
        <td><span class="status-pill ${s.is_live_now ? 'live' : 'off'}">${s.is_live_now ? 'SEDANG TAYANG' : 'Terjadwal'}</span></td>
        <td>
          <div class="btn-row">
            <button type="button" class="btn-edit" data-edit-sched="${s.id}">Edit</button>
            <button type="button" class="btn-danger" data-del-sched="${s.id}">Hapus</button>
          </div>
        </td>
      </tr>`
      )
      .join('');

    $$('[data-edit-sched]').forEach((b) => b.addEventListener('click', () => openScheduleForm(Number(b.dataset.editSched))));
    $$('[data-del-sched]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm('Hapus jadwal tayang ini?')) return;
        await api(`/api/admin/schedules/${b.dataset.delSched}`, { method: 'DELETE' });
        showToast('Jadwal berhasil dihapus.');
        loadSchedules();
      })
    );
  }

  function openScheduleForm(id = null) {
    const item = id ? state.schedules.find((x) => x.id === id) : null;
    openCrudModal(
      item ? 'Edit Jadwal Tayang' : 'Tambah Jadwal Tayang',
      `
      <div class="form-grid">
        <div class="form-group"><label>Jam Tayang (WIT)</label><input type="text" name="time_slot" placeholder="18:30" value="${esc(item?.time_slot || '')}" required /></div>
        <div class="form-group"><label>Urutan</label><input type="number" name="sort_order" value="${esc(item?.sort_order ?? 10)}" /></div>
      </div>
      <div class="form-group"><label>Nama Program</label><input type="text" name="title" value="${esc(item?.title || '')}" required /></div>
      <div class="form-grid">
        <div class="form-group"><label>Subjudul / Keterangan</label><input type="text" name="subtitle" value="${esc(item?.subtitle || '')}" /></div>
        <div class="form-group"><label>Daerah</label><input type="text" name="region" value="${esc(item?.region || 'Ambon')}" /></div>
      </div>
      <div class="form-group">
        <label>Thumbnail Program</label>
        <div class="upload-inline">
          <input type="text" name="thumbnail_url" id="modalSchedImg" value="${esc(item?.thumbnail_url || '/images/studio-live.jpg')}" />
          <label class="btn-outline btn-upload">Upload<input type="file" accept="image/*" hidden data-upload-target="#modalSchedImg" /></label>
        </div>
      </div>
      <label class="switch-label">
        <input type="checkbox" name="is_live_now" ${item?.is_live_now ? 'checked' : ''} />
        <span>Tandai sebagai "Sedang Tayang (LIVE)"</span>
      </label>
      <button type="submit" class="btn-primary">Simpan Jadwal</button>
    `,
      async (fd) => {
        const payload = Object.fromEntries(fd.entries());
        payload.is_live_now = fd.get('is_live_now') === 'on';
        if (item) {
          await api(`/api/admin/schedules/${item.id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast('Jadwal diperbarui.');
        } else {
          await api('/api/admin/schedules', { method: 'POST', body: JSON.stringify(payload) });
          showToast('Jadwal baru ditambahkan.');
        }
        closeCrudModal();
        loadSchedules();
      }
    );
  }

  // 5. VOD CRUD
  async function loadVod() {
    state.vod = await api('/api/admin/vod');
    $('#vodTableBody').innerHTML = state.vod
      .map(
        (v) => `
      <tr>
        <td><img class="thumb-sm" src="${esc(v.thumbnail_url)}" alt="" /></td>
        <td><strong>${esc(v.title)}</strong></td>
        <td>${esc(v.category)}</td>
        <td>${esc(v.duration)}</td>
        <td>${v.views}</td>
        <td>
          <div class="btn-row">
            <button type="button" class="btn-edit" data-edit-vod="${v.id}">Edit</button>
            <button type="button" class="btn-danger" data-del-vod="${v.id}">Hapus</button>
          </div>
        </td>
      </tr>`
      )
      .join('');

    $$('[data-edit-vod]').forEach((b) => b.addEventListener('click', () => openVodForm(Number(b.dataset.editVod))));
    $$('[data-del-vod]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm('Hapus program VOD ini?')) return;
        await api(`/api/admin/vod/${b.dataset.delVod}`, { method: 'DELETE' });
        showToast('Program VOD dihapus.');
        loadVod();
      })
    );
  }

  function openVodForm(id = null) {
    const item = id ? state.vod.find((x) => x.id === id) : null;
    let isUploadingVod = false;

    openCrudModal(
      item ? 'Edit Program VOD' : 'Tambah Program VOD',
      `
      <div class="form-group"><label>Judul Program</label><input type="text" name="title" id="modalVodTitle" value="${esc(item?.title || '')}" required /></div>
      <div class="form-grid">
        <div class="form-group"><label>Kategori</label><input type="text" name="category" value="${esc(item?.category || 'Program TV')}" /></div>
        <div class="form-group"><label>Durasi</label><input type="text" name="duration" id="modalVodDur" value="${esc(item?.duration || '24:00')}" /></div>
      </div>
      <div class="form-group">
        <label>Upload Video MP4 Langsung (atau tempel URL YouTube / MP4 di bawah)</label>
        <input type="file" id="vodVideoFileInput" accept="video/*,.mp4,.webm,.mov,.mkv" />
        <div class="vod-progress-box" id="vodProgressBox" hidden>
          <div class="vod-progress-top">
            <span id="vodProgressLabel">Menyiapkan unggahan video...</span>
            <span class="vod-progress-pct" id="vodProgressPct">0%</span>
          </div>
          <div class="upload-progress-wrap" style="height:10px;margin-top:0;">
            <div class="upload-progress-bar" id="vodProgressBar"></div>
          </div>
          <small class="muted-sub" id="vodProgressBytes">0 MB / 0 MB</small>
        </div>
        <small class="muted-sub" id="vodUploadStatus">Pilih file video untuk otomatis diunggah ke Video On Demand.</small>
      </div>
      <div class="form-group">
        <label>URL Video (YouTube / MP4 — terisi otomatis setelah upload)</label>
        <input type="text" name="video_url" id="modalVodUrl" value="${esc(item?.video_url || '')}" placeholder="https://www.youtube.com/watch?v=... atau /uploads/videos/..." />
      </div>
      <div class="form-group">
        <label>Kotak Preview Video VOD</label>
        <div class="thumb-preview-box" id="modalVodPreviewBox" style="max-height:210px;background:#000;"></div>
      </div>
      <div class="form-group">
        <label>Thumbnail</label>
        <div class="upload-inline">
          <input type="text" name="thumbnail_url" id="modalVodImg" value="${esc(item?.thumbnail_url || '/images/vod-dendang.jpg')}" />
          <label class="btn-outline btn-upload">Upload<input type="file" accept="image/*" hidden data-upload-target="#modalVodImg" /></label>
        </div>
      </div>
      <div class="form-group"><label>Deskripsi</label><textarea name="description" rows="3">${esc(item?.description || '')}</textarea></div>
      <button type="submit" class="btn-primary" id="vodSubmitBtn">Simpan Program VOD</button>
    `,
      async (fd) => {
        if (isUploadingVod) {
          showToast('Tunggu sebentar, proses upload video belum mencapai 100%...', true);
          return;
        }
        const payload = Object.fromEntries(fd.entries());
        if (item) {
          await api(`/api/admin/vod/${item.id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast('Program VOD diperbarui.');
        } else {
          await api('/api/admin/vod', { method: 'POST', body: JSON.stringify(payload) });
          showToast('Program VOD ditambahkan.');
        }
        closeCrudModal();
        loadVod();
      }
    );

    const renderVodAdminPreview = () => {
      const box = $('#modalVodPreviewBox');
      const u = ($('#modalVodUrl')?.value || '').trim();
      if (!box) return;
      const ytM = u.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
      if (ytM) {
        box.innerHTML = `<iframe src="https://www.youtube.com/embed/${encodeURIComponent(ytM[1])}" style="width:100%;height:100%;border:0;" allowfullscreen></iframe>`;
      } else if (u) {
        box.innerHTML = `<video src="${esc(u)}" controls playsinline style="width:100%;height:100%;object-fit:contain;background:#000;"></video>`;
      } else {
        box.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#94a3b8;font-size:12px;">Tempel link YouTube atau upload MP4 untuk pratinjau video di sini</div>`;
      }
    };
    renderVodAdminPreview();
    $('#modalVodUrl')?.addEventListener('input', renderVodAdminPreview);

    const vodVidInp = $('#vodVideoFileInput');
    vodVidInp?.addEventListener('change', async () => {
      const file = vodVidInp.files?.[0];
      if (!file) return;

      const progBox = $('#vodProgressBox');
      const progLbl = $('#vodProgressLabel');
      const progPct = $('#vodProgressPct');
      const progBar = $('#vodProgressBar');
      const progBytes = $('#vodProgressBytes');
      const st = $('#vodUploadStatus');
      const submitBtn = $('#vodSubmitBtn');
      const totalMb = (file.size / (1024 * 1024)).toFixed(1);

      // Auto-fill title if empty
      if ($('#modalVodTitle') && !$('#modalVodTitle').value.trim()) {
        $('#modalVodTitle').value = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      }

      isUploadingVod = true;
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '⏳ Mengunggah Video... 0%';
      }
      progBox.hidden = false;
      progPct.classList.remove('done');
      progPct.textContent = '0%';
      progBar.style.width = '2%';
      progLbl.textContent = `Mengunggah: ${file.name}`;
      progBytes.textContent = `0.0 MB / ${totalMb} MB`;
      st.textContent = '';

      // Detect duration & auto-capture thumbnail in background
      const metaPromise = extractVideoMetaAndThumb(file).then(async ({ durationSec, thumbBlob }) => {
        if (durationSec && $('#modalVodDur')) {
          $('#modalVodDur').value = fmtSec(durationSec);
        }
        if (thumbBlob) {
          try {
            const tf = new File([thumbBlob], 'vod-thumb.jpg', { type: 'image/jpeg' });
            const tfd = new FormData();
            tfd.append('image', tf);
            const resThumb = await api('/api/admin/upload', { method: 'POST', body: tfd });
            if (resThumb.url && $('#modalVodImg')) $('#modalVodImg').value = resThumb.url;
          } catch {}
        }
      });

      try {
        const up = await uploadVideoWithProgress(file, (pct, loaded, total, meta) => {
          progPct.textContent = `${pct}%`;
          progBar.style.width = `${pct}%`;
          if (meta && meta.phase === 'compress') {
            progLbl.textContent = meta.label || `⚡ Mengecilkan video (720p HD): ${pct}%`;
            progBytes.textContent = `Optimasi resolusi 720p HD agar upload cepat (${pct}%)`;
            if (submitBtn) submitBtn.textContent = `⚡ Optimasi Video... ${pct}%`;
          } else {
            const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
            const tMb = (total / (1024 * 1024)).toFixed(1);
            const sp = meta?.speedMbps ? ` • ${meta.speedMbps}` : '';
            const sv = meta?.savedNote ? `${meta.savedNote} • ` : '';
            progLbl.textContent = `Mengunggah: ${file.name}`;
            progBytes.textContent = `${sv}${loadedMb} MB / ${tMb} MB (${pct}%${sp})`;
            if (submitBtn) submitBtn.textContent = `⏳ Mengunggah Video... ${pct}%`;
          }
        });
        await metaPromise;
        $('#modalVodUrl').value = up.url;
        progPct.textContent = '100%';
        progPct.classList.add('done');
        progBar.style.width = '100%';
        const finalVodMb = ((up.compressedSize || up.size || file.size) / (1024 * 1024)).toFixed(1);
        progLbl.textContent = `✓ Upload Selesai: ${file.name}`;
        progBytes.textContent = up.compressed
          ? `${finalVodMb} MB (diperkecil dari ${totalMb} MB • 720p HD) • Siap disimpan!`
          : `${finalVodMb} MB / ${finalVodMb} MB • Siap disimpan!`;
        st.textContent = `✓ Video tersimpan di server: ${up.url}`;
        renderVodAdminPreview();
        showToast('Upload video VOD 100% selesai!');
      } catch (err) {
        progPct.textContent = 'Gagal';
        progBar.style.width = '0%';
        progLbl.textContent = `✕ Gagal mengunggah: ${err.message}`;
        st.textContent = `✕ ${err.message}`;
        showToast(err.message, true);
      } finally {
        isUploadingVod = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Simpan Program VOD';
        }
      }
    });
  }

  // 6. RADIO
  async function loadRadio() {
    const r = await api('/api/admin/radio');
    const f = $('#radioForm');
    f.title.value = r.title || 'LIVE RADIO & PODCAST';
    f.host.value = r.host || '';
    f.subtitle.value = r.subtitle || '';
    f.audio_url.value = r.audio_url || '';
    f.listeners.value = r.listeners || 0;
    f.is_live.checked = !!r.is_live;
  }

  // 7. REGIONS
  async function loadRegions() {
    state.regions = await api('/api/admin/regions');
    $('#regionsTableBody').innerHTML = state.regions
      .map(
        (r) => `
      <tr>
        <td><strong>${esc(r.name)}</strong><div class="muted-sub">${esc(r.description)}</div></td>
        <td><code>${esc(r.slug)}</code></td>
        <td><button type="button" class="btn-danger" data-del-region="${r.id}">Hapus</button></td>
      </tr>`
      )
      .join('');
    $$('[data-del-region]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm('Hapus wilayah ini?')) return;
        await api(`/api/admin/regions/${b.dataset.delRegion}`, { method: 'DELETE' });
        showToast('Wilayah dihapus.');
        loadRegions();
      })
    );
  }

  // 8. ADMIN USERS
  async function loadUsers() {
    state.users = await api('/api/admin/users');
    const isSuper = state.admin?.role === 'superadmin';
    $('#addAdminBtn').hidden = !isSuper;

    $('#usersTableBody').innerHTML = state.users
      .map(
        (u) => `
      <tr>
        <td><strong>${esc(u.username)}</strong></td>
        <td>${esc(u.full_name)}</td>
        <td>${esc(u.email)}</td>
        <td><span class="status-pill ${u.role === 'superadmin' ? 'live' : 'ok'}">${esc(u.role)}</span></td>
        <td><span class="status-pill ${u.is_active ? 'ok' : 'off'}">${u.is_active ? 'Aktif' : 'Nonaktif'}</span></td>
        <td>${esc(u.last_login_at || '-')}</td>
        <td>
          ${
            isSuper
              ? `<div class="btn-row">
                  <button type="button" class="btn-edit" data-edit-user="${u.id}">Edit</button>
                  ${u.id !== state.admin.id ? `<button type="button" class="btn-danger" data-del-user="${u.id}">Hapus</button>` : ''}
                </div>`
              : '<span class="muted-sub">Hanya Superadmin</span>'
          }
        </td>
      </tr>`
      )
      .join('');

    $$('[data-edit-user]').forEach((b) => b.addEventListener('click', () => openUserForm(Number(b.dataset.editUser))));
    $$('[data-del-user]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm('Hapus akun admin ini?')) return;
        try {
          await api(`/api/admin/users/${b.dataset.delUser}`, { method: 'DELETE' });
          showToast('Akun admin dihapus.');
          loadUsers();
        } catch (err) {
          showToast(err.message, true);
        }
      })
    );
  }

  function openUserForm(id = null) {
    const u = id ? state.users.find((x) => x.id === id) : null;
    openCrudModal(
      u ? `Edit Admin: ${u.username}` : 'Tambah Akun Admin Baru',
      `
      ${!u ? `<div class="form-group"><label>Username</label><input type="text" name="username" required /></div>` : ''}
      <div class="form-group"><label>Nama Lengkap</label><input type="text" name="full_name" value="${esc(u?.full_name || '')}" required /></div>
      <div class="form-group"><label>Email</label><input type="email" name="email" value="${esc(u?.email || '')}" required /></div>
      <div class="form-group">
        <label>Role Akses</label>
        <select name="role">
          <option value="editor" ${u?.role === 'editor' ? 'selected' : ''}>Editor Redaksi</option>
          <option value="operator" ${u?.role === 'operator' ? 'selected' : ''}>Operator Siaran</option>
          <option value="superadmin" ${u?.role === 'superadmin' ? 'selected' : ''}>Superadmin</option>
        </select>
      </div>
      <div class="form-group">
        <label>${u ? 'Password Baru (kosongkan jika tidak diubah)' : 'Password (min. 6 karakter)'}</label>
        <input type="password" name="password" ${u ? '' : 'required minlength="6"'} />
      </div>
      ${u ? `<label class="switch-label"><input type="checkbox" name="is_active" ${u.is_active ? 'checked' : ''} /><span>Akun Aktif</span></label>` : ''}
      <button type="submit" class="btn-primary">Simpan Akun Admin</button>
    `,
      async (fd) => {
        const payload = Object.fromEntries(fd.entries());
        if (u) {
          payload.is_active = fd.get('is_active') === 'on';
          await api(`/api/admin/users/${u.id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast('Akun admin diperbarui.');
        } else {
          await api('/api/admin/users', { method: 'POST', body: JSON.stringify(payload) });
          showToast('Admin baru berhasil ditambahkan.');
        }
        closeCrudModal();
        loadUsers();
      }
    );
  }

  // 9. DATABASE EXPLORER
  async function loadDatabaseInfo() {
    const info = await api('/api/admin/database/info');
    const kb = (info.sizeBytes / 1024).toFixed(1);
    $('#dbMetaSummary').textContent = `${info.engine} • Ukuran: ${kb} KB • Lokasi: ${info.dbPath}`;
    $('#dbSchemaCode').textContent = info.schemaSql;

    $('#dbTablesGrid').innerHTML = info.tables
      .map(
        (t) => `
      <div class="db-table-card" data-db-table="${t.name}">
        <div class="db-table-name">${esc(t.name)}</div>
        <div class="db-table-count">${t.count} baris data</div>
        <div class="db-table-cols">${t.columns.map((c) => c.name).join(', ')}</div>
      </div>`
      )
      .join('');

    $$('[data-db-table]').forEach((card) => {
      card.addEventListener('click', () => {
        $$('[data-db-table]').forEach((c) => c.classList.remove('active'));
        card.classList.add('active');
        inspectDbTable(card.dataset.dbTable);
      });
    });

    // Auto-open news table
    inspectDbTable('news');
  }

  async function inspectDbTable(tableName) {
    const data = await api(`/api/admin/database/table/${tableName}`);
    const viewer = $('#dbViewer');
    viewer.hidden = false;
    $('#dbViewerTitle').textContent = `Isi Tabel: ${data.table}`;
    $('#dbViewerCount').textContent = `${data.rows.length} baris ditampilkan`;

    const table = $('#dbViewerTable');
    if (!data.rows.length) {
      table.innerHTML = '<tbody><tr><td style="color:#64748b;">Tabel ini belum memiliki data.</td></tr></tbody>';
      return;
    }
    const cols = Object.keys(data.rows[0]);
    table.innerHTML = `
      <thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
      <tbody>
        ${data.rows.map((r) => `<tr>${cols.map((c) => `<td title="${esc(r[c])}">${esc(r[c])}</td>`).join('')}</tr>`).join('')}
      </tbody>`;
  }

  // 10. SETTINGS
  async function loadSettings() {
    const [s, envData] = await Promise.all([
      api('/api/admin/settings'),
      api('/api/admin/env').catch(() => null)
    ]);
    const f = $('#settingsForm');
    Object.keys(s).forEach((k) => {
      if (f[k]) f[k].value = s[k];
    });
    if (envData && envData.values) {
      const ef = $('#envForm');
      if (ef) {
        Object.keys(envData.values).forEach((k) => {
          if (ef[k]) ef[k].value = envData.values[k];
        });
      }
      const badge = $('#envFileBadge');
      if (badge) {
        badge.textContent = envData.fileExists ? '.env Aktif di Server' : '.env Default (Klik Simpan)';
        badge.className = envData.fileExists ? 'status-pill live' : 'status-pill off';
      }
      const meta = $('#envRuntimeMeta');
      if (meta && envData.runtime) {
        const rt = envData.runtime;
        meta.textContent = `Node ${rt.nodeVersion} • Mode: ${envData.values.NODE_ENV} • DB: ${(envData.values.DB_CONNECTION || 'sqlite').toUpperCase()} • ${rt.isHosted ? 'Hosting Produksi' : 'Server Lokal'} • Uptime ${rt.uptimeSec}s`;
      }
      const msEl = $('#envMysqlStatusText');
      if (msEl && envData.mysqlStatus) {
        const ms = envData.mysqlStatus;
        if (ms.enabled && ms.connected) {
          msEl.innerHTML = `<span style="color:#15803d;font-weight:700;">✅ Terhubung ke MySQL cPanel (${esc(ms.database)} @ ${esc(ms.host)})</span> — ${ms.syncedTables} tabel, ${ms.syncedRows} baris tersinkron.`;
        } else if (ms.enabled && ms.lastError) {
          msEl.innerHTML = `<span style="color:#b91c1c;font-weight:700;">⚠️ MySQL belum terhubung (${esc(ms.lastError)})</span> — periksa DB_DATABASE, DB_USERNAME, DB_PASSWORD & Privileges di cPanel.`;
        } else {
          msEl.innerHTML = 'Status aktif: <strong>SQLite bawaan (otomatis)</strong>. Untuk menghubungkan ke database MySQL cPanel (phpMyAdmin), ubah <code>DB_CONNECTION</code> ke <strong>mysql</strong> lalu isi kredensial MySQL cPanel dan klik <strong>Simpan Data .env</strong>.';
        }
      }
    }
  }

  // GENERIC CRUD MODAL HELPER
  let currentModalHandler = null;
  function openCrudModal(title, html, onSubmit) {
    $('#crudModalTitle').textContent = title;
    const form = $('#crudModalForm');
    form.innerHTML = html;
    currentModalHandler = onSubmit;
    $('#crudModal').hidden = false;
    bindUploadInputs(form);
  }

  function closeCrudModal() {
    $('#crudModal').hidden = true;
    $('#crudModal .modal-box')?.classList.remove('modal-wide');
    currentModalHandler = null;
  }

  function bindUploadInputs(root = document) {
    root.querySelectorAll('input[type="file"][data-upload-target]').forEach((input) => {
      if (input.dataset.bound) return;
      input.dataset.bound = '1';
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
          const url = await uploadImageFile(file);
          const target = document.querySelector(input.dataset.uploadTarget);
          if (target) {
            target.value = url;
            target.dispatchEvent(new Event('input', { bubbles: true }));
            target.dispatchEvent(new Event('change', { bubbles: true }));
          }
        } catch (err) {
          showToast(err.message, true);
        } finally {
          input.value = '';
        }
      });
    });
  }

  // GLOBAL EVENT BINDINGS
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#loginError');
    const btn = e.target.querySelector('button[type="submit"]');
    const origText = btn ? btn.textContent : '';
    errEl.hidden = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Memproses login...';
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        signal: ctrl.signal,
        body: JSON.stringify({
          username: $('#loginUsername').value.trim(),
          password: $('#loginPassword').value
        })
      });
      showApp(data.admin);
      showToast(`Selamat datang, ${data.admin.full_name}!`);
    } catch (err) {
      errEl.textContent = err.name === 'AbortError'
        ? 'Koneksi server terlalu lambat. Silakan klik Masuk sekali lagi.'
        : err.message;
      errEl.hidden = false;
    } finally {
      clearTimeout(timer);
      if (btn) {
        btn.disabled = false;
        btn.textContent = origText;
      }
    }
  });

  $('#logoutBtn').addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    showLogin();
  });

  $$('.sb-link').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
  $$('[data-goto-tab]').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.gotoTab)));
  $('#sidebarToggle').addEventListener('click', () => $('#adminSidebar').classList.toggle('open'));

  $('#liveForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    payload.is_live = e.target.is_live.checked;
    try {
      await api('/api/admin/live', { method: 'PUT', body: JSON.stringify(payload) });
      showToast('Konfigurasi Live Streaming berhasil disimpan!');
      loadLive();
    } catch (err) { showToast(err.message, true); }
  });

  $('#radioForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    payload.is_live = e.target.is_live.checked;
    try {
      await api('/api/admin/radio', { method: 'PUT', body: JSON.stringify(payload) });
      showToast('Pengaturan Live Radio berhasil disimpan!');
    } catch (err) { showToast(err.message, true); }
  });

  $('#regionForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = Object.fromEntries(new FormData(e.target).entries());
    try {
      await api('/api/admin/regions', { method: 'POST', body: JSON.stringify(payload) });
      e.target.reset();
      showToast('Wilayah baru berhasil ditambahkan.');
      loadRegions();
    } catch (err) { showToast(err.message, true); }
  });

  $('#settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = Object.fromEntries(new FormData(e.target).entries());
    try {
      await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify(payload) });
      showToast('Pengaturan website berhasil disimpan.');
    } catch (err) { showToast(err.message, true); }
  });

  $('#envForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Menyimpan .env...'; }
    const payload = Object.fromEntries(new FormData(e.target).entries());
    try {
      const res = await api('/api/admin/env', { method: 'PUT', body: JSON.stringify(payload) });
      if (res.mysqlSyncResult && res.mysqlSyncResult.ok) {
        showToast(`.env tersimpan & MySQL cPanel tersinkron (${res.mysqlSyncResult.tables} tabel, ${res.mysqlSyncResult.rows} baris)!`);
      } else if (res.mysqlSyncResult && res.mysqlSyncResult.error) {
        showToast(`.env tersimpan, namun koneksi MySQL gagal: ${res.mysqlSyncResult.error}`, true);
      } else {
        showToast('Data .env berhasil disimpan & disinkronkan ke website!');
      }
      loadSettings();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = orig; }
    }
  });

  $('#btnTestMysqlSync')?.addEventListener('click', async () => {
    const btn = $('#btnTestMysqlSync');
    const ef = $('#envForm');
    if (!ef) return;
    const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Menghubungkan MySQL cPanel...'; }
    const payload = Object.fromEntries(new FormData(ef).entries());
    try {
      const res = await api('/api/admin/env/test-mysql', { method: 'POST', body: JSON.stringify(payload) });
      showToast(`MySQL cPanel TERHUBUNG (${res.database})! ${res.tables} tabel & ${res.rows} baris berhasil disinkron ke phpMyAdmin.`);
      loadSettings();
    } catch (err) {
      showToast(`Koneksi MySQL gagal: ${err.message}`, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = orig; }
    }
  });

  let cameraPreviewActive = false;
  let adminWebRtcPreview = null;

  function stopAdminWebRtcPreview() {
    if (adminWebRtcPreview) {
      adminWebRtcPreview.destroy();
      adminWebRtcPreview = null;
    }
    const v = $('#poCameraPreviewVideo');
    const img = $('#poCameraPreviewImg');
    if (v) v.hidden = true;
    if (img) img.hidden = false;
  }

  let cameraInfoInFlight = false;
  async function loadCameraBoxInfo() {
    if (cameraInfoInFlight) return;
    cameraInfoInFlight = true;
    try {
      const info = await api('/api/admin/camera/info');
      const lanUrl = (info.lanUrls && info.lanUrls[0]) || `${window.location.origin}/vmix-mobile/?pin=${info.pin}`;
      const lanEl = $('#poCamLanUrl');
      if (lanEl) lanEl.textContent = lanUrl;
      const openLink = $('#poCamOpenLink');
      if (openLink) openLink.href = `/vmix-mobile/?pin=${encodeURIComponent(info.pin)}`;

      const pt = info.publicTunnel || {};
      const pubEl = $('#poCamPublicUrl');
      const waBtn = $('#poCamWaBtn');
      const shareUrl = pt.cameraUrl || lanUrl;

      if (pubEl) {
        if (pt.cameraUrl) {
          pubEl.textContent = pt.cameraUrl;
          pubEl.style.color = '#15803d';
        } else if (pt.status === 'starting') {
          pubEl.textContent = 'Menghubungkan tunnel HTTPS (4G/Internet)...';
          pubEl.style.color = '#0369a1';
        } else {
          pubEl.textContent = pt.error ? `Offline (${pt.error}) — klik "🔄 Link Internet"` : 'Belum aktif — klik "🔄 Link Internet"';
          pubEl.style.color = '#b91c1c';
        }
      }
      if (waBtn) {
        const waText = encodeURIComponent(`Link Siaran Langsung Reporter TV Maluku Online (Kualitas HD 30fps seperti Facebook Live):\n${shareUrl}`);
        waBtn.href = `https://wa.me/?text=${waText}`;
      }

      const badge = $('#poCamLiveBadge');
      const meta = $('#poCamMeta');
      const previewImg = $('#poCameraPreviewImg');
      const previewVideo = $('#poCameraPreviewVideo');

      if (info.live) {
        if (badge) {
          badge.textContent = info.mode === 'webrtc' ? '● LIVE HD' : '● LIVE HP';
          badge.classList.add('live');
        }
        if (meta) {
          const modeLabel = info.mode === 'webrtc' ? `${info.resolution || '720p HD'} • 30 FPS WebRTC` : `${info.fps || 10} FPS`;
          meta.textContent = `Terhubung & Terbaca di DB Playout: ${info.label} (${modeLabel})`;
        }

        if (info.mode === 'webrtc' && window.TvWebRtcViewer && previewVideo) {
          const camId = info.activeCamId || 'vmix-hp';
          if (previewImg && !previewImg.hidden) {
            const snapBase = info.snapshotUrl || `/api/camera/snapshot.jpg?cam=${encodeURIComponent(camId)}`;
            const sep = snapBase.includes('?') ? '&' : '?';
            previewImg.src = `${snapBase}${sep}t=${Date.now()}`;
          }
          if (!adminWebRtcPreview || adminWebRtcPreview.camId !== camId) {
            stopAdminWebRtcPreview();
            adminWebRtcPreview = window.TvWebRtcViewer.create(camId, previewVideo, {
              muted: true,
              onStream: (stream) => {
                previewVideo.hidden = !stream;
                if (previewImg) previewImg.hidden = true;
              },
              onOffline: () => stopAdminWebRtcPreview()
            });
          }
          cameraPreviewActive = true;
        } else if (previewImg && !cameraPreviewActive) {
          stopAdminWebRtcPreview();
          const sep = info.streamUrl.includes('?') ? '&' : '?';
          previewImg.onerror = () => { cameraPreviewActive = false; };
          previewImg.src = `${info.streamUrl}${sep}t=${Date.now()}`;
          cameraPreviewActive = true;
        }
      } else {
        if (badge) {
          badge.textContent = 'STANDBY';
          badge.classList.remove('live');
        }
        if (meta) meta.textContent = `PIN Studio: ${info.pin} • Kirim link HTTPS ke HP Reporter di luar studio`;
        stopAdminWebRtcPreview();
        if (previewImg && cameraPreviewActive) {
          previewImg.src = `/api/camera/snapshot.jpg?t=${Date.now()}`;
          cameraPreviewActive = false;
        }
      }
    } catch (err) {
      const pubEl = $('#poCamPublicUrl');
      const lanEl = $('#poCamLanUrl');
      if (pubEl && pubEl.textContent.includes('Menyiapkan')) {
        pubEl.textContent = 'Server belum di-restart! Tekan Ctrl+C lalu jalankan npm start';
        pubEl.style.color = '#b91c1c';
      }
      if (lanEl && lanEl.textContent.includes('Memuat')) {
        lanEl.textContent = `${window.location.origin}/vmix-mobile/?pin=123456`;
      }
    } finally {
      cameraInfoInFlight = false;
    }
  }

  async function pushCameraToPlayout(playNow) {
    const title = ($('#poCamTitle')?.value || '').trim();
    const customUrl = ($('#poCamCustomUrl')?.value || '').trim();
    try {
      const data = await api('/api/admin/playout/camera-input', {
        method: 'POST',
        body: JSON.stringify({
          title: title === 'Siaran Langsung Kamera HP' ? '' : title,
          stream_url: customUrl || '',
          duration_sec: 3600,
          play_now: !!playNow
        })
      });
      renderPlayout(data);
      showToast(playNow ? 'Kamera HP HD (30fps) sekarang ON AIR di Channel 1!' : 'Kamera HP dimasukkan ke Rundown Channel 1!');
    } catch (err) {
      showToast(err.message, true);
    }
  }

  $('#addNewsBtn').addEventListener('click', () => openNewsForm(null));
  $('#addScheduleBtn').addEventListener('click', () => openScheduleForm(null));
  $('#addVodBtn').addEventListener('click', () => openVodForm(null));
  $('#addAdminBtn').addEventListener('click', () => openUserForm(null));
  $('#addPlayoutMediaBtn').addEventListener('click', openPlayoutMediaModal);
  $('#poMediaSelectAll')?.addEventListener('change', (e) => {
    const checked = e.target.checked;
    const mediaList = state.playoutMedia || [];
    selectedPlayoutMediaIds.clear();
    if (checked) {
      mediaList.forEach((m) => selectedPlayoutMediaIds.add(m.id));
    }
    $$('.po-media-chk').forEach((chk) => { chk.checked = checked; });
    updatePlayoutMediaSelectionUi();
  });
  $('#poBulkDelSelectedBtn')?.addEventListener('click', async () => {
    const ids = Array.from(selectedPlayoutMediaIds);
    if (!ids.length) return;
    if (!confirm(`Hapus ${ids.length} klip terpilih dari "Menambahkan untuk Channel 1"?`)) return;
    try {
      const res = await api('/api/admin/playout/media/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids })
      });
      selectedPlayoutMediaIds.clear();
      showToast(`Berhasil menghapus ${res.deletedCount || ids.length} klip terpilih!`);
      loadPlayout();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $('#poBulkDelAllBtn')?.addEventListener('click', async () => {
    const total = (state.playoutMedia || []).length;
    if (!total) return;
    if (!confirm(`Yakin ingin menghapus SEMUA (${total}) klip di "Menambahkan untuk Channel 1"?`)) return;
    try {
      const res = await api('/api/admin/playout/media/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ all: true })
      });
      selectedPlayoutMediaIds.clear();
      showToast(`Semua klip (${res.deletedCount || total}) berhasil dihapus!`);
      loadPlayout();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $('#poCamAddBtn')?.addEventListener('click', () => pushCameraToPlayout(false));
  $('#poCamLiveNowBtn')?.addEventListener('click', () => pushCameraToPlayout(true));
  $('#poCamCopyBtn')?.addEventListener('click', async () => {
    const pubTxt = $('#poCamPublicUrl')?.textContent || '';
    const lanTxt = $('#poCamLanUrl')?.textContent || '';
    const txt = pubTxt.startsWith('https://') ? pubTxt : lanTxt;
    if (!txt) return;
    try {
      await navigator.clipboard.writeText(txt);
      showToast(pubTxt.startsWith('https://')
        ? 'Link HTTPS Luar Studio disalin! Bisa langsung dibuka di HP (4G/5G).'
        : 'Link Kamera HP disalin!');
    } catch {
      showToast(`Salin manual: ${txt}`);
    }
  });
  $('#poCamTunnelBtn')?.addEventListener('click', async () => {
    const btn = $('#poCamTunnelBtn');
    const pubEl = $('#poCamPublicUrl');
    if (btn) btn.disabled = true;
    if (pubEl) pubEl.textContent = 'Membuat link HTTPS publik (tunggu 5-10 detik)...';
    try {
      const data = await api('/api/admin/camera/tunnel/start', { method: 'POST' });
      showToast(`Link Internet aktif: ${data.cameraUrl}`);
      loadCameraBoxInfo();
    } catch (err) {
      showToast(err.message, true);
      loadCameraBoxInfo();
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $$('[data-po-cmd]').forEach((b) => b.addEventListener('click', () => sendPlayoutControl(b.dataset.poCmd)));
  $('#poToggleSync').addEventListener('click', () => sendPlayoutControl('toggle_enabled'));
  $('#poToggleLoop').addEventListener('click', () => sendPlayoutControl('toggle_loop'));
  $('#poToggleAutoLive')?.addEventListener('click', () => sendPlayoutControl('toggle_auto_live'));
  $('#poLiveTerkiniBtn')?.addEventListener('click', openLiveTerkiniModal);
  $('#poStandbyBtn')?.addEventListener('click', openStandbyPhotoModal);

  // Inline Standby Photo Panel bindings (zero modal popup — stays inside Playout for live monitoring!)
  $('#poSbInlineClose')?.addEventListener('click', () => {
    const p = $('#poStandbyInlinePanel');
    if (p) p.hidden = true;
    sbInlineUserClosed = true;
  });
  $('#poSbInlineToggleBtn')?.addEventListener('click', () => {
    const currentlyOn = !!(state.playoutStandby && state.playoutStandby.enabled);
    saveStandbyInline(!currentlyOn);
  });
  $('#poSbInlineSaveBtn')?.addEventListener('click', () => saveStandbyInline(null));
  $('#poSbInlineUrl')?.addEventListener('input', (e) => {
    const img = $('#poSbInlineImg');
    if (img && e.target.value.trim()) img.src = e.target.value.trim();
  });
  $('#poSbInlineFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const url = await uploadImageFile(file);
      if ($('#poSbInlineUrl')) $('#poSbInlineUrl').value = url;
      if ($('#poSbInlineImg')) $('#poSbInlineImg').src = url;
      await saveStandbyInline(null);
    } catch (err) {
      showToast(err.message, true);
    }
    e.target.value = '';
  });
  $('#poSbInlineAudioFile')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const st = $('#poSbInlineAudioStatus');
    if (st) st.textContent = `Mengunggah ${file.name}... 0%`;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/admin/upload-audio', true);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && st) {
        st.textContent = `Mengunggah musik... ${Math.round((ev.loaded / ev.total) * 100)}%`;
      }
    };
    xhr.onload = async () => {
      try {
        const res = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && res.url) {
          if ($('#poSbInlineAudioUrl')) $('#poSbInlineAudioUrl').value = res.url;
          const p = $('#poSbInlineAudioPlayer');
          if (p) { p.src = res.url; p.dataset.src = res.url; p.hidden = false; }
          if (st) st.textContent = '✓ Musik siap!';
          await saveStandbyInline(null);
        } else {
          if (st) st.textContent = '';
          showToast(res.error || 'Gagal mengunggah file musik.', true);
        }
      } catch {
        if (st) st.textContent = '';
      }
    };
    xhr.onerror = () => {
      if (st) st.textContent = '';
      showToast('Koneksi terputus saat mengunggah musik.', true);
    };
    const fd = new FormData();
    fd.append('audio', file);
    xhr.send(fd);
    e.target.value = '';
  });
  $('#poSbInlineAudioUrl')?.addEventListener('change', (e) => {
    const val = e.target.value.trim();
    const p = $('#poSbInlineAudioPlayer');
    if (p) {
      if (val) { p.src = val; p.dataset.src = val; p.hidden = false; }
      else { p.pause(); p.hidden = true; p.dataset.src = ''; }
    }
  });
  $('#poSbInlineAudioClear')?.addEventListener('click', () => {
    if ($('#poSbInlineAudioUrl')) $('#poSbInlineAudioUrl').value = '';
    const p = $('#poSbInlineAudioPlayer');
    if (p) { p.pause(); p.hidden = true; p.dataset.src = ''; }
    if ($('#poSbInlineAudioStatus')) $('#poSbInlineAudioStatus').textContent = '';
    saveStandbyInline(null);
  });
  $('#poSbInlineVolume')?.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    if ($('#poSbInlineVolVal')) $('#poSbInlineVolVal').textContent = `${v}%`;
    const p = $('#poSbInlineAudioPlayer');
    if (p) p.volume = Math.max(0, Math.min(1, v / 100));
  });
  $$('[data-sb-inline-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.sbInlinePreset;
      if ($('#poSbInlineUrl')) $('#poSbInlineUrl').value = url;
      if ($('#poSbInlineImg')) $('#poSbInlineImg').src = url;
    });
  });
  $('#poSbInlineAddCh1Btn')?.addEventListener('click', async () => {
    const title = ($('#poSbInlineTitle')?.value || 'STANDBY — SIARAN SEGERA DIMULAI').trim();
    const thumb = ($('#poSbInlineUrl')?.value || '/images/studio-live.jpg').trim();
    try {
      await api('/api/admin/playout/items', {
        method: 'POST',
        body: JSON.stringify({
          title,
          filename: 'STANDBY_FOTO_STUDIO.jpg',
          category: 'Standby Foto',
          media_type: 'studio',
          media_url: '',
          thumbnail_url: thumb,
          duration_sec: 60,
          play_now: false,
          save_to_library: true
        })
      });
      showToast('Foto Standby berhasil dimasukkan ke Rundown Channel 1!');
      loadPlayout();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('#crudModalClose').addEventListener('click', closeCrudModal);
  $('#crudModal').addEventListener('click', (e) => {
    if (e.target === $('#crudModal')) closeCrudModal();
  });

  $('#crudModalForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!currentModalHandler) return;
    try {
      await currentModalHandler(new FormData(e.target));
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // ============================================================
  // vMix / OBS INPUT & YOUTUBE / FACEBOOK LIVE OUTPUT
  // ============================================================
  let bioLoadedOutputsOnce = false;
  let vcamStream = null;
  let vcamSse = null;
  let vcamHeartbeat = null;
  const vcamPeers = new Map();

  let bioVmixMobileViewer = null;
  function stopBioVmixMobilePreview() {
    if (bioVmixMobileViewer) {
      bioVmixMobileViewer.destroy();
      bioVmixMobileViewer = null;
    }
  }

  async function loadBroadcastIo(silent = false) {
    try {
      const data = await api('/api/admin/broadcast/io');
      $('#bioRtmpServerUrl').textContent = data.rtmpServerUrl;
      $('#bioCleanOutUrl').textContent = data.cleanOutUrl;
      $('#bioCleanOutLanUrl').textContent = data.cleanOutLanUrl;

      const ing = data.rtmpIngest || {};
      const vm = data.vmixMobile || {};
      const stEl = $('#bioRtmpStatus');
      if (stEl) {
        if (ing.status === 'LIVE') {
          stEl.textContent = '● LIVE vMix/OBS';
          stEl.className = 'status-pill live';
        } else if (vm.live) {
          stEl.textContent = '● LIVE vMix MOBILE';
          stEl.className = 'status-pill live';
        } else if (ing.status === 'LISTENING') {
          stEl.textContent = 'MENUNGGU vMix/OBS';
          stEl.className = 'status-pill ok';
        } else {
          stEl.textContent = data.isHosted ? 'SIAP vMix MOBILE' : (ing.status || 'STOPPED');
          stEl.className = data.isHosted ? 'status-pill ok' : 'status-pill off';
        }
      }
      const logEl = $('#bioRtmpLog');
      if (logEl) {
        if (ing.status === 'LIVE') {
          logEl.textContent = `${ing.lastLog || 'LIVE RTMP vMix/OBS'} [FPS: ${ing.fps || '-'} • Bitrate: ${ing.bitrate || '-'}]`;
        } else if (vm.live) {
          logEl.textContent = `● Terhubung dari vMix Mobile (${vm.label} • ${vm.resolution || '720p HD'} • 30 FPS) — Klik "Masuk Ch 1" atau "Tayangkan ON AIR"!`;
        } else if (data.isHosted) {
          logEl.textContent = `Terhubung ke vMix Mobile (${vm.appUrl}) • Receiver vMix/OBS PC: ${vm.receiverUrl}`;
        } else {
          logEl.textContent = ing.lastLog || 'Siap menerima stream RTMP dari vMix / OBS atau vMix Mobile.';
        }
      }

      // Auto-preview live vMix Mobile feed inside the existing 16:9 Full HD monitor when local PC VirtualCam is idle!
      if (!vcamStream) {
        const vEl = $('#bioVcamVideo');
        const vSt = $('#bioVcamStatus');
        const vBadge = $('#bioVcamResBadge');
        if (vm.live && window.TvWebRtcViewer && vEl) {
          if (vSt) {
            vSt.textContent = '● LIVE vMix MOBILE';
            vSt.className = 'status-pill live';
          }
          if (vBadge) {
            vBadge.textContent = `vMix Mobile • ${vm.label} • ${vm.resolution || '720p HD'} • 16:9`;
          }
          if (!bioVmixMobileViewer || bioVmixMobileViewer.camId !== vm.camId) {
            stopBioVmixMobilePreview();
            bioVmixMobileViewer = window.TvWebRtcViewer.create(vm.camId, vEl, {
              muted: true,
              onStream: (stream) => {
                vEl.hidden = !stream;
              },
              onOffline: () => {
                stopBioVmixMobilePreview();
                vEl.hidden = false;
                if (vSt) { vSt.textContent = 'STANDBY'; vSt.className = 'status-pill off'; }
              }
            });
          }
        } else {
          stopBioVmixMobilePreview();
          if (vEl) vEl.hidden = false;
          if (vSt && vSt.textContent.includes('MOBILE')) {
            vSt.textContent = 'STANDBY';
            vSt.className = 'status-pill off';
          }
          if (vBadge && vBadge.textContent.includes('vMix Mobile')) {
            vBadge.textContent = 'Full HD 1920 × 1080 • 16:9';
          }
        }
      }

      // Render Output Cards once (or update only runtime status/telemetry while user edits Stream Keys!)
      if (!bioLoadedOutputsOnce || !silent) {
        bioLoadedOutputsOnce = true;
        renderBroadcastOutputs(data.outputs || []);
      } else {
        updateBroadcastOutputsRuntime(data.outputs || []);
      }
    } catch (err) {
      if (!silent) showToast(err.message, true);
    }
  }

  function renderBroadcastOutputs(outputs) {
    const grid = $('#bioOutputsGrid');
    if (!grid) return;
    grid.innerHTML = outputs
      .map((o) => {
        const rt = o.runtime || {};
        const icon = o.platform === 'youtube' ? '🔴' : o.platform === 'facebook' ? '🔵' : '📡';
        const isLive = rt.status === 'LIVE' || rt.status === 'STARTING';
        return `
        <form class="bio-out-card ${esc(o.platform)}" data-bio-out-form="${o.id}">
          <div class="bio-out-head">
            <strong>${icon} ${esc(o.name)}</strong>
            <span class="status-pill ${rt.status === 'LIVE' ? 'live' : rt.status === 'STARTING' ? 'ok' : 'off'}" id="bioOutBadge-${o.id}">
              ${esc(rt.status || 'STOPPED')}
            </span>
          </div>
          <div class="form-group">
            <label>Server RTMP / RTMPS URL</label>
            <input type="text" name="rtmp_url" value="${esc(o.rtmp_url)}" required />
          </div>
          <div class="form-group">
            <label>Stream Key (${o.platform === 'youtube' ? 'YouTube Studio' : o.platform === 'facebook' ? 'Facebook Live Producer' : 'RTMP Key'})</label>
            <input type="password" name="stream_key" value="${esc(o.stream_key)}" placeholder="Tempel Stream Key di sini..." autocomplete="off" />
          </div>
          <div class="form-grid">
            <div class="form-group">
              <label>Resolusi</label>
              <select name="resolution">
                <option value="1280x720" ${o.resolution === '1280x720' ? 'selected' : ''}>720p HD (1280×720)</option>
                <option value="1920x1080" ${o.resolution === '1920x1080' ? 'selected' : ''}>1080p Full HD</option>
                <option value="854x480" ${o.resolution === '854x480' ? 'selected' : ''}>480p Hemat</option>
              </select>
            </div>
            <div class="form-group">
              <label>Bitrate Video</label>
              <select name="video_bitrate">
                <option value="2500k" ${o.video_bitrate === '2500k' ? 'selected' : ''}>2500 kbps (Standar)</option>
                <option value="4500k" ${o.video_bitrate === '4500k' ? 'selected' : ''}>4500 kbps (HD Tajam)</option>
                <option value="1500k" ${o.video_bitrate === '1500k' ? 'selected' : ''}>1500 kbps (Jaringan Lemah)</option>
              </select>
            </div>
          </div>
          <label class="switch-label" style="font-size:12.5px;">
            <input type="checkbox" name="is_enabled" ${o.is_enabled ? 'checked' : ''} />
            <span>Ikutkan dalam "GO LIVE SEMUA"</span>
          </label>
          <div class="bio-telemetry" id="bioOutTel-${o.id}">
            ${isLive ? `ON AIR • Sumber: ${esc(rt.currentSource)} • FPS: ${esc(rt.fps || '-')} • ${esc(rt.bitrate || '-')}` : esc(rt.lastLog || 'Siap live. Masukkan Stream Key lalu klik Simpan & Mulai Live.')}
          </div>
          <div class="btn-row">
            <button type="submit" class="btn-outline btn-sm">💾 Simpan</button>
            <button type="button" class="btn-primary btn-sm" data-bio-start="${o.id}">▶ Mulai Live</button>
            <button type="button" class="btn-danger btn-sm" data-bio-stop="${o.id}">⏹ Stop</button>
          </div>
        </form>`;
      })
      .join('');

    grid.querySelectorAll('[data-bio-out-form]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = Number(form.dataset.bioOutForm);
        const fd = new FormData(form);
        const payload = Object.fromEntries(fd.entries());
        payload.is_enabled = form.is_enabled.checked;
        try {
          await api(`/api/admin/broadcast/outputs/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast('Konfigurasi output live disimpan!');
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });

    grid.querySelectorAll('[data-bio-start]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.bioStart);
        // Auto-save form first so newly pasted Stream Key is immediately saved before starting!
        const form = grid.querySelector(`[data-bio-out-form="${id}"]`);
        if (form) {
          const payload = Object.fromEntries(new FormData(form).entries());
          payload.is_enabled = form.is_enabled.checked;
          await api(`/api/admin/broadcast/outputs/${id}`, { method: 'PUT', body: JSON.stringify(payload) }).catch(() => {});
        }
        try {
          await api(`/api/admin/broadcast/outputs/${id}/start`, { method: 'POST' });
          showToast('Playout OUT mulai menyambung ke server Live!');
          loadBroadcastIo(true);
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });

    grid.querySelectorAll('[data-bio-stop]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.bioStop);
        await api(`/api/admin/broadcast/outputs/${id}/stop`, { method: 'POST' });
        showToast('Siaran output dihentikan.');
        loadBroadcastIo(true);
      });
    });
  }

  function updateBroadcastOutputsRuntime(outputs) {
    outputs.forEach((o) => {
      const rt = o.runtime || {};
      const b = document.getElementById(`bioOutBadge-${o.id}`);
      const t = document.getElementById(`bioOutTel-${o.id}`);
      if (b) {
        b.textContent = rt.status || 'STOPPED';
        b.className = `status-pill ${rt.status === 'LIVE' ? 'live' : rt.status === 'STARTING' ? 'ok' : 'off'}`;
      }
      if (t) {
        if (rt.status === 'LIVE') {
          t.textContent = `● LIVE • ${rt.currentSource || 'Ch 1'} • FPS: ${rt.fps || '-'} • ${rt.bitrate || '-'} • ${rt.time || ''}`;
          t.style.color = '#4ade80';
        } else if (rt.status === 'ERROR') {
          t.textContent = `✕ ${rt.lastLog || 'Gagal konek RTMP. Periksa Stream Key.'}`;
          t.style.color = '#fca5a5';
        } else if (rt.status === 'STARTING') {
          t.textContent = `⏳ ${rt.lastLog || 'Menyambungkan ke server RTMP...'}`;
          t.style.color = '#fde047';
        } else if (rt.lastLog) {
          t.textContent = rt.lastLog;
          t.style.color = '#93c5fd';
        }
      }
    });
  }

  // Virtual Camera (vMix Video / OBS Virtual Camera) Direct WebRTC 30fps HD Capture -> Playout DB
  async function refreshVirtualCamDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      showToast('Browser tidak mendukung akses perangkat kamera lokal.', true);
      return;
    }
    try {
      // Request brief permission so device labels (vMix Video, OBS Virtual Camera) become visible
      const tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }).catch(() => null);
      if (tmp) tmp.getTracks().forEach((t) => t.stop());
      const devs = await navigator.mediaDevices.enumerateDevices();
      const vids = devs.filter((d) => d.kind === 'videoinput');
      const auds = devs.filter((d) => d.kind === 'audioinput');
      $('#bioVcamVideoSelect').innerHTML = vids.length
        ? vids.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Kamera ${i + 1}`)}</option>`).join('')
        : '<option value="">Tidak ada kamera ditemukan</option>';
      $('#bioVcamAudioSelect').innerHTML = auds.length
        ? auds.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Audio ${i + 1}`)}</option>`).join('')
        : '<option value="">Audio Default</option>';
      showToast(`Ditemukan ${vids.length} kamera & ${auds.length} audio (termasuk vMix/OBS jika aktif).`);
    } catch (err) {
      showToast(`Gagal membaca perangkat: ${err.message}`, true);
    }
  }

  async function startVirtualCamBroadcast() {
    stopBioVmixMobilePreview();
    stopVirtualCamBroadcast(false);
    const vId = $('#bioVcamVideoSelect').value;
    const aId = $('#bioVcamAudioSelect').value;
    try {
      // Request true Full HD 1080p (1920x1080) 16:9 at 30fps from vMix Video / OBS Virtual Camera
      const videoConstraints = {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        aspectRatio: { ideal: 16 / 9 },
        frameRate: { ideal: 30, max: 60 }
      };
      if (vId) videoConstraints.deviceId = { exact: vId };

      vcamStream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: aId
          ? { deviceId: { exact: aId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false }
          : { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      });
      const vEl = $('#bioVcamVideo');
      vEl.srcObject = vcamStream;
      await vEl.play();

      const updateResLabel = () => {
        const w = vEl.videoWidth || 1920;
        const h = vEl.videoHeight || 1080;
        const badge = $('#bioVcamResBadge');
        if (badge) badge.textContent = `Full HD ${w} × ${h} • 16:9 • 30 FPS`;
      };
      vEl.onloadedmetadata = updateResLabel;
      updateResLabel();

      const info = await api('/api/admin/camera/info');
      const rawPin = info.pin || '123456';
      const pin = encodeURIComponent(rawPin);
      const camId = 'vmix-vcam';
      const rawTitle = 'Live Studio vMix / OBS Full HD';
      const title = encodeURIComponent(rawTitle);
      const iceServers = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' }
      ];

      // Join via hosting-proof HTTP polling signaling (works on cPanel LiteSpeed over HTTPS port 443!)
      const joinData = await api('/api/webrtc/join', {
        method: 'POST',
        body: JSON.stringify({
          role: 'broadcaster',
          cam: camId,
          pin: rawPin,
          label: rawTitle,
          fps: 30,
          res: '1920x1080 Full HD'
        })
      });
      let vcamLastId = Number(joinData.lastId || 0);
      const vcamCanvas = document.createElement('canvas');
      const vcamCtx = vcamCanvas.getContext('2d', { alpha: false });
      let vcamFrameBusy = false;

      const pushVcamFrame = () => {
        if (!vcamStream || vcamFrameBusy) return;
        vcamFrameBusy = true;
        const postBuf = (blob) => {
          fetch(`/api/webrtc/heartbeat?pin=${pin}&cam=${camId}&label=${title}&fps=30&res=1920x1080%20Full%20HD`, {
            method: 'POST',
            headers: { 'Content-Type': 'image/jpeg' },
            body: blob || new Uint8Array(0)
          }).catch(() => {}).finally(() => { vcamFrameBusy = false; });
        };
        if (vEl.readyState >= 2) {
          vcamCanvas.width = 854;
          vcamCanvas.height = 480;
          vcamCtx.drawImage(vEl, 0, 0, 854, 480);
          vcamCanvas.toBlob((blob) => postBuf(blob), 'image/jpeg', 0.78);
        } else {
          postBuf(null);
        }
      };

      const pollVcamSignals = async () => {
        if (!vcamStream) return;
        try {
          const res = await fetch(`/api/webrtc/poll?role=broadcaster&cam=${camId}&pin=${pin}&since=${vcamLastId}`, { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            if (typeof data.lastId === 'number' && data.lastId > vcamLastId) vcamLastId = data.lastId;
            for (const msg of data.messages || []) {
              if (msg.type === 'viewer_join' && msg.viewerId) {
                if (vcamPeers.has(msg.viewerId)) {
                  try { vcamPeers.get(msg.viewerId).close(); } catch {}
                }
                const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 4 });
                vcamPeers.set(msg.viewerId, pc);
                for (const tr of vcamStream.getTracks()) {
                  const sender = pc.addTrack(tr, vcamStream);
                  if (tr.kind === 'video' && sender.getParameters && sender.setParameters) {
                    try {
                      const p = sender.getParameters();
                      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
                      p.encodings[0].maxBitrate = 4_500_000;
                      p.encodings[0].maxFramerate = 30;
                      p.degradationPreference = 'maintain-resolution';
                      await sender.setParameters(p);
                    } catch {}
                  }
                }
                const vcamIceBatch = [];
                let vcamIceTimer = null;
                const flushVcamIce = () => {
                  clearTimeout(vcamIceTimer);
                  vcamIceTimer = null;
                  if (!vcamStream || !vcamIceBatch.length) return;
                  const list = vcamIceBatch.splice(0, vcamIceBatch.length);
                  fetch('/api/webrtc/signal', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ pin: rawPin, cam: camId, from: 'broadcaster', viewerId: msg.viewerId, type: 'ice_batch', candidates: list })
                  }).catch(() => {});
                };
                pc.onicecandidate = (e) => {
                  if (e.candidate) {
                    vcamIceBatch.push(e.candidate);
                    if (!vcamIceTimer) vcamIceTimer = setTimeout(flushVcamIce, 450);
                  } else {
                    flushVcamIce();
                  }
                };
                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);
                await fetch('/api/webrtc/signal', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ pin: rawPin, cam: camId, from: 'broadcaster', viewerId: msg.viewerId, type: 'offer', sdp: pc.localDescription })
                });
              } else if (msg.type === 'answer' && msg.viewerId && vcamPeers.has(msg.viewerId)) {
                await vcamPeers.get(msg.viewerId).setRemoteDescription(new RTCSessionDescription(msg.sdp)).catch(() => {});
              } else if (msg.type === 'ice_batch' && msg.viewerId && Array.isArray(msg.candidates) && vcamPeers.has(msg.viewerId)) {
                for (const c of msg.candidates) {
                  await vcamPeers.get(msg.viewerId).addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
                }
              } else if (msg.type === 'ice' && msg.viewerId && vcamPeers.has(msg.viewerId)) {
                await vcamPeers.get(msg.viewerId).addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
              } else if (msg.type === 'viewer_leave' && vcamPeers.has(msg.viewerId)) {
                try { vcamPeers.get(msg.viewerId).close(); } catch {}
                vcamPeers.delete(msg.viewerId);
              }
            }
          }
        } catch {}
        if (vcamStream) {
          vcamSse = setTimeout(pollVcamSignals, 1500);
        }
      };

      pushVcamFrame();
      // Gentle 2.5s heartbeat/frame push -> 100% safe from Rumahweb CSF Anti-DDoS while WebRTC carries 30fps Full HD!
      vcamHeartbeat = setInterval(pushVcamFrame, 2500);
      pollVcamSignals();

      const st = $('#bioVcamStatus');
      st.textContent = '● LIVE FULL HD 1080p';
      st.className = 'status-pill live';
      showToast('Virtual Camera vMix/OBS aktif Full HD 1920×1080 (HTTPS) & langsung masuk Playout -> Halaman Utama!');
    } catch (err) {
      showToast(`Gagal membuka Virtual Camera: ${err.message}`, true);
    }
  }

  function stopVirtualCamBroadcast(notify = true) {
    clearInterval(vcamHeartbeat);
    clearTimeout(vcamSse);
    vcamSse = null;
    for (const pc of vcamPeers.values()) { try { pc.close(); } catch {} }
    vcamPeers.clear();
    if (vcamStream) { vcamStream.getTracks().forEach((t) => t.stop()); vcamStream = null; }
    const vEl = $('#bioVcamVideo');
    if (vEl) vEl.srcObject = null;
    const st = $('#bioVcamStatus');
    if (st) { st.textContent = 'STANDBY'; st.className = 'status-pill off'; }
    if (notify) {
      fetch('/api/camera/stop?cam=vmix-vcam', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
      showToast('Input Virtual Camera dihentikan.');
    }
  }

  $('#bioStartRtmpBtn')?.addEventListener('click', async () => {
    try {
      await api('/api/admin/broadcast/rtmp-ingest/start', {
        method: 'POST',
        body: JSON.stringify({ stream_key: $('#bioRtmpKey').value.trim(), title: $('#bioRtmpTitle').value.trim() })
      });
      showToast('Penerima RTMP vMix/OBS aktif! Silakan klik Start Stream di vMix/OBS.');
      loadBroadcastIo(true);
    } catch (err) { showToast(err.message, true); }
  });

  $('#bioStopRtmpBtn')?.addEventListener('click', async () => {
    await api('/api/admin/broadcast/rtmp-ingest/stop', { method: 'POST' });
    showToast('Penerima RTMP dihentikan.');
    loadBroadcastIo(true);
  });

  $('#bioPushRtmpCh1Btn')?.addEventListener('click', async () => {
    try {
      await api('/api/admin/broadcast/input-to-playout', {
        method: 'POST',
        body: JSON.stringify({ title: $('#bioRtmpTitle').value.trim(), media_type: 'hls', play_now: false })
      });
      showToast('Input vMix/OBS dimasukkan ke antrean Channel 1!');
    } catch (err) { showToast(err.message, true); }
  });

  $('#bioRtmpOnAirBtn')?.addEventListener('click', async () => {
    try {
      await api('/api/admin/broadcast/input-to-playout', {
        method: 'POST',
        body: JSON.stringify({ title: $('#bioRtmpTitle').value.trim(), media_type: 'hls', play_now: true })
      });
      showToast('Input vMix/OBS sekarang ON AIR di Channel 1!');
    } catch (err) { showToast(err.message, true); }
  });

  $('#bioRefreshDevicesBtn')?.addEventListener('click', refreshVirtualCamDevices);
  $('#bioStartVcamBtn')?.addEventListener('click', startVirtualCamBroadcast);
  $('#bioStopVcamBtn')?.addEventListener('click', () => stopVirtualCamBroadcast(true));
  $('#bioVcamFsBtn')?.addEventListener('click', () => {
    const wrap = $('#bioVcamPreviewWrap');
    if (!wrap) return;
    if (!document.fullscreenElement) wrap.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.();
  });
  $('#bioVcamOnAirBtn')?.addEventListener('click', async () => {
    try {
      await api('/api/admin/broadcast/input-to-playout', {
        method: 'POST',
        body: JSON.stringify({ title: 'Live Studio vMix / OBS VirtualCam', media_type: 'camera', media_url: 'webrtc://vmix-vcam', play_now: true })
      });
      showToast('Virtual Camera vMix/OBS sekarang ON AIR di Channel 1!');
    } catch (err) { showToast(err.message, true); }
  });

  $('#bioStartAllOutBtn')?.addEventListener('click', async () => {
    // Save all output forms first
    for (const form of $$('[data-bio-out-form]')) {
      const id = Number(form.dataset.bioOutForm);
      const payload = Object.fromEntries(new FormData(form).entries());
      payload.is_enabled = form.is_enabled.checked;
      await api(`/api/admin/broadcast/outputs/${id}`, { method: 'PUT', body: JSON.stringify(payload) }).catch(() => {});
    }
    try {
      await api('/api/admin/broadcast/outputs/start-all', { method: 'POST' });
      showToast('Multistream YouTube & Facebook Live mulai menyambung!');
      loadBroadcastIo(true);
    } catch (err) { showToast(err.message, true); }
  });

  $('#bioStopAllOutBtn')?.addEventListener('click', async () => {
    await api('/api/admin/broadcast/outputs/stop-all', { method: 'POST' });
    showToast('Semua output live YouTube & Facebook dihentikan.');
    loadBroadcastIo(true);
  });

  $('#bioCopyRtmpUrl')?.addEventListener('click', () => {
    navigator.clipboard?.writeText($('#bioRtmpServerUrl').textContent).then(() => showToast('RTMP Server URL disalin!'));
  });
  $('#bioCopyCleanOut')?.addEventListener('click', () => {
    navigator.clipboard?.writeText($('#bioCleanOutUrl').textContent).then(() => showToast('Clean Program OUT URL disalin!'));
  });

  // ============================================================
  // REAL-TIME SECURITY MONITOR & INTRUSION NOTIFICATIONS
  // ============================================================
  let secMonitorTimer = null;
  let lastNotifiedAlertId = 0;

  function playSecurityBeep() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(660, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
    } catch {}
  }

  function startSecurityMonitor() {
    clearInterval(secMonitorTimer);
    const poll = async () => {
      if (!state.admin) return;
      try {
        const s = await api('/api/admin/security/summary');
        const pill = $('#topbarSecBtn');
        const sbBadge = $('#sbSecBadge');
        if (s.unreadCount > 0) {
          if (pill) {
            pill.textContent = `🚨 ${s.unreadCount} Ancaman Terdeteksi!`;
            pill.className = 'sec-pill-btn alert';
          }
          if (sbBadge) {
            sbBadge.textContent = String(s.unreadCount);
            sbBadge.hidden = false;
          }
          if (s.latestUnread && s.latestUnread.id > lastNotifiedAlertId) {
            const isFirstPoll = lastNotifiedAlertId === 0;
            lastNotifiedAlertId = s.latestUnread.id;
            const msg = `🚨 [${s.latestUnread.severity}] ${s.latestUnread.attack_type} dari IP ${s.latestUnread.ip_address} (${s.latestUnread.path}) — Diblokir otomatis!`;
            $('#secAlertBannerText').textContent = msg;
            $('#secAlertBanner').hidden = false;
            if (!isFirstPoll) {
              playSecurityBeep();
              showToast(msg, true);
              if (window.Notification && Notification.permission === 'granted') {
                new Notification('Peringatan Keamanan TV Maluku Online', { body: msg });
              }
            }
          }
        } else {
          if (pill) {
            pill.textContent = '🛡️ Sistem Aman';
            pill.className = 'sec-pill-btn safe';
          }
          if (sbBadge) sbBadge.hidden = true;
          $('#secAlertBanner').hidden = true;
        }
      } catch {}
    };
    poll();
    secMonitorTimer = setInterval(() => {
      if (!document.hidden) poll();
    }, 12000);
  }

  async function loadSecurityCenter(silent = false) {
    try {
      const data = await api('/api/admin/security/overview');
      $('#secKpiGrid').innerHTML = `
        <div class="kpi-card green">
          <div class="kpi-label">Status Firewall &amp; WAF</div>
          <div class="kpi-value" style="font-size:18px;margin-top:8px;">🛡️ ${esc(data.firewallStatus)}</div>
          <div class="kpi-sub">SQLi, XSS, Traversal, Brute-Force aktif</div>
        </div>
        <div class="kpi-card crimson">
          <div class="kpi-label">Notifikasi Ancaman Baru</div>
          <div class="kpi-value">${data.unreadCount}</div>
          <div class="kpi-sub">Belum dibaca dari ${data.totalAlerts} total deteksi</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Serangan Kritis Diblokir</div>
          <div class="kpi-value">${data.criticalCount}</div>
          <div class="kpi-sub">Database tetap aman terlindungi</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">IP Terblokir / Sesi Admin</div>
          <div class="kpi-value">${data.blockedCount} / ${data.activeSessions}</div>
          <div class="kpi-sub">IP diblokir / sesi admin aktif</div>
        </div>
      `;

      $('#secAlertsBody').innerHTML = (data.alerts || []).length
        ? data.alerts
            .map((a) => {
              const sevCls = a.severity === 'CRITICAL' ? 'sev-critical' : a.severity === 'HIGH' ? 'sev-high' : 'sev-medium';
              return `
              <tr style="${a.is_read ? '' : 'background:#fff1f2;font-weight:600;'}">
                <td>${esc(a.created_at)}</td>
                <td><span class="status-pill ${sevCls}">${esc(a.severity)}</span></td>
                <td><strong>${esc(a.attack_type)}</strong></td>
                <td><code>${esc(a.ip_address)}</code></td>
                <td title="${esc(a.path)}"><code>${esc(a.path)}</code></td>
                <td title="${esc(a.detail)}">${esc(a.detail)}</td>
                <td>
                  <button type="button" class="btn-danger btn-sm" data-quick-block="${esc(a.ip_address)}" data-quick-reason="${esc(a.attack_type)}">Blokir IP</button>
                </td>
              </tr>`;
            })
            .join('')
        : '<tr><td colspan="7" style="color:#059669;font-weight:600;">✓ Belum ada percobaan peretasan. Database aman!</td></tr>';

      $$('[data-quick-block]').forEach((b) =>
        b.addEventListener('click', async () => {
          const ip = b.dataset.quickBlock;
          if (!confirm(`Blokir alamat IP ${ip}?`)) return;
          try {
            await api('/api/admin/security/block-ip', {
              method: 'POST',
              body: JSON.stringify({ ip_address: ip, reason: b.dataset.quickReason, duration_minutes: 60 })
            });
            showToast(`IP ${ip} berhasil diblokir!`);
            loadSecurityCenter();
          } catch (err) { showToast(err.message, true); }
        })
      );

      $('#secBlockedIpsBody').innerHTML = (data.blockedIps || []).length
        ? data.blockedIps
            .map(
              (b) => `
            <tr>
              <td><code><strong>${esc(b.ip_address)}</strong></code></td>
              <td>${esc(b.reason)}</td>
              <td>${esc(b.expires_at || 'Permanen')}</td>
              <td><button type="button" class="btn-edit btn-sm" data-unblock-ip="${b.id}">Buka Blokir</button></td>
            </tr>`
            )
            .join('')
        : '<tr><td colspan="4" style="color:#64748b;">Tidak ada IP yang sedang diblokir.</td></tr>';

      $$('[data-unblock-ip]').forEach((b) =>
        b.addEventListener('click', async () => {
          await api(`/api/admin/security/block-ip/${b.dataset.unblockIp}`, { method: 'DELETE' });
          showToast('Blokir IP dibuka.');
          loadSecurityCenter();
        })
      );
    } catch (err) {
      if (!silent) showToast(err.message, true);
    }
  }

  $('#topbarSecBtn')?.addEventListener('click', () => switchTab('security'));
  $('#secBannerInspectBtn')?.addEventListener('click', () => switchTab('security'));
  $('#secBannerDismissBtn')?.addEventListener('click', () => { $('#secAlertBanner').hidden = true; });
  $('#secMarkReadBtn')?.addEventListener('click', async () => {
    await api('/api/admin/security/alerts/read-all', { method: 'POST' });
    showToast('Semua notifikasi keamanan ditandai sudah dibaca.');
    loadSecurityCenter();
  });
  $('#secEnableNotifBtn')?.addEventListener('click', async () => {
    if (!window.Notification) {
      showToast('Browser ini tidak mendukung Notifikasi Desktop.', true);
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      showToast('Notifikasi Desktop Aktif! Anda akan langsung diberi tahu bila ada serangan.');
      new Notification('TV Maluku Online Security', { body: 'Notifikasi deteksi peretasan aktif!' });
    } else {
      showToast('Izin notifikasi ditolak browser.', true);
    }
  });
  $('#secRevokeSessionsBtn')?.addEventListener('click', async () => {
    if (!confirm('Keluarkan semua sesi login admin di perangkat lain?')) return;
    const res = await api('/api/admin/security/revoke-other-sessions', { method: 'POST' });
    showToast(`${res.revoked} sesi perangkat lain telah dikeluarkan.`);
    loadSecurityCenter();
  });
  $('#blockIpForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = Object.fromEntries(new FormData(e.target).entries());
    try {
      await api('/api/admin/security/block-ip', { method: 'POST', body: JSON.stringify(payload) });
      e.target.reset();
      showToast(`IP ${payload.ip_address} berhasil diblokir!`);
      loadSecurityCenter();
    } catch (err) { showToast(err.message, true); }
  });

  $('#resetAnalyticsBtn')?.addEventListener('click', async () => {
    if (!confirm('Reset seluruh statistik penonton, kunjungan, klik, berita dibaca, dan tayangan VOD kembali ke 0?')) return;
    try {
      await api('/api/admin/analytics/reset', { method: 'POST' });
      showToast('Seluruh statistik berhasil direset ke 0!');
      loadOverview();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  bindUploadInputs(document);
  checkSession();
})();
