(() => {
  'use strict';

  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  const params = new URLSearchParams(location.search);
  const DEV_UID = params.get('dev') || '';
  const $ = (id) => document.getElementById(id);

  const S = {
    me: null,
    tab: 'home',
    ttsInit: false,
    stem: { file: null, url: '', duration: 0, channels: 0, start: 0, end: 0, mode: 'both', busy: false, peaks: [] },
    tts: { voice: '', speed: 'normal', character: 'normal', busy: false },
    pdf: { files: [], tab: 'images' },
    amount: 0,
    receipt: null,
  };

  // ---------- Helpers ----------
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function fmtSom(n) {
    return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }
  function fmtTime(sec) {
    sec = Math.max(0, Number(sec) || 0);
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  function fmtSize(bytes) {
    bytes = Number(bytes) || 0;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  function fmtDate(ts) {
    const d = new Date(Number(ts) || 0);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function haptic(type) {
    try {
      if (tg && tg.HapticFeedback) {
        if (type === 'success' || type === 'error' || type === 'warning') tg.HapticFeedback.notificationOccurred(type);
        else tg.HapticFeedback.impactOccurred(type || 'light');
      }
    } catch (e) {}
  }
  let toastTimer = null;
  function toast(msg, type) {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast show' + (type ? ' ' + type : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
    if (type === 'err') haptic('error');
  }
  function initials(name) {
    const s = String(name || 'U').trim();
    return s ? s[0].toUpperCase() : 'U';
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (tg && tg.initData) headers['x-telegram-init-data'] = tg.initData;
    if (DEV_UID) headers['x-dev-uid'] = DEV_UID;
    let body = opts.body;
    if (opts.json) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.json);
    }
    let res;
    try {
      res = await fetch(path, { method: opts.method || 'GET', headers, body });
    } catch (e) {
      throw Object.assign(new Error("Internet aloqasi yo'q. Qayta urinib ko'ring."), { status: 0 });
    }
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = null;
    }
    if (!res.ok || (data && data.ok === false)) {
      const err = Object.assign(new Error((data && data.message) || 'Xatolik yuz berdi. Qayta urinib ko\'ring.'), {
        status: res.status,
        data: data || {},
      });
      throw err;
    }
    return data;
  }

  function maybeSubscribe(e) {
    if (e && e.data && e.data.error === 'subscribe') {
      const links = (e.data.channels || [])
        .map((c) => `<a class="btn btn-primary btn-block" href="${esc(c.link)}" target="_blank" rel="noopener">${esc(c.title)}</a>`)
        .join('');
      openSheet("📌 Obuna bo'ling", `<p class="muted" style="margin:0 0 4px">${esc(e.data.message || '')}</p>${links}`);
      return true;
    }
    return false;
  }

  // ---------- Sheet ----------
  function openSheet(title, html) {
    $('sheetTitle').textContent = title;
    $('sheetBody').innerHTML = html;
    $('sheet').classList.remove('hidden');
    $('sheet').setAttribute('aria-hidden', 'false');
    updateBackButton();
  }
  function closeSheet() {
    $('sheet').classList.add('hidden');
    $('sheet').setAttribute('aria-hidden', 'true');
    updateBackButton();
  }
  function sheetOpen() {
    return !$('sheet').classList.contains('hidden');
  }

  // ---------- Navigation ----------
  function updateBackButton() {
    if (!tg || !tg.BackButton) return;
    try {
      if (sheetOpen() || S.tab !== 'home') tg.BackButton.show();
      else tg.BackButton.hide();
    } catch (e) {}
  }
  function switchTab(tab) {
    S.tab = tab;
    document.querySelectorAll('.screen').forEach((el) => el.classList.toggle('active', el.id === 'screen-' + tab));
    document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('active', el.dataset.tab === tab));
    window.scrollTo(0, 0);
    updateBackButton();
    if (tab === 'account') {
      loadMe().catch(() => {});
    }
    haptic('light');
  }

  // ---------- Load profile ----------
  async function loadMe() {
    S.me = await api('/api/app/me');
    renderAll();
    return S.me;
  }

  function renderAll() {
    if (!S.me) return;
    renderHome();
    renderTts();
    renderAccount();
  }

  // ---------- Home ----------
  function txRow(t, compact) {
    const icons = { deposit: '💳', transfer: '🔁', withdraw: '💸', tts: '🎤', cover: '🎵' };
    const sign = t.amount > 0 ? '+' : t.amount < 0 ? '−' : '';
    const cls = t.amount > 0 ? 'plus' : t.amount < 0 ? 'minus' : '';
    const badge = t.status && t.status !== 'approved' ? `<span class="badge ${esc(t.status)}">${t.status === 'pending' ? 'kutilmoqda' : 'rad etilgan'}</span>` : '';
    return (
      `<div class="list-row">` +
      `<div class="list-ic">${icons[t.kind] || '🧾'}</div>` +
      `<div class="list-main"><div class="list-title">${esc(t.title)}${badge}</div><div class="list-sub">${fmtDate(t.t)}</div></div>` +
      `<div class="list-amt ${cls}">${sign}${fmtSom(Math.abs(t.amount))} so'm</div>` +
      `</div>`
    );
  }

  function renderHome() {
    const me = S.me;
    const name = me.user.first_name || 'mehmon';
    $('homeGreeting').textContent = `Assalomu alaykum, ${name} 👋`;
    $('homeSub').textContent = 'Premium xizmatlar bir joyda — musiqani ajrating, ovoz yarating, PDF tayyorlang.';
    $('homeStats').innerHTML =
      `<div class="stat"><div class="stat-label">💳 Hisob</div><div class="stat-val accent">${fmtSom(me.account.balance)} so'm</div></div>` +
      `<div class="stat"><div class="stat-label">🎤 TTS limit</div><div class="stat-val">${fmtSom(me.tts.limit)} belgi</div></div>` +
      `<div class="stat"><div class="stat-label">🎁 Bepul sinov</div><div class="stat-val">${me.cover.free ? '♾' : me.cover.trialsLeft + ' ta'}</div></div>`;
    const av = me.user.photo_url;
    $('topAvatar').innerHTML = av ? `<img src="${esc(av)}" alt="">` : esc(initials(name));
    const recent = (me.tx || []).slice(0, 3);
    if (recent.length) {
      $('homeRecentWrap').classList.remove('hidden');
      $('homeRecent').innerHTML = recent.map((t) => txRow(t)).join('');
    } else {
      $('homeRecentWrap').classList.add('hidden');
    }
  }

  // ---------- TTS ----------
  function ttsCharCount(text) {
    return String(text || '').replace(/\s+/g, ' ').trim().length;
  }

  function renderTts() {
    const me = S.me;
    $('ttsFreeText').textContent = String(me.tts.free);
    if (!S.ttsInit) {
      S.tts.voice = 'builtin:' + me.settings.gender;
      S.tts.speed = me.settings.speed || 'normal';
      S.tts.character = me.settings.character || 'normal';
      S.ttsInit = true;
    }
    if (!me.voices.some((v) => v.id === S.tts.voice)) S.tts.voice = 'builtin:' + me.settings.gender;
    $('ttsVoices').innerHTML = me.voices
      .map((v) => {
        const em = v.builtin ? (v.gender === 'male' ? '👦' : '👧') : '🗣';
        return `<button class="voice-btn${v.id === S.tts.voice ? ' active' : ''}" type="button" data-voice="${esc(v.id)}"><span class="vem">${em}</span><span class="vname">${esc(v.name)}</span></button>`;
      })
      .join('');
    $('ttsSpeed').innerHTML = me.speeds
      .map((s) => `<button class="seg-btn${s.id === S.tts.speed ? ' active' : ''}" type="button" data-speed="${esc(s.id)}">${esc(s.label)}</button>`)
      .join('');
    $('ttsCharacter').innerHTML = me.characters
      .map((c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`)
      .join('');
    $('ttsCharacter').value = S.tts.character;
    updateTtsCounter();
  }

  function updateTtsCounter() {
    const me = S.me;
    if (!me) return;
    const len = ttsCharCount($('ttsText').value);
    const limit = me.tts.limit;
    const c = $('ttsCounter');
    c.textContent = `${len} / ${limit}`;
    c.classList.toggle('over', len > limit);
    const fill = $('ttsLimitFill');
    fill.style.width = Math.min(100, (len / Math.max(1, limit)) * 100) + '%';
    fill.classList.toggle('over', len > limit);
    $('ttsLimitText').textContent = `Bepul: ${me.tts.free} · Paket: ${me.tts.extra} belgi`;
    $('ttsLimitText').style.color = len > limit ? '#fda4af' : '';
  }

  async function runTts() {
    if (S.tts.busy) return;
    const text = $('ttsText').value.trim();
    if (!text) {
      toast('Avval matn yozing.', 'err');
      return;
    }
    const len = ttsCharCount(text);
    if (len > S.me.tts.limit) {
      toast('Matn limitdan oshdi. Pack sotib oling yoki matnni qisqartiring.', 'err');
      openPacksSheet();
      return;
    }
    S.tts.busy = true;
    $('ttsGoBtn').disabled = true;
    $('ttsBusy').classList.remove('hidden');
    $('ttsResult').classList.add('hidden');
    haptic('light');
    try {
      const res = await api('/api/app/tts', {
        method: 'POST',
        json: { text, voice: S.tts.voice, speed: S.tts.speed, character: S.tts.character },
      });
      $('ttsAudio').src = res.url;
      const dl = $('ttsDownload');
      dl.href = res.url;
      dl.setAttribute('download', res.filename || 'ovoz.mp3');
      $('ttsResultSub').textContent =
        `Ishlatildi: ${res.used} belgi` + (res.over ? ` (${res.over} belgi paketdan)` : '') + ` · Qolgan limit: ${res.limit} belgi`;
      $('ttsResult').classList.remove('hidden');
      $('ttsBusy').classList.add('hidden');
      haptic('success');
      loadMe().catch(() => {});
      $('ttsResult').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) {
      $('ttsBusy').classList.add('hidden');
      if (!maybeSubscribe(e)) {
        toast(e.message || 'Ovoz tayyorlanmadi.', 'err');
        if (e.data && e.data.error === 'limit') openPacksSheet();
      }
    } finally {
      S.tts.busy = false;
      $('ttsGoBtn').disabled = false;
    }
  }

  // ---------- Stems ----------
  let stemAudioCtx = null;

  function stemError(msg) {
    const el = $('stemError');
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function computePeaks(audioBuf, buckets) {
    buckets = buckets || 140;
    const ch = audioBuf.getChannelData(0);
    const step = Math.max(1, Math.floor(ch.length / buckets));
    const peaks = [];
    let max = 0;
    for (let i = 0; i < buckets; i++) {
      const s = i * step;
      const e = Math.min(ch.length, s + step);
      const jump = Math.max(1, Math.floor((e - s) / 160));
      let peak = 0;
      for (let j = s; j < e; j += jump) {
        const v = Math.abs(ch[j]);
        if (v > peak) peak = v;
      }
      peaks.push(peak);
      if (peak > max) max = peak;
    }
    return peaks.map((p) => (max ? Math.pow(p / max, 0.72) : 0.04));
  }

  function fakePeaks(n) {
    n = n || 120;
    const arr = [];
    for (let i = 0; i < n; i++) {
      const a = 0.35 + 0.35 * Math.abs(Math.sin(i * 0.37)) + 0.2 * Math.abs(Math.sin(i * 0.11 + 1));
      arr.push(Math.min(1, a));
    }
    return arr;
  }

  function drawWave(peaks) {
    const cv = $('stemWave');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth || 320;
    const h = 110;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const n = peaks.length;
    const slot = w / n;
    const barW = Math.max(1.6, slot - 1.4);
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, '#8b5cf6');
    grad.addColorStop(0.5, '#d946ef');
    grad.addColorStop(1, '#f472b6');
    ctx.fillStyle = grad;
    for (let i = 0; i < n; i++) {
      const bh = Math.max(3, peaks[i] * (h - 20));
      const x = i * slot + (slot - barW) / 2;
      const y = (h - bh) / 2;
      roundRect(ctx, x, y, barW, bh, barW / 2);
      ctx.fill();
    }
  }

  function audioDurationFromEl(url) {
    return new Promise((resolve) => {
      const a = new Audio();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 0);
      };
      a.preload = 'metadata';
      a.src = url;
      a.onloadedmetadata = finish;
      a.onerror = finish;
      setTimeout(finish, 4000);
    });
  }

  function resetStemResult() {
    $('stemResult').classList.add('hidden');
    $('stemProgress').classList.add('hidden');
    $('stemResultCards').innerHTML = '';
    stemError('');
  }

  async function pickStemFile(file) {
    if (!file) return;
    if (file.size > 30 * 1024 * 1024) {
      stemError('Fayl juda katta. 30 MB dan kichik audio yuklang.');
      return;
    }
    resetStemResult();
    if (S.stem.url) {
      try { URL.revokeObjectURL(S.stem.url); } catch (e) {}
    }
    const url = URL.createObjectURL(file);
    S.stem = { file, url, duration: 0, channels: 0, start: 0, end: 0, mode: S.stem.mode || 'both', busy: false, peaks: [] };
    $('stemEditor').classList.remove('hidden');
    $('stemFileName').textContent = file.name;
    $('stemFileDesc').textContent = `${fmtSize(file.size)} · o'qilmoqda...`;
    $('stemPreview').src = url;
    let duration = 0;
    let channels = 0;
    let peaks = null;
    try {
      const buf = await file.arrayBuffer();
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        stemAudioCtx = stemAudioCtx || new AC();
        const audioBuf = await new Promise((resolve, reject) => {
          const p = stemAudioCtx.decodeAudioData(buf.slice(0), resolve, reject);
          if (p && p.then) p.then(resolve, reject);
        });
        duration = audioBuf.duration || 0;
        channels = audioBuf.numberOfChannels || 0;
        peaks = computePeaks(audioBuf);
      }
    } catch (e) {
      // Brauzer bu formatni ocholmasa — davomiylikni audio elementdan olamiz
    }
    if (!duration) duration = await audioDurationFromEl(url);
    if (!duration) duration = 0;
    if (!peaks) peaks = fakePeaks();
    S.stem.duration = duration;
    S.stem.channels = channels;
    S.stem.peaks = peaks;
    S.stem.start = 0;
    S.stem.end = duration;
    $('stemFileDesc').textContent = `${fmtSize(file.size)} · ${fmtTime(duration)}` + (channels === 1 ? ' · mono' : channels === 2 ? ' · stereo' : '');
    drawWave(peaks);
    setupTrimSliders();
    if (channels === 1) {
      stemError("Bu qo'shiq bitta kanalli (mono). Ajratish uchun stereo qo'shiq yuklang.");
    }
  }

  function setupTrimSliders() {
    const dur = S.stem.duration;
    const st = $('stemStart');
    const en = $('stemEnd');
    const max = Math.max(0.1, dur);
    st.min = '0';
    st.max = String(max);
    st.step = '0.1';
    en.min = '0';
    en.max = String(max);
    en.step = '0.1';
    st.value = '0';
    en.value = String(dur);
    S.stem.start = 0;
    S.stem.end = dur;
    updateTrimUI();
  }

  function updateTrimUI() {
    const dur = S.stem.duration || 1;
    const st = Number($('stemStart').value) || 0;
    let en = Number($('stemEnd').value) || dur;
    if (en < st + 3) {
      if (st + 3 <= dur) {
        en = st + 3;
        $('stemEnd').value = String(en);
      } else {
        S.stem.start = Math.max(0, dur - 3);
        $('stemStart').value = String(S.stem.start);
        en = dur;
        $('stemEnd').value = String(en);
      }
    }
    S.stem.start = Number($('stemStart').value) || 0;
    S.stem.end = en;
    $('stemStartLabel').textContent = fmtTime(S.stem.start);
    $('stemEndLabel').textContent = fmtTime(en);
    const left = Math.min(100, (S.stem.start / dur) * 100);
    const width = Math.max(0, Math.min(100 - left, ((en - S.stem.start) / dur) * 100));
    const sel = $('stemWaveSel');
    sel.style.left = left + '%';
    sel.style.width = width + '%';
    const len = en - S.stem.start;
    $('stemLenLabel').textContent = `Tanlangan qism: ${fmtTime(len)}` + (len > 600 ? ' · 10 daqiqadan qisqartiriladi' : '');
  }

  function setStemStage(stage, failed) {
    const order = ['cut', 'split', 'encode'];
    const activeIdx = order.indexOf(stage);
    document.querySelectorAll('#stemSteps .step').forEach((el) => {
      const i = order.indexOf(el.dataset.step);
      el.classList.remove('active', 'done');
      if (failed) return;
      if (activeIdx >= 0) {
        if (i < activeIdx) el.classList.add('done');
        else if (i === activeIdx) el.classList.add('active');
      } else if (i === 0) {
        el.classList.add('active');
      }
    });
    const texts = {
      queued: 'Navbatga qo\'yildi...',
      probe: 'Fayl tekshirilmoqda...',
      cut: 'Kerakli qism kesilmoqda...',
      split: 'Vokal va musiqa ajratilmoqda...',
      encode: 'MP3 fayllar tayyorlanmoqda...',
      done: 'Tayyor!',
    };
    $('stemStageText').textContent = texts[stage] || 'Ishlanmoqda...';
  }

  function pollStem(jobId) {
    return new Promise((resolve, reject) => {
      const tick = async () => {
        try {
          const j = await api('/api/app/stems/' + jobId);
          if (j.status === 'done') return resolve(j);
          if (j.status === 'error') return reject(new Error(j.error || "Ajratib bo'lmadi."));
          if (j.stage) setStemStage(j.stage);
          setTimeout(tick, 1400);
        } catch (e) {
          reject(e);
        }
      };
      tick();
    });
  }

  function showStemResult(j, mode) {
    $('stemProgress').classList.add('hidden');
    const labels = { vocals: '🎤 Asl vokal', music: '🎹 Musiqa (vokalsiz)' };
    const parts = [];
    if (j.files && j.files.vocals) parts.push(['vocals', j.files.vocals]);
    if (j.files && j.files.music) parts.push(['music', j.files.music]);
    $('stemResultSub').textContent = `${fmtTime(j.duration || 0)} · ${parts.length === 2 ? 'vokal + musiqa' : parts[0] ? labels[parts[0][0]].replace(/^[^ ]+ /, '') : ''}`;
    $('stemResultCards').innerHTML = parts
      .map(
        ([key, f]) =>
          `<div class="card res-card">` +
          `<div class="res-title">${labels[key]}</div>` +
          `<div class="res-meta">${esc(f.name)} · ${fmtSize(f.size)}</div>` +
          `<audio class="res-audio" controls preload="metadata" src="${esc(f.url)}"></audio>` +
          `<a class="btn btn-soft btn-sm btn-block" href="${esc(f.url)}" download="${esc(f.name)}">⬇️ Yuklab olish</a>` +
          `</div>`
      )
      .join('');
    $('stemResult').classList.remove('hidden');
    $('stemResult').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function runStems() {
    if (S.stem.busy || !S.stem.file) return;
    if (S.stem.channels === 1) {
      stemError("Bu qo'shiq bitta kanalli (mono). Ajratish uchun stereo qo'shiq yuklang.");
      return;
    }
    if (S.stem.duration && S.stem.end - S.stem.start < 3) {
      toast("Tanlangan qism juda qisqa. Kamida 3 soniya bo'lsin.", 'err');
      return;
    }
    S.stem.busy = true;
    stemError('');
    $('stemResult').classList.add('hidden');
    $('stemProgress').classList.remove('hidden');
    setStemStage('queued');
    $('stemGoBtn').disabled = true;
    haptic('medium');
    try {
      const fd = new FormData();
      fd.append('audio', S.stem.file, S.stem.file.name);
      fd.append('start', String(S.stem.start));
      fd.append('end', String(S.stem.end));
      fd.append('mode', S.stem.mode);
      const res = await api('/api/app/stems', { method: 'POST', body: fd });
      const out = await pollStem(res.jobId);
      showStemResult(out, S.stem.mode);
      haptic('success');
    } catch (e) {
      $('stemProgress').classList.add('hidden');
      if (!maybeSubscribe(e)) {
        if (e.data && e.data.error === 'big') stemError('Fayl juda katta. 30 MB dan kichik audio yuklang.');
        else stemError(e.message || "Ajratib bo'lmadi. Qayta urinib ko'ring.");
      }
    } finally {
      S.stem.busy = false;
      $('stemGoBtn').disabled = false;
    }
  }

  function resetStem() {
    resetStemResult();
    if (S.stem.url) {
      try { URL.revokeObjectURL(S.stem.url); } catch (e) {}
    }
    S.stem = { file: null, url: '', duration: 0, channels: 0, start: 0, end: 0, mode: 'both', busy: false, peaks: [] };
    $('stemEditor').classList.add('hidden');
    $('stemFile').value = '';
    $('stemPreview').removeAttribute('src');
  }

  // ---------- PDF ----------
  function renderPdfPreviews() {
    const files = S.pdf.files;
    $('pdfCount').textContent = files.length ? `(${files.length}/${10})` : '';
    if (!files.length) {
      $('pdfImagesCard').classList.add('hidden');
      return;
    }
    $('pdfImagesCard').classList.remove('hidden');
    $('pdfPreviews').innerHTML = files
      .map(
        (f, i) =>
          `<div class="img-thumb"><img src="${esc(f.url)}" alt=""><span class="img-idx">${i + 1}</span><button type="button" data-remove="${i}" aria-label="O'chirish">✕</button></div>`
      )
      .join('');
  }

  function addPdfImages(fileList) {
    const incoming = Array.from(fileList || []);
    for (const f of incoming) {
      if (S.pdf.files.length >= 10) {
        toast("Bir PDF ga ko'pi 10 ta rasm qo'shiladi.", 'err');
        break;
      }
      const okType = /^image\/(jpeg|png)$/i.test(f.type) || /\.(jpe?g|png)$/i.test(f.name);
      if (!okType) {
        toast(`${f.name} — faqat JPG yoki PNG qabul qilinadi.`, 'err');
        continue;
      }
      if (f.size > 15 * 1024 * 1024) {
        toast(`${f.name} juda katta (15 MB gacha).`, 'err');
        continue;
      }
      S.pdf.files.push({ file: f, url: URL.createObjectURL(f) });
    }
    renderPdfPreviews();
  }

  async function convertPdfImages() {
    if (!S.pdf.files.length) {
      toast('Kamida bitta rasm yuklang.', 'err');
      return;
    }
    const btn = $('pdfImgGo');
    if (btn.disabled) return;
    btn.disabled = true;
    $('pdfResult').classList.add('hidden');
    $('pdfBusy').classList.remove('hidden');
    haptic('light');
    try {
      const fd = new FormData();
      for (const f of S.pdf.files) fd.append('images', f.file, f.file.name);
      fd.append('title', $('pdfImgTitle').value.trim());
      const res = await api('/api/app/pdf/images', { method: 'POST', body: fd });
      showPdfResult(res, `${res.pages} bet`);
      haptic('success');
    } catch (e) {
      if (!maybeSubscribe(e)) toast(e.message || "PDF tayyorlanmadi.", 'err');
    } finally {
      btn.disabled = false;
      $('pdfBusy').classList.add('hidden');
    }
  }

  async function convertPdfText() {
    const text = $('pdfTextBody').value.trim();
    if (!text) {
      toast('Matn yozing.', 'err');
      return;
    }
    const btn = $('pdfTextGo');
    if (btn.disabled) return;
    btn.disabled = true;
    $('pdfResult').classList.add('hidden');
    $('pdfBusy').classList.remove('hidden');
    haptic('light');
    try {
      const res = await api('/api/app/pdf/text', { method: 'POST', json: { text, title: $('pdfTextTitle').value.trim() } });
      showPdfResult(res, `${res.pages || 1} bet`);
      haptic('success');
    } catch (e) {
      if (!maybeSubscribe(e)) toast(e.message || "PDF tayyorlanmadi.", 'err');
    } finally {
      btn.disabled = false;
      $('pdfBusy').classList.add('hidden');
    }
  }

  function showPdfResult(res, sub) {
    const dl = $('pdfDownload');
    dl.href = res.url;
    dl.setAttribute('download', res.filename || 'hujjat.pdf');
    $('pdfResultSub').textContent = `${res.filename || res.hujjat || 'hujjat.pdf'} · ${sub} · ${fmtSize(res.size)}`;
    $('pdfResult').classList.remove('hidden');
    $('pdfResult').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // ---------- Account ----------
  function renderAccount() {
    const me = S.me;
    const u = me.user;
    const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Foydalanuvchi';
    $('accName').textContent = fullName;
    $('accSub').textContent = (u.username ? '@' + u.username + ' · ' : '') + 'ID: ' + u.id;
    $('accAvatar').innerHTML = u.photo_url ? `<img src="${esc(u.photo_url)}" alt="">` : esc(initials(fullName));
    $('accNo').textContent = me.account.no;
    $('accBalance').textContent = `${fmtSom(me.account.balance)} so'm`;
    $('accRefBalance').textContent = `${fmtSom(me.account.referralBalance)} so'm`;
    const st = me.account.referralStats || {};
    $('accRefStats').textContent = `${st.total || 0} ta do'st · ${st.active || 0} ta faol`;
    $('accTtsInfo').textContent = `Qolgan limit: ${fmtSom(me.tts.limit)} belgi (${me.tts.free} bepul + ${me.tts.extra} paket)`;
    $('accPacks').innerHTML = me.tts.packs
      .map(
        (p) =>
          `<div class="pack-item">` +
          `<div><div class="pack-name">📦 +${fmtSom(p.chars)} belgi</div><div class="pack-price">${fmtSom(p.price)} so'm</div></div>` +
          `<button class="btn btn-soft btn-sm" type="button" data-pack="${p.idx}"${me.account.balance < p.price ? ' disabled' : ''}>Sotib olish</button>` +
          `</div>`
      )
      .join('');
    $('accCoverInfo').textContent = `${me.cover.credits} ta to'langan · ${me.cover.free ? 'cheksiz' : me.cover.trialsLeft + ' ta bepul sinov'} · ${fmtSom(me.cover.price)} so'm`;
    const coverBtn = $('accCoverBuy');
    coverBtn.textContent = me.cover.free ? 'Sizga bepul' : 'Sotib olish';
    coverBtn.setAttribute('data-price', String(me.cover.price));

    const pending = me.deposit.pending || [];
    if (pending.length) {
      $('accPendingWrap').classList.remove('hidden');
      $('accPending').innerHTML = pending
        .map(
          (d) =>
            `<div class="list-row"><div class="list-ic">⏳</div><div class="list-main"><div class="list-title">Hisobni to'ldirish <span class="badge pending">tekshirilmoqda</span></div><div class="list-sub">${fmtDate(d.t)}</div></div><div class="list-amt plus">+${fmtSom(d.amount)} so'm</div></div>`
        )
        .join('');
    } else {
      $('accPendingWrap').classList.add('hidden');
    }

    const tx = me.tx || [];
    if (tx.length) {
      $('accTx').innerHTML = tx.map((t) => txRow(t)).join('');
    } else {
      $('accTx').innerHTML = '<div class="empty">Hozircha to\'lovlar tarixi bo\'sh.</div>';
    }
  }

  function openTopupSheet() {
    const me = S.me;
    const dep = me.deposit;
    if (me.account.blocked) {
      openSheet(
        '💰 Pul tushirish',
        `<div class="card-mini" style="border-color:rgba(251,113,133,.4);color:#fecdd3">🚫 Hisob raqamingiz vaqtincha bloklangan. Pul tushirish to'xtatilgan. Administrator bilan bog'laning.</div>`
      );
      return;
    }
    if (!dep.card) {
      openSheet(
        '💰 Pul tushirish',
        `<div class="card-mini">⚠️ To'lov kartasi hali qo'shilmagan. Birozdan keyin qayta urinib ko'ring yoki admin bilan bog'laning.</div>`
      );
      return;
    }
    S.amount = dep.amounts[0] || 5000;
    S.receipt = null;
    const html =
      `<div class="muted small" style="margin-bottom:10px">Hisob raqami: <b style="color:#e9d5ff">${esc(me.account.no)}</b></div>` +
      `<div class="label-row">Summani tanlang</div>` +
      `<div class="amount-grid" id="topupAmounts">` +
      dep.amounts.map((a) => `<button class="amt-btn${a === S.amount ? ' active' : ''}" type="button" data-amt="${a}">${fmtSom(a)} so'm</button>`).join('') +
      `</div>` +
      `<div class="field"><label for="topupCustom">Yoki boshqa summa (so'm)</label><input class="input" id="topupCustom" type="number" inputmode="numeric" min="1000" placeholder="Masalan: 25000"></div>` +
      `<div class="card-mini">` +
      `<div class="label-row" style="margin-bottom:6px">To'lov kartasi</div>` +
      `<div class="card-copy-row"><div class="card-num">${esc(dep.card)}</div><button class="btn btn-soft btn-sm" type="button" id="topupCopyCard">📋</button></div>` +
      `<div class="muted small" style="margin-top:8px">Kartaga tanlangan summani o'tkazing va chekni rasmga oling.</div>` +
      `</div>` +
      `<div class="label-row">To'lov cheki</div>` +
      `<div class="receipt-zone" id="receiptZone">` +
      `<input type="file" id="receiptInput" accept="image/jpeg,image/png">` +
      `<div class="rz-icon">🧾</div>` +
      `<div class="rz-text" id="receiptText">Chek rasmini tanlash uchun bosing</div>` +
      `<img class="receipt-preview hidden" id="receiptPreview" alt="">` +
      `</div>` +
      `<button class="btn btn-primary btn-block" id="topupSend" type="button">✅ Chekni yuborish</button>` +
      `<div class="hint">Admin chekni tekshirib, hisobingizni to'ldiradi.</div>`;
    openSheet('💰 Pul tushirish', html);

    const amountsEl = $('topupAmounts');
    const customEl = $('topupCustom');
    amountsEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-amt]');
      if (!btn) return;
      S.amount = Number(btn.dataset.amt);
      customEl.value = '';
      amountsEl.querySelectorAll('.amt-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
    customEl.addEventListener('input', () => {
      const v = Math.floor(Number(customEl.value.replace(/\D/g, '')));
      if (v > 0) {
        S.amount = v;
        amountsEl.querySelectorAll('.amt-btn').forEach((b) => b.classList.remove('active'));
      }
    });
    $('topupCopyCard').addEventListener('click', () => copyText(dep.card, 'Karta raqami nusxa olindi'));
    $('receiptInput').addEventListener('change', (ev) => {
      const f = ev.target.files && ev.target.files[0];
      if (!f) return;
      if (!/^image\/(jpeg|png)$/i.test(f.type)) {
        toast("Chek JPG yoki PNG rasm bo'lsin.", 'err');
        ev.target.value = '';
        return;
      }
      if (f.size > 15 * 1024 * 1024) {
        toast('Chek rasmi juda katta (15 MB gacha).', 'err');
        ev.target.value = '';
        return;
      }
      S.receipt = f;
      const prev = $('receiptPreview');
      if (prev.src) { try { URL.revokeObjectURL(prev.src); } catch (e) {} }
      prev.src = URL.createObjectURL(f);
      prev.classList.remove('hidden');
      $('receiptText').textContent = f.name;
    });
    $('topupSend').addEventListener('click', submitTopup);
  }

  async function submitTopup() {
    const btn = $('topupSend');
    if (btn.disabled) return;
    const amount = Math.floor(Number(S.amount) || 0);
    if (amount < 1000) {
      toast("Kamida 1 000 so'm kiriting.", 'err');
      return;
    }
    if (!S.receipt) {
      toast('To\'lov chekini rasm qilib yuklang.', 'err');
      return;
    }
    btn.disabled = true;
    btn.textContent = '⏳ Yuborilmoqda...';
    try {
      const fd = new FormData();
      fd.append('amount', String(amount));
      fd.append('receipt', S.receipt, S.receipt.name || 'chek.jpg');
      const res = await api('/api/app/topup', { method: 'POST', body: fd });
      closeSheet();
      toast(res.message || "Chek yuborildi. Admin tasdiqlagach balans to'ladi.", 'ok');
      haptic('success');
      loadMe().catch(() => {});
    } catch (e) {
      toast(e.message || "Chekni yuborib bo'lmadi.", 'err');
      btn.disabled = false;
      btn.textContent = '✅ Chekni yuborish';
    }
  }

  function openPacksSheet() {
    const me = S.me;
    const bal = me.account.balance;
    const rows = me.tts.packs
      .map(
        (p) =>
          `<div class="pack-item">` +
          `<div><div class="pack-name">📦 +${fmtSom(p.chars)} belgi</div><div class="pack-price">${fmtSom(p.price)} so'm</div></div>` +
          `<button class="btn btn-primary btn-sm" type="button" data-buypack="${p.idx}"${bal < p.price ? ' disabled' : ''}>Sotib olish</button>` +
          `</div>`
      )
      .join('');
    const html =
      `<div class="card-mini">` +
      `<div class="card-copy-row"><span class="muted small">Hisob raqamidagi pul</span><b>${fmtSom(bal)} so'm</b></div>` +
      `<div class="card-copy-row" style="margin-top:6px"><span class="muted small">Qolgan TTS limiti</span><b>${fmtSom(me.tts.limit)} belgi</b></div>` +
      `</div>` +
      `<div class="label-row">Paketni tanlang</div>` +
      `<div class="pack-list">${rows}</div>` +
      `<button class="btn btn-soft btn-block" type="button" id="packsTopupBtn">💰 Pul tushirish</button>` +
      `<div class="hint">To'lov hisob raqamidagi puldan ayriladi.</div>`;
    openSheet('🛒 TTS paket sotib olish', html);
    $('sheetBody').addEventListener('click', async (ev) => {
      const b = ev.target.closest('[data-buypack]');
      if (b && !b.disabled) {
        b.disabled = true;
        try {
          const res = await api('/api/app/buy/tts', { method: 'POST', json: { idx: Number(b.dataset.buypack) } });
          toast(res.message || 'Paket sotib olindi.', 'ok');
          haptic('success');
          await loadMe();
          openPacksSheet();
        } catch (e) {
          toast(e.message || "Sotib bo'lmadi.", 'err');
          b.disabled = false;
        }
      } else if (ev.target.closest('#packsTopupBtn')) {
        openTopupSheet();
      }
    });
  }

  async function buyCover() {
    const btn = $('accCoverBuy');
    if (btn.disabled) return;
    if (S.me.cover.free) {
      switchTab('stems');
      return;
    }
    btn.disabled = true;
    try {
      const res = await api('/api/app/buy/cover', { method: 'POST', json: {} });
      toast(res.message || "Sotib olindi.", 'ok');
      haptic('success');
      await loadMe();
    } catch (e) {
      toast(e.message || "Sotib bo'lmadi.", 'err');
      openTopupSheet();
    } finally {
      btn.disabled = false;
    }
  }

  function copyText(text, okMsg) {
    const done = () => {
      toast(okMsg || 'Nusxa olindi', 'ok');
      haptic('light');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(String(text)).then(done, () => fallbackCopy(String(text), done));
    } else {
      fallbackCopy(String(text), done);
    }
  }
  function fallbackCopy(text, done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      done();
    } catch (e) {
      toast('Nusxalab bo\'lmadi.', 'err');
    }
  }

  // ---------- Bindings ----------
  let bound = false;
  function bindAll() {
    if (bound) return;
    bound = true;

    document.querySelectorAll('.tab').forEach((el) => {
      el.addEventListener('click', () => switchTab(el.dataset.tab));
    });
    document.querySelectorAll('[data-goto]').forEach((el) => {
      el.addEventListener('click', () => switchTab(el.dataset.goto));
    });
    $('homeBanner').addEventListener('click', () => switchTab('stems'));
    $('topAvatar').addEventListener('click', () => switchTab('account'));

    // Sheet
    $('sheetClose').addEventListener('click', closeSheet);
    $('sheetBackdrop').addEventListener('click', closeSheet);

    // Stems
    $('stemPickBtn').addEventListener('click', () => $('stemFile').click());
    $('stemFile').addEventListener('change', (ev) => {
      const f = ev.target.files && ev.target.files[0];
      pickStemFile(f);
    });
    $('stemChangeBtn').addEventListener('click', resetStem);
    const drop = $('stemDrop');
    ['dragenter', 'dragover'].forEach((evn) =>
      drop.addEventListener(evn, (ev) => {
        ev.preventDefault();
        drop.classList.add('dragover');
      })
    );
    ['dragleave', 'drop'].forEach((evn) =>
      drop.addEventListener(evn, (ev) => {
        ev.preventDefault();
        drop.classList.remove('dragover');
      })
    );
    drop.addEventListener('drop', (ev) => {
      const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (f) pickStemFile(f);
    });
    $('stemStart').addEventListener('input', updateTrimUI);
    $('stemEnd').addEventListener('input', updateTrimUI);
    $('stemFullBtn').addEventListener('click', () => {
      if (!S.stem.duration) return;
      $('stemStart').value = '0';
      $('stemEnd').value = String(S.stem.duration);
      updateTrimUI();
    });
    $('stemMode').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-mode]');
      if (!b) return;
      S.stem.mode = b.dataset.mode;
      $('stemMode').querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      haptic('light');
    });
    $('stemGoBtn').addEventListener('click', runStems);
    $('stemAgainBtn').addEventListener('click', resetStem);
    window.addEventListener('resize', () => {
      if (S.stem.peaks && S.stem.peaks.length) drawWave(S.stem.peaks);
    });

    // TTS
    $('ttsVoices').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-voice]');
      if (!b) return;
      S.tts.voice = b.dataset.voice;
      $('ttsVoices').querySelectorAll('.voice-btn').forEach((x) => x.classList.toggle('active', x === b));
      haptic('light');
    });
    $('ttsSpeed').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-speed]');
      if (!b) return;
      S.tts.speed = b.dataset.speed;
      $('ttsSpeed').querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      haptic('light');
    });
    $('ttsCharacter').addEventListener('change', () => {
      S.tts.character = $('ttsCharacter').value;
    });
    $('ttsText').addEventListener('input', updateTtsCounter);
    $('ttsGoBtn').addEventListener('click', runTts);
    $('ttsBuyLink').addEventListener('click', openPacksSheet);

    // PDF
    $('pdfTabs').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-pdf]');
      if (!b) return;
      S.pdf.tab = b.dataset.pdf;
      $('pdfTabs').querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      $('pdfImagesPane').classList.toggle('hidden', S.pdf.tab !== 'images');
      $('pdfTextPane').classList.toggle('hidden', S.pdf.tab !== 'text');
    });
    $('pdfPickBtn').addEventListener('click', () => $('pdfImages').click());
    $('pdfImages').addEventListener('change', (ev) => {
      addPdfImages(ev.target.files);
      ev.target.value = '';
    });
    $('pdfPreviews').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-remove]');
      if (!b) return;
      const i = Number(b.dataset.remove);
      const removed = S.pdf.files.splice(i, 1)[0];
      if (removed) {
        try { URL.revokeObjectURL(removed.url); } catch (e) {}
      }
      renderPdfPreviews();
    });
    const pdfDrop = $('pdfDrop');
    ['dragenter', 'dragover'].forEach((evn) =>
      pdfDrop.addEventListener(evn, (ev) => {
        ev.preventDefault();
        pdfDrop.classList.add('dragover');
      })
    );
    ['dragleave', 'drop'].forEach((evn) =>
      pdfDrop.addEventListener(evn, (ev) => {
        ev.preventDefault();
        pdfDrop.classList.remove('dragover');
      })
    );
    pdfDrop.addEventListener('drop', (ev) => {
      if (ev.dataTransfer && ev.dataTransfer.files) addPdfImages(ev.dataTransfer.files);
    });
    $('pdfImgGo').addEventListener('click', convertPdfImages);
    $('pdfTextGo').addEventListener('click', convertPdfText);

    // Account
    $('accCopyBtn').addEventListener('click', () => copyText(S.me ? S.me.account.no : '', 'Hisob raqami nusxa olindi'));
    $('accTopupBtn').addEventListener('click', openTopupSheet);
    $('accCoverBuy').addEventListener('click', buyCover);
    $('accPacks').addEventListener('click', async (ev) => {
      const b = ev.target.closest('[data-pack]');
      if (!b || b.disabled) return;
      b.disabled = true;
      try {
        const res = await api('/api/app/buy/tts', { method: 'POST', json: { idx: Number(b.dataset.pack) } });
        toast(res.message || 'Paket sotib olindi.', 'ok');
        haptic('success');
        await loadMe();
      } catch (e) {
        toast(e.message || "Sotib bo'lmadi.", 'err');
        b.disabled = false;
      }
    });
  }

  // ---------- Boot ----------
  function showGate(msg) {
    $('loader').classList.add('hidden');
    $('app').classList.add('hidden');
    $('gate').classList.remove('hidden');
    if (msg) {
      const p = $('gate').querySelector('p');
      if (p) p.textContent = msg;
    }
  }

  async function boot() {
    try {
      if (tg) {
        try {
          tg.ready();
          tg.expand();
          if (tg.setHeaderColor) tg.setHeaderColor('#07070c');
          if (tg.setBackgroundColor) tg.setBackgroundColor('#07070c');
        } catch (e) {}
      }
      const hasTgAuth = tg && tg.initData;
      if (!hasTgAuth && !DEV_UID) {
        showGate();
        return;
      }
      if (tg && tg.BackButton) {
        tg.BackButton.onClick(() => {
          if (sheetOpen()) closeSheet();
          else if (S.tab !== 'home') switchTab('home');
        });
      }
      await loadMe();
      bindAll();
      $('loader').classList.add('hidden');
      $('gate').classList.add('hidden');
      $('app').classList.remove('hidden');
      updateBackButton();
    } catch (e) {
      if (e && e.status === 401) showGate('Ilovani Telegram orqali oching.');
      else showGate((e && e.message) || "Ilovani yuklab bo'lmadi. Sahifani yangilang.");
    }
  }

  // Sahifa qayta ko'ringanda hisobni yangilaymiz
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.me) loadMe().catch(() => {});
  });

  boot();
})();
