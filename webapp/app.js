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
    cover: { file: null, url: '', busy: false, voice: '', mode: 'both' },
    tts: { voice: '', speed: 'normal', character: 'normal', busy: false },
    pdf: { files: [], tab: 'images' },
    admin: { section: '', userBack: 'users', userPage: 0, userQ: '', pick: false },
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

  // ---------- Progress bar (foiz bilan) ----------
  function setPct(prefix, pct, text) {
    const p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    const bar = $(prefix + 'Bar');
    const pctEl = $(prefix + 'Pct');
    const stageEl = $(prefix + 'StageText');
    if (bar) bar.style.width = p + '%';
    if (pctEl) pctEl.textContent = p + '%';
    if (stageEl && text) stageEl.textContent = text;
  }

  function fakeProgress(prefix, stages, target) {
    let pct = 4;
    setPct(prefix, pct, stages[0]);
    const timer = setInterval(() => {
      pct = Math.min(target || 88, pct + 3 + Math.random() * 7);
      const idx = Math.min(stages.length - 1, Math.floor((pct / 100) * stages.length));
      setPct(prefix, pct, stages[idx]);
    }, 260);
    return () => clearInterval(timer);
  }

  function pollJob(jobId, onJob) {
    return new Promise((resolve, reject) => {
      const tick = async () => {
        try {
          const j = await api('/api/app/job/' + jobId);
          if (onJob) onJob(j);
          if (j.status === 'done') return resolve(j);
          if (j.status === 'error') {
            const err = new Error(j.error || "Xatolik yuz berdi.");
            err.data = { error: j.errorCode || 'error' };
            return reject(err);
          }
          setTimeout(tick, 900);
        } catch (e) {
          reject(e);
        }
      };
      tick();
    });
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
  const TAB_OF = {
    home: 'home',
    services: 'services',
    account: 'account',
    stems: 'services',
    cover: 'services',
    tts: 'services',
    pdf: 'services',
    magic: 'services',
    admin: '',
  };
  function updateBackButton() {
    if (!tg || !tg.BackButton) return;
    try {
      if (sheetOpen() || S.tab !== 'home') tg.BackButton.show();
      else tg.BackButton.hide();
    } catch (e) {}
  }
  function goBack() {
    if (sheetOpen()) {
      closeSheet();
      return;
    }
    if (S.tab === 'admin') {
      switchTab('account');
      return;
    }
    if (['stems', 'cover', 'tts', 'pdf', 'magic'].includes(S.tab)) {
      switchTab('services');
      return;
    }
    if (S.tab !== 'home') switchTab('home');
  }
  function switchTab(tab) {
    S.tab = tab;
    document.querySelectorAll('.screen').forEach((el) => el.classList.toggle('active', el.id === 'screen-' + tab));
    const tabKey = TAB_OF[tab] || '';
    document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('active', el.dataset.tab === tabKey));
    // Admin panel alohida panel: ochilganda foydalanuvchi tabbar yashiriladi
    document.body.classList.toggle('admin-mode', tab === 'admin');
    // Magic Kam: boshqa bo'limga o'tilganda kamerani o'chirish, shu bo'limga kirganda avtomatik yoqish
    if (tab !== 'magic' && window.MagicKam && window.MagicKam.stop) window.MagicKam.stop();
    if (tab === 'magic' && window.MagicKam && window.MagicKam.start) window.MagicKam.start();
    window.scrollTo(0, 0);
    updateBackButton();
    if (tab === 'account' || tab === 'admin') loadMe().catch(() => {});
    if (tab === 'cover') renderCover();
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
    renderCover();
    renderAccount();
    renderAdmin();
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
    $('ttsAudioErr').classList.add('hidden');
    setPct('tts', 2, 'Yuborilmoqda...');
    haptic('light');
    const TTS_STAGES = {
      queued: 'Navbatga qo\'yildi...',
      generate: 'Matn ovozga aylantirilmoqda...',
      convert: 'MP3 tayyorlanmoqda...',
      encode: 'Fayl saqlanmoqda...',
      done: 'Tayyor!',
    };
    try {
      const start = await api('/api/app/tts', {
        method: 'POST',
        json: { text, voice: S.tts.voice, speed: S.tts.speed, character: S.tts.character },
      });
      const job = await pollJob(start.jobId, (j) => setPct('tts', j.progress, TTS_STAGES[j.stage] || 'Ovoz tayyorlanmoqda...'));
      const res = job.result;
      setPct('tts', 100, 'Tayyor!');
      $('ttsAudioErr').classList.add('hidden');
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

  const STEM_STAGES = {
    queued: "Navbatga qo'yildi...",
    probe: 'Fayl tekshirilmoqda...',
    cut: 'Kerakli qism kesilmoqda...',
    split: 'Vokal va musiqa ajratilmoqda...',
    encode: 'MP3 fayllar tayyorlanmoqda...',
    done: 'Tayyor!',
  };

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

  function showStemResult(j, mode) {
    $('stemProgress').classList.add('hidden');
    const noteEl = $('stemNote');
    if (noteEl) {
      const r = j.result || {};
      noteEl.textContent = r.method === 'ai' ? '✨ Yuqori sifatli ajratish' : (r.note || 'Bepul usul');
    }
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
    if (S.stem.duration && S.stem.end - S.stem.start < 3) {
      toast("Tanlangan qism juda qisqa. Kamida 3 soniya bo'lsin.", 'err');
      return;
    }
    S.stem.busy = true;
    stemError('');
    $('stemResult').classList.add('hidden');
    $('stemProgress').classList.remove('hidden');
    setPct('stem', 2, STEM_STAGES.queued);
    $('stemGoBtn').disabled = true;
    haptic('medium');
    try {
      const fd = new FormData();
      fd.append('audio', S.stem.file, S.stem.file.name);
      fd.append('start', String(S.stem.start));
      fd.append('end', String(S.stem.end));
      fd.append('mode', S.stem.mode);
      const res = await api('/api/app/stems', { method: 'POST', body: fd });
      const out = await pollJob(res.jobId, (j) => setPct('stem', j.progress, STEM_STAGES[j.stage] || 'Ishlanmoqda...'));
      setPct('stem', 100, 'Tayyor!');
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

  // ---------- Cover (ovozni almashtirish) ----------
  function coverErrorShow(msg) {
    const el = $('coverError');
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function renderCover() {
    const me = S.me;
    if (!me || !$('coverInfo')) return;
    const cv = me.cover || {};
    $('coverInfo').textContent =
      (cv.free ? '🎁 Sizga bepul' : `🎁 Bepul sinov: ${cv.trialsLeft} / ${cv.trialsTotal} ta`) +
      ` · ✅ To'langan: ${cv.credits} ta · 💵 Narx: ${fmtSom(cv.price)} so'm`;
    const b = $('coverBuyBtn');
    b.textContent = cv.free ? 'Bepul' : cv.credits > 0 ? 'Yana sotib olish' : 'Sotib olish';
    const voices = me.voices || [];
    if (!voices.some((v) => v.id === S.cover.voice)) {
      const clone = voices.find((v) => !v.builtin);
      S.cover.voice = clone ? clone.id : 'builtin:' + (me.settings.gender || 'female');
    }
    $('coverVoices').innerHTML = voices
      .map((v) => {
        const em = v.builtin ? (v.gender === 'male' ? '👦' : '👧') : '🗣';
        return `<button class="voice-btn${v.id === S.cover.voice ? ' active' : ''}" type="button" data-cvoice="${esc(v.id)}"><span class="vem">${em}</span><span class="vname">${esc(v.name)}</span></button>`;
      })
      .join('');
  }

  function resetCoverResult() {
    $('coverResult').classList.add('hidden');
    $('coverResultCards').innerHTML = '';
    coverErrorShow('');
  }

  function pickCoverFile(file) {
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) {
      coverErrorShow('Fayl juda katta. 20 MB dan kichik audio yuklang.');
      return;
    }
    resetCoverResult();
    if (S.cover.url) {
      try { URL.revokeObjectURL(S.cover.url); } catch (e) {}
    }
    S.cover.file = file;
    S.cover.url = URL.createObjectURL(file);
    $('coverEditor').classList.remove('hidden');
    $('coverFileName').textContent = file.name;
    $('coverFileDesc').textContent = `${fmtSize(file.size)} · tayyor`;
  }

  function resetCover() {
    resetCoverResult();
    if (S.cover.url) {
      try { URL.revokeObjectURL(S.cover.url); } catch (e) {}
    }
    S.cover = { file: null, url: '', busy: false, voice: S.cover.voice, mode: S.cover.mode };
    $('coverEditor').classList.add('hidden');
    $('coverFile').value = '';
    $('coverProgress').classList.add('hidden');
  }

  const COVER_STAGES = {
    queued: "Navbatga qo'yildi...",
    probe: 'Fayl tekshirilmoqda...',
    convert: 'Ovoz almashtirilmoqda...',
    encode: 'MP3 tayyorlanmoqda...',
    done: 'Tayyor!',
  };

  function showCoverResult(j) {
    $('coverProgress').classList.add('hidden');
    const f = j.files || {};
    const r = j.result || {};
    const parts = [];
    if (f.voice) parts.push(['🎤 Faqat ovoz', f.voice]);
    if (f.mix) parts.push(['🎶 Musiqa bilan', f.mix]);
    $('coverResultCards').innerHTML = parts
      .map(
        ([label, file]) =>
          `<div class="card res-card">` +
          `<div class="res-title">${label}</div>` +
          `<div class="res-meta">${esc(file.name)} · ${fmtSize(file.size)}</div>` +
          `<audio class="res-audio" controls preload="metadata" src="${esc(file.url)}"></audio>` +
          `<a class="btn btn-soft btn-sm btn-block" href="${esc(file.url)}" download="${esc(file.name)}">⬇️ Yuklab olish</a>` +
          `</div>`
      )
      .join('');
    const left = r.free
      ? ''
      : r.trialsLeft > 0
        ? ` · 🎁 Bepul sinov: yana ${r.trialsLeft} ta`
        : r.credits > 0
          ? ` · ✅ To'langan: ${r.credits} ta`
          : '';
    $('coverResultSub').textContent =
      `${r.voiceName ? 'Ovoz: ' + r.voiceName + ' · ' : ''}${fmtTime(j.duration || 0)}${left}`;
    $('coverResult').classList.remove('hidden');
    $('coverResult').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    renderCover();
  }

  async function runCover() {
    if (S.cover.busy || !S.cover.file) return;
    S.cover.busy = true;
    coverErrorShow('');
    $('coverResult').classList.add('hidden');
    $('coverProgress').classList.remove('hidden');
    setPct('cover', 2, COVER_STAGES.queued);
    $('coverGoBtn').disabled = true;
    haptic('medium');
    try {
      const fd = new FormData();
      fd.append('audio', S.cover.file, S.cover.file.name);
      fd.append('voice', S.cover.voice);
      fd.append('mode', S.cover.mode);
      const res = await api('/api/app/cover', { method: 'POST', body: fd });
      const out = await pollJob(res.jobId, (j) => setPct('cover', j.progress, COVER_STAGES[j.stage] || 'Ovoz almashtirilmoqda...'));
      setPct('cover', 100, 'Tayyor!');
      showCoverResult(out);
      haptic('success');
      loadMe().catch(() => {});
    } catch (e) {
      $('coverProgress').classList.add('hidden');
      if (!maybeSubscribe(e)) {
        coverErrorShow(e.message || "Ovoz almashtirilmadi. Qayta urinib ko'ring.");
        if (e.data && e.data.error === 'cover_pay') renderCover();
      }
    } finally {
      S.cover.busy = false;
      $('coverGoBtn').disabled = false;
    }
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
    const stop = fakeProgress('pdf', ['Yuklanmoqda...', 'Rasmlar tayyorlanmoqda...', "PDF yig'ilmoqda..."], 88);
    try {
      const fd = new FormData();
      for (const f of S.pdf.files) fd.append('images', f.file, f.file.name);
      fd.append('title', $('pdfImgTitle').value.trim());
      const res = await api('/api/app/pdf/images', { method: 'POST', body: fd });
      stop();
      setPct('pdf', 100, 'Tayyor!');
      showPdfResult(res, `${res.pages} bet`);
      haptic('success');
    } catch (e) {
      stop();
      if (!maybeSubscribe(e)) toast(e.message || "PDF tayyorlanmadi.", 'err');
    } finally {
      btn.disabled = false;
      setTimeout(() => $('pdfBusy').classList.add('hidden'), 350);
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
    const stop = fakeProgress('pdf', ['Tayyorlanmoqda...', "Sahifalar yig'ilmoqda...", "PDF yig'ilmoqda..."], 88);
    try {
      const res = await api('/api/app/pdf/text', { method: 'POST', json: { text, title: $('pdfTextTitle').value.trim() } });
      stop();
      setPct('pdf', 100, 'Tayyor!');
      showPdfResult(res, `${res.pages || 1} bet`);
      haptic('success');
    } catch (e) {
      stop();
      if (!maybeSubscribe(e)) toast(e.message || "PDF tayyorlanmadi.", 'err');
    } finally {
      btn.disabled = false;
      setTimeout(() => $('pdfBusy').classList.add('hidden'), 350);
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
    const admBtn = $('accAdminBtn');
    if (admBtn) admBtn.classList.toggle('hidden', !(me.admin && me.admin.isAdmin));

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

  async function buyCover(btn) {
    const b = btn || $('accCoverBuy');
    if (!S.me) return;
    if (S.me.cover.free) {
      switchTab('cover');
      return;
    }
    if (b && b.disabled) return;
    if (b) b.disabled = true;
    try {
      const res = await api('/api/app/buy/cover', { method: 'POST', json: {} });
      toast(res.message || 'Sotib olindi.', 'ok');
      haptic('success');
      await loadMe();
    } catch (e) {
      if (e.data && e.data.error === 'blocked_account') {
        toast(e.message || 'Hisob bloklangan.', 'err');
      } else {
        toast(e.message || "Sotib bo'lmadi.", 'err');
        openTopupSheet();
      }
    } finally {
      if (b) b.disabled = false;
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
    $('homeBanner').addEventListener('click', () => switchTab('services'));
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

    // Cover
    $('coverPickBtn').addEventListener('click', () => $('coverFile').click());
    $('coverFile').addEventListener('change', (ev) => {
      const f = ev.target.files && ev.target.files[0];
      pickCoverFile(f);
    });
    $('coverChangeBtn').addEventListener('click', resetCover);
    $('coverGoBtn').addEventListener('click', runCover);
    $('coverAgainBtn').addEventListener('click', resetCover);
    $('coverBuyBtn').addEventListener('click', () => buyCover($('coverBuyBtn')));
    $('coverVoices').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-cvoice]');
      if (!b) return;
      S.cover.voice = b.dataset.cvoice;
      $('coverVoices').querySelectorAll('.voice-btn').forEach((x) => x.classList.toggle('active', x === b));
      haptic('light');
    });
    $('coverMode').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-cmode]');
      if (!b) return;
      S.cover.mode = b.dataset.cmode;
      $('coverMode').querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      haptic('light');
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
    $('ttsAudio').addEventListener('error', () => {
      if ($('ttsAudio').getAttribute('src')) $('ttsAudioErr').classList.remove('hidden');
    });

    // Admin
    $('adminMenu').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-admin]');
      if (b) openAdminSection(b.dataset.admin);
    });
    $('sheetBody').addEventListener('click', adminClick);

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
    $('accCoverBuy').addEventListener('click', () => buyCover($('accCoverBuy')));
    $('accAdminBtn').addEventListener('click', () => switchTab('admin'));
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

  // ---------- Admin panel ----------
  const ADMIN_TITLES = {
    pending: "💳 To'lov so'rovlari",
    notices: '📨 Admindan xabar',
    users: '👥 Foydalanuvchilar',
    stats: '📊 Statistika',
    usage: '📈 Xizmatlar statistikasi',
    limits: '📊 Limitlar',
    perms: '🛡 Admin ruxsatlari',
    message: '✉️ Xabar yozish',
    broadcast: "📢 Barchaga e'lon",
    mandatory: '📌 Majburiy obunalar',
    payment: "💳 To'lov sozlamalari",
    account: '🔎 Hisob raqam orqali',
  };
  const ADMIN_ICONS = ['fi-violet', 'fi-cyan', 'fi-pink', 'fi-amber'];
  const ADMIN_MENU = [
    { key: 'pending', em: '💳', name: "To'lov so'rovlari", desc: 'Cheklarni tasdiqlash yoki rad etish', any: true, badge: 'pendingCount' },
    { key: 'notices', em: '📨', name: 'Admindan xabar', desc: 'Yangi imkoniyatlar haqidagi xabarlar', any: true, badge: 'noticeUnread' },
    { key: 'users', em: '👥', name: 'Foydalanuvchilar', desc: "Ro'yxat, bloklash, admin tayinlash", perm: 'users' },
    { key: 'stats', em: '📊', name: 'Statistika', desc: "O'sish, matnlar, kirish-chiqish", perm: 'stats' },
    { key: 'usage', em: '📈', name: 'Xizmatlar', desc: 'Qaysi xizmat qancha ishlatilgan', perm: 'stats' },
    { key: 'limits', em: '📊', name: 'Limitlar', desc: 'Render va ElevenLabs limitlari', perm: 'limits' },
    { key: 'perms', em: '🛡', name: 'Admin ruxsatlari', desc: 'Adminlar va ruxsatlarni boshqarish', perm: 'permissions' },
    { key: 'message', em: '✉️', name: 'Xabar yozish', desc: "Foydalanuvchiga xabar yuborish", perm: 'message' },
    { key: 'broadcast', em: '📢', name: "Barchaga e'lon", desc: 'Barcha foydalanuvchilarga xabar', perm: 'broadcast' },
    { key: 'mandatory', em: '📌', name: 'Majburiy obunalar', desc: "Kanal qo'shish va o'chirish", perm: 'mandatory' },
    { key: 'payment', em: '💳', name: "To'lov sozlamalari", desc: 'Karta, paketlar va narxlar', perm: 'payment' },
    { key: 'account', em: '🔎', name: 'Hisob raqam orqali', desc: "Pul o'tkazish, bloklash, yechish", perm: 'accountops' },
  ];

  const ADMIN_GROUPS = [
    { title: "💳 To'lov va moliya", keys: ['pending', 'payment', 'account'] },
    { title: '👥 Foydalanuvchilar va xabarlar', keys: ['users', 'message', 'broadcast', 'perms'] },
    { title: '📊 Statistika va tizim', keys: ['stats', 'usage', 'limits', 'mandatory', 'notices'] },
  ];

  function renderAdmin() {
    const a = S.me && S.me.admin;
    const menu = $('adminMenu');
    if (!menu) return;
    const accBtn = $('accAdminBtn');
    if (accBtn) accBtn.classList.toggle('hidden', !(a && a.isAdmin));
    if (!(a && a.isAdmin)) {
      menu.innerHTML = '';
      return;
    }
    $('adminSub').textContent = a.isSuper
      ? "👑 Bosh admin — barcha bo'limlar ochiq."
      : 'Sizga berilgan ruxsatlar asosida faqat shu bo\'limlar ko\'rinadi.';
    const perms = a.perms || {};
    const byKey = {};
    ADMIN_MENU.forEach((m) => { byKey[m.key] = m; });
    let html = '';
    let idx = 0;
    for (const grp of ADMIN_GROUPS) {
      const items = grp.keys.map((k) => byKey[k]).filter((m) => m && (m.any || perms[m.perm]));
      if (!items.length) continue;
      html += `<div class="section-title admin-cat">${esc(grp.title)}</div><div class="feature-grid">`;
      for (const m of items) {
        const n = m.badge ? Number(a[m.badge]) || 0 : 0;
        html +=
          `<button class="feature" type="button" data-admin="${m.key}">` +
          `<div class="feature-icon ${ADMIN_ICONS[idx % ADMIN_ICONS.length]}">${m.em}</div>` +
          (n ? `<span class="feature-badge">${n}</span>` : '') +
          `<div class="feature-name">${esc(m.name)}</div>` +
          `<div class="feature-desc">${esc(m.desc)}</div>` +
          `</button>`;
        idx++;
      }
      html += '</div>';
    }
    menu.innerHTML = html;
  }

  function adminApi(path, opts) {
    return api('/api/app/admin/' + path, opts);
  }

  async function openAdminSection(key) {
    S.admin.section = key;
    haptic('light');
    if (key !== 'users' && key !== 'message') {
      S.admin.userQ = '';
      S.admin.userPage = 0;
    }
    openSheet(ADMIN_TITLES[key] || 'Admin panel', '<div class="empty">⏳ Yuklanmoqda...</div>');
    try {
      if (key === 'pending') return await loadAdminPending();
      if (key === 'notices') return await loadAdminNotices();
      if (key === 'users') return await loadAdminUsers(0, '');
      if (key === 'stats') return await loadAdminStats();
      if (key === 'usage') return await loadAdminUsage();
      if (key === 'limits') return await loadAdminLimits(false);
      if (key === 'perms') return await loadAdminAdmins();
      if (key === 'message') return await loadAdminMessage(0, '');
      if (key === 'broadcast') return loadAdminBroadcast();
      if (key === 'mandatory') return await loadAdminChannels();
      if (key === 'payment') return await loadAdminPay();
      if (key === 'account') return loadAdminAccount(null);
    } catch (e) {
      sheetMsg(e.message || 'Yuklab bo\'lmadi.', true);
    }
  }

  function sheetMsg(msg, isErr) {
    $('sheetBody').innerHTML = `<div class="card-mini"${isErr ? ' style="color:#fecdd3;border-color:rgba(251,113,133,.4)"' : ''}>${esc(msg)}</div>`;
  }

  // --- Kutilayotgan to'lov so'rovlari ---
  async function loadAdminPending() {
    const res = await adminApi('pending');
    const items = res.items || [];
    if (!items.length) {
      sheetMsg("Hozircha kutilayotgan to'lov so'rovlari yo'q.");
      return;
    }
    const html = items
      .map(
        (it) =>
          `<div class="card-mini">` +
          `<div class="buy-title">${esc(it.title)}</div>` +
          `<div class="muted small">👤 ${esc(it.who)} · ID: ${it.uid}${it.account ? ' · Hisob: ' + esc(it.account) : ''}</div>` +
          `<div class="muted small">🕒 ${fmtDate(it.t)}</div>` +
          `<div class="card-copy-row" style="margin-top:10px"><b>${fmtSom(it.amount)} so'm</b>` +
          `<div class="adm-btns">` +
          `<button class="btn btn-soft btn-sm" type="button" data-adm="pending-decide" data-kind="${esc(it.kind)}" data-t="${it.t}" data-approve="0">❌ Rad etish</button>` +
          `<button class="btn btn-primary btn-sm" type="button" data-adm="pending-decide" data-kind="${esc(it.kind)}" data-t="${it.t}" data-approve="1">✅ Tasdiqlash</button>` +
          `</div></div></div>`
      )
      .join('');
    $('sheetBody').innerHTML = html;
  }

  // --- Admindan xabar ---
  async function loadAdminNotices() {
    const res = await adminApi('notices');
    const list = res.notices || [];
    if (!list.length) {
      sheetMsg("Hozircha xabarlar yo'q. Ruxsat berilganda yoki admin etib tayinlanganda shu yerda xabar paydo bo'ladi.");
    } else {
      $('sheetBody').innerHTML = list
        .map(
          (n) =>
            `<div class="card-mini${n.read ? '' : ' adm-unread'}">` +
            `<div class="buy-title">📨 ${esc(n.title)}</div>` +
            `<div class="muted small">${fmtDate(n.t)}</div>` +
            `<div class="adm-lines" style="margin-top:8px">${esc(n.text)}</div>` +
            `</div>`
        )
        .join('');
    }
    api('/api/app/admin/notices/read', { method: 'POST', json: {} })
      .then(() => loadMe())
      .catch(() => {});
  }

  // --- Foydalanuvchilar ---
  function admUsersHtml(res, pick) {
    const list = res.users || [];
    let h =
      `<div class="adm-search">` +
      `<input class="input" id="admUserQ" placeholder="Ism, username yoki ID" value="${esc(S.admin.userQ || '')}">` +
      `<button class="btn btn-soft btn-sm" type="button" data-adm="users-search" data-pick="${pick ? '1' : '0'}">🔍</button>` +
      `</div>`;
    h += `<div class="muted small" style="margin:0 2px 10px">Jami: ${res.all} ta · Topildi: ${res.total} ta</div>`;
    if (!list.length) {
      h += '<div class="empty">Foydalanuvchi topilmadi.</div>';
      return h;
    }
    h += '<div class="card-mini list-card" style="padding:0 14px">';
    h += list
      .map((u) => {
        const tags = [];
        if (u.super) tags.push(['👑 bosh admin', 'approved']);
        else if (u.admin) tags.push(['🛡 admin', 'approved']);
        if (u.blocked) tags.push(['🚫 bloklangan', 'rejected']);
        if (u.left) tags.push(['🚪 chiqqan', 'pending']);
        const tagsHtml = tags.map((x) => `<span class="badge ${x[1]}">${x[0]}</span>`).join('');
        return (
          `<button class="list-row adm-row" type="button" data-adm="${pick ? 'msg-pick' : 'user-open'}" data-id="${u.id}">` +
          `<div class="list-ic">${u.super ? '👑' : u.admin ? '🛡' : '👤'}</div>` +
          `<div class="list-main"><div class="list-title">${esc(u.first_name || 'Nomsiz')}${u.username ? ' <span class="muted small">@' + esc(u.username) + '</span>' : ''}${tagsHtml}</div>` +
          `<div class="list-sub">ID: ${u.id}</div></div>` +
          `<div class="list-amt muted">›</div>` +
          `</button>`
        );
      })
      .join('');
    h += '</div>';
    if (res.pages > 1) {
      h +=
        `<div class="adm-pager">` +
        `<button class="btn btn-soft btn-sm" type="button" data-adm="users-page" data-page="${res.page - 1}" data-pick="${pick ? '1' : '0'}"${res.page <= 0 ? ' disabled' : ''}>← Oldingi</button>` +
        `<span class="muted small">${res.page + 1} / ${res.pages}</span>` +
        `<button class="btn btn-soft btn-sm" type="button" data-adm="users-page" data-page="${res.page + 1}" data-pick="${pick ? '1' : '0'}"${res.page >= res.pages - 1 ? ' disabled' : ''}>Keyingi →</button>` +
        `</div>`;
    }
    return h;
  }

  async function loadAdminUsers(page, q) {
    S.admin.userQ = q == null ? S.admin.userQ : q;
    const qs = `users?page=${Number(page) || 0}&q=${encodeURIComponent(S.admin.userQ || '')}`;
    const res = await adminApi(qs);
    $('sheetBody').innerHTML = admUsersHtml(res, false);
  }

  async function loadAdminMessage(page, q) {
    S.admin.userQ = q == null ? S.admin.userQ : q;
    const res = await adminApi(`users?page=${Number(page) || 0}&q=${encodeURIComponent(S.admin.userQ || '')}`);
    $('sheetBody').innerHTML =
      `<div class="field"><label for="admMsgId">Foydalanuvchi ID</label><input class="input" id="admMsgId" type="number" inputmode="numeric" placeholder="Masalan: 123456789"></div>` +
      `<div class="field"><label for="admMsgText">Xabar matni</label><textarea class="textarea" id="admMsgText" rows="4" placeholder="Xabar yozing..."></textarea></div>` +
      `<button class="btn btn-primary btn-block" type="button" data-adm="msg-send">✉️ Yuborish</button>` +
      `<div class="section-title">Foydalanuvchini tanlang</div>` +
      admUsersHtml(res, true);
  }

  async function openAdminUser(id, back) {
    S.admin.userBack = back || 'users';
    openSheet('👤 Foydalanuvchi', '<div class="empty">⏳ Yuklanmoqda...</div>');
    try {
      const res = await adminApi('user?id=' + encodeURIComponent(id));
      $('sheetBody').innerHTML = admUserCardHtml(res);
    } catch (e) {
      sheetMsg(e.message || 'Yuklab bo\'lmadi.', true);
    }
  }

  function admPermButtons(id, perms) {
    return (perms || [])
      .map(
        (p) =>
          `<button class="perm-btn${p.granted ? ' on' : ''}" type="button" data-adm="perm-toggle" data-id="${id}" data-perm="${esc(p.id)}" data-grant="${p.granted ? '0' : '1'}"${p.superOnly && !(S.me.admin && S.me.admin.isSuper) ? ' disabled' : ''}>` +
          `${p.granted ? '✅' : '⬜'} ${esc(p.label)}${p.superOnly ? ' 👑' : ''}</button>`
      )
      .join('');
  }

  function admUserCardHtml(res) {
    const u = res.user;
    const acc = res.account || {};
    const perms = (S.me && S.me.admin && S.me.admin.perms) || {};
    const isSup = S.me && S.me.admin && S.me.admin.isSuper;
    let h =
      `<div class="card-mini adm-lines">` +
      `<b>${esc(u.first_name || 'Nomsiz')}${u.username ? ' · @' + esc(u.username) : ''}</b>\n` +
      `ID: ${u.id}\n` +
      `Holati: ${u.blocked ? '🚫 bloklangan' : u.left ? '🚪 chiqqan' : '✅ faol'}\n` +
      `Admin: ${u.super ? '👑 bosh admin' : u.admin ? '🛡 admin' : "yo'q"}\n` +
      `Majburiy obuna: ${u.exempt ? '🕊 xalos qilingan' : '📌 talab qilinadi'}\n` +
      `Hisob raqami: ${esc(acc.no || '—')}\n` +
      `Hisobdagi pul: ${fmtSom(acc.balance)} so'm\n` +
      `Referal hisobi: ${fmtSom(acc.referral)} so'm\n` +
      `Kirdi: ${fmtDate(u.firstSeen)}\n` +
      `Oxirgi faollik: ${fmtDate(u.lastSeen)}` +
      `</div>`;
    if (!u.super && perms.users) {
      h +=
        `<button class="btn btn-soft btn-block" type="button" data-adm="user-act" data-id="${u.id}" data-act="${u.blocked ? 'unblock' : 'block'}">${u.blocked ? '✅ Blokdan chiqarish' : '🚫 Bloklash'}</button>` +
        `<button class="btn btn-soft btn-block" type="button" data-adm="user-act" data-id="${u.id}" data-act="${u.admin ? 'admin_remove' : 'admin_add'}">${u.admin ? "👑 Adminlikdan bo'shatish" : '👑 Admin etib tayinlash'}</button>`;
      if (!u.admin) {
        h += `<button class="btn btn-soft btn-block" type="button" data-adm="user-act" data-id="${u.id}" data-act="${u.exempt ? 'exempt_off' : 'exempt_on'}">${u.exempt ? '📌 Majburiy obunalarni tiklash' : '🕊 Majburiy obunalardan xalos qilish'}</button>`;
      }
    }
    if (res.perms && res.perms.length) {
      h += `<div class="label-row mt">🛡 Admin ruxsatlari</div>` + admPermButtons(u.id, res.perms);
    }
    if (perms.message) {
      h +=
        `<div class="label-row mt">✉️ Xabar yozish</div>` +
        `<textarea class="textarea" id="admMsgText" rows="3" placeholder="Xabar matnini yozing..."></textarea>` +
        `<button class="btn btn-primary btn-block" type="button" data-adm="msg-send" data-id="${u.id}">Yuborish</button>`;
    }
    if (res.texts && res.texts.length) {
      h += `<div class="label-row mt">📝 So'nggi matnlar (${res.texts.length})</div><div class="card-mini adm-lines">` + esc(res.texts.map((t) => `${fmtDate(t.t)} — ${String(t.text || '').replace(/\s+/g, ' ').slice(0, 100)}`).join('\n')) + '</div>';
    }
    if (res.usage && res.usage.length) {
      h += `<div class="label-row mt">📈 Xizmatlar tarixi (${res.usage.length})</div><div class="card-mini adm-lines">` + esc(res.usage.map((e) => `${fmtDate(e.t)} — ${e.label}${e.d ? ' — ' + String(e.d).replace(/\s+/g, ' ').slice(0, 80) : ''}`).join('\n')) + '</div>';
    }
    h += `<button class="btn btn-ghost btn-block" type="button" data-adm="user-back">← Ortga</button>`;
    return h;
  }

  // --- Statistika / xizmatlar / limitlar ---
  async function loadAdminStats() {
    const res = await adminApi('stats');
    $('sheetBody').innerHTML =
      `<div class="card-mini adm-lines">${esc(res.summary)}</div>` +
      `<div class="label-row">🕒 So'nggi kirish-chiqish</div>` +
      `<div class="card-mini adm-lines">${esc((res.events || []).join('\n') || "Yozuvlar yo'q.")}</div>`;
  }

  async function loadAdminUsage() {
    const res = await adminApi('usage');
    const totals = (res.totals || []).map((x) => `• ${x.label}: ${x.n} ta (${x.users} foydalanuvchi)`).join('\n') || "Hozircha yo'q.";
    $('sheetBody').innerHTML =
      `<div class="card-mini adm-lines">Jami foydalanish: ${res.total} ta\n\n${esc(totals)}</div>` +
      `<div class="label-row">🕒 So'nggi foydalanish</div>` +
      `<div class="card-mini adm-lines">${esc((res.recent || []).join('\n') || "Yozuvlar yo'q.")}</div>`;
  }

  async function loadAdminLimits(force) {
    const res = await adminApi('limits' + (force ? '?force=1' : ''));
    $('sheetBody').innerHTML =
      `<div class="card-mini adm-lines">${esc(res.text)}</div>` +
      `<button class="btn btn-primary btn-block" type="button" data-adm="limits-refresh">🔄 Yangilash</button>`;
  }

  // --- Admin ruxsatlari ---
  async function loadAdminAdmins() {
    const res = await adminApi('admins');
    const list = res.admins || [];
    if (!list.length) {
      sheetMsg("Hozircha adminlar yo'q. Admin tayinlash uchun «👥 Foydalanuvchilar» bo'limidan foydalanuvchini tanlang.");
      return;
    }
    $('sheetBody').innerHTML =
      `<div class="card-mini list-card" style="padding:0 14px">` +
      list
        .map(
          (a) =>
            `<button class="list-row adm-row" type="button" data-adm="admin-open" data-id="${a.id}">` +
            `<div class="list-ic">🛡</div>` +
            `<div class="list-main"><div class="list-title">${esc(a.name)}</div><div class="list-sub">${a.perms.filter((p) => p.granted).length} ta ruxsat yoqilgan</div></div>` +
            `<div class="list-amt muted">›</div>` +
            `</button>`
        )
        .join('') +
      '</div>';
  }

  async function openAdminPerms(id) {
    openSheet('🛡 Admin ruxsatlari', '<div class="empty">⏳ Yuklanmoqda...</div>');
    try {
      const res = await adminApi('admins');
      const a = (res.admins || []).find((x) => x.id === Number(id));
      if (!a) {
        sheetMsg('Admin topilmadi.', true);
        return;
      }
      $('sheetBody').innerHTML =
        `<div class="card-mini adm-lines">${esc(a.name)}\nID: ${a.id}</div>` +
        `<div class="label-row">Ruxsatni yoqish yoki o'chirish uchun ustiga bosing</div>` +
        admPermButtons(a.id, a.perms) +
        `<div class="hint">Yangi ruxsat berilganda adminga «📨 Admindan xabar» yuboriladi.</div>` +
        `<button class="btn btn-ghost btn-block" type="button" data-adm="admins-list">← Adminlar ro'yxati</button>`;
    } catch (e) {
      sheetMsg(e.message || 'Yuklab bo\'lmadi.', true);
    }
  }

  // --- E'lon ---
  function loadAdminBroadcast() {
    $('sheetBody').innerHTML =
      `<div class="card-mini muted small">E'lon barcha foydalanuvchilarga bot xabari sifatida boradi. Yuborilgach natija botga xabar qilib yuboriladi.</div>` +
      `<div class="field"><label for="admBcText">E'lon matni</label><textarea class="textarea" id="admBcText" rows="5" placeholder="E'lon matnini yozing..."></textarea></div>` +
      `<button class="btn btn-primary btn-block" type="button" data-adm="bc-send">📢 Yuborish</button>`;
  }

  // --- Majburiy obunalar ---
  async function loadAdminChannels() {
    const res = await adminApi('channels');
    const list = res.channels || [];
    let h = list.length
      ? list
          .map(
            (c) =>
              `<div class="pack-item" style="margin-bottom:8px"><div><div class="pack-name">${esc(c.title)}</div><div class="pack-price">${esc(c.link)}</div></div>` +
              `<button class="btn btn-soft btn-sm" type="button" data-adm="ch-del" data-idx="${c.idx}">🗑</button></div>`
          )
          .join('')
      : '<div class="empty">Hozircha majburiy obunalar yo\'q.</div>';
    h +=
      `<div class="field mt"><label for="admChLink">Yangi kanal havolasi</label><input class="input" id="admChLink" placeholder="https://t.me/kanal_nomi"></div>` +
      `<button class="btn btn-primary btn-block" type="button" data-adm="ch-add">➕ Qo'shish</button>` +
      `<div class="hint">Bot kanalda admin bo'lishi kerak.</div>`;
    $('sheetBody').innerHTML = h;
  }

  // --- To'lov sozlamalari ---
  async function loadAdminPay() {
    const res = await adminApi('pay');
    const packs = (res.packs || [])
      .map(
        (p) =>
          `<div class="pack-item"><div><div class="pack-name">${fmtSom(p.chars)} belgi</div><div class="pack-price">${fmtSom(p.price)} so'm</div></div>` +
          `<button class="btn btn-soft btn-sm" type="button" data-adm="pay-pack-del" data-idx="${p.idx}">🗑</button></div>`
      )
      .join('');
    $('sheetBody').innerHTML =
      `<div class="card-mini"><div class="label-row">💳 To'lov kartasi</div>` +
      `<input class="input" id="admCard" value="${esc(res.card || '')}" placeholder="8600 1234 5678 9012">` +
      `<button class="btn btn-primary btn-block" type="button" data-adm="pay-card">Saqlash</button></div>` +
      `<div class="card-mini"><div class="label-row">📦 TTS paketlari</div><div class="pack-list">${packs}</div>` +
      `<div class="field mt"><label for="admPackChars">Yangi paket: belgi soni</label><input class="input" id="admPackChars" type="number" inputmode="numeric" placeholder="1000"></div>` +
      `<div class="field"><label for="admPackPrice">Narxi (so'm)</label><input class="input" id="admPackPrice" type="number" inputmode="numeric" placeholder="12000"></div>` +
      `<button class="btn btn-soft btn-block" type="button" data-adm="pay-pack-add">➕ Paket qo'shish</button></div>` +
      `<div class="card-mini"><div class="label-row">🎵 Ovoz almashtirish narxi (so'm)</div>` +
      `<input class="input" id="admCoverPrice" type="number" inputmode="numeric" value="${Number(res.coverPrice) || 0}">` +
      `<button class="btn btn-primary btn-block" type="button" data-adm="pay-cover">Saqlash</button></div>`;
  }

  // --- Hisob raqam orqali ---
  function loadAdminAccount(profile) {
    let h =
      `<div class="adm-search">` +
      `<input class="input" id="admAccNo" inputmode="numeric" placeholder="Hisob raqami (8 xona)" value="${profile ? esc(profile.no) : ''}">` +
      `<button class="btn btn-soft btn-sm" type="button" data-adm="acc-lookup">🔎</button>` +
      `</div>`;
    if (profile) {
      h +=
        `<div class="card-mini adm-lines">👤 ${esc(profile.name)}${profile.username ? ' (@' + esc(profile.username) + ')' : ''}\n` +
        `ID: ${profile.uid}\n` +
        `💳 Hisob raqami: ${esc(profile.no || '—')}\n` +
        `💵 Hisob raqamidagi pul: ${fmtSom(profile.balance)} so'm\n` +
        `🎁 Referal hisobi: ${fmtSom(profile.referral)} so'm\n` +
        `🚦 Holati: ${profile.blocked ? '🚫 vaqtincha bloklangan' : '✅ faol'}` +
        `</div>` +
        `<div class="field"><label for="admAccAmt">Hisob raqamga pul o'tkazish (so'm)</label><input class="input" id="admAccAmt" type="number" inputmode="numeric" placeholder="50000"></div>` +
        `<button class="btn btn-primary btn-block" type="button" data-adm="acc-act" data-uid="${profile.uid}" data-act="add">💸 Pul o'tkazish</button>` +
        `<button class="btn btn-soft btn-block" type="button" data-adm="acc-act" data-uid="${profile.uid}" data-act="block">${profile.blocked ? '✅ Blokdan chiqarish' : '🚫 Vaqtinchalik bloklash'}</button>` +
        `<button class="btn btn-soft btn-block" type="button" data-adm="acc-act" data-uid="${profile.uid}" data-act="withdraw">📤 Oxirgi tushgan pulni yechish</button>`;
    } else {
      h += '<div class="hint">Foydalanuvchining hisob raqamini kiriting va 🔎 bosing.</div>';
    }
    $('sheetBody').innerHTML = h;
  }

  // --- Umumiy bosish handleri ---
  async function adminClick(ev) {
    const t = ev.target.closest('[data-adm]');
    if (!t || t.disabled) return;
    const act = t.dataset.adm;
    if (!act) return;
    const val = (id) => {
      const el = $(id);
      return el ? String(el.value || '').trim() : '';
    };
    const run = async (fn) => {
      if (t.disabled) return;
      t.disabled = true;
      try {
        await fn();
      } catch (e) {
        toast(e.message || 'Xatolik yuz berdi.', 'err');
        t.disabled = false;
      }
    };
    if (act === 'pending-decide') {
      const kind = t.dataset.kind;
      const ts = Number(t.dataset.t);
      const approve = t.dataset.approve === '1';
      return run(async () => {
        const res = await adminApi('pending', { method: 'POST', json: { kind, t: ts, approve } });
        toast(res.message || 'Bajarildi.', 'ok');
        haptic('success');
        await loadAdminPending();
        loadMe().catch(() => {});
      });
    }
    if (act === 'users-search') {
      const pick = t.dataset.pick === '1';
      const q = val('admUserQ');
      return run(async () => {
        S.admin.userQ = q;
        if (pick) await loadAdminMessage(0, q);
        else await loadAdminUsers(0, q);
        const el = $('admUserQ');
        if (el) el.value = q;
      });
    }
    if (act === 'users-page') {
      const page = Number(t.dataset.page) || 0;
      const pick = t.dataset.pick === '1';
      return run(async () => {
        if (pick) await loadAdminMessage(page, null);
        else await loadAdminUsers(page, null);
      });
    }
    if (act === 'user-open') {
      const id = Number(t.dataset.id);
      return run(() => openAdminUser(id, S.admin.section === 'message' ? 'message' : 'users'));
    }
    if (act === 'user-back') {
      const back = S.admin.userBack || 'users';
      openSheet(ADMIN_TITLES[back] || 'Admin panel', '<div class="empty">⏳ Yuklanmoqda...</div>');
      try {
        if (back === 'message') await loadAdminMessage(0, null);
        else await loadAdminUsers(S.admin.userPage || 0, null);
      } catch (e) {
        sheetMsg(e.message || 'Yuklab bo\'lmadi.', true);
      }
      return;
    }
    if (act === 'user-act') {
      const id = Number(t.dataset.id);
      const action = t.dataset.act;
      return run(async () => {
        const res = await adminApi('user', { method: 'POST', json: { id, action } });
        toast(res.message || 'Bajarildi.', 'ok');
        haptic('success');
        await openAdminUser(id, S.admin.userBack || 'users');
        loadMe().catch(() => {});
      });
    }
    if (act === 'perm-toggle') {
      const id = Number(t.dataset.id);
      const perm = t.dataset.perm;
      const grant = t.dataset.grant === '1';
      return run(async () => {
        const res = await adminApi('perms', { method: 'POST', json: { id, perm, grant } });
        toast(res.message || 'Saqlandi.', 'ok');
        haptic('success');
        if (S.admin.section === 'perms') await openAdminPerms(id);
        else await openAdminUser(id, S.admin.userBack || 'users');
        loadMe().catch(() => {});
      });
    }
    if (act === 'msg-pick') {
      const id = Number(t.dataset.id);
      const input = $('admMsgId');
      if (input) {
        input.value = String(id);
        toast('Foydalanuvchi tanlandi: ID ' + id, 'ok');
        const ta = $('admMsgText');
        if (ta) ta.focus();
      }
      return;
    }
    if (act === 'msg-send') {
      const id = t.dataset.id ? Number(t.dataset.id) : Number(val('admMsgId'));
      const text = val('admMsgText');
      if (!id) return toast('Foydalanuvchi ID sini kiriting yoki ro\'yxatdan tanlang.', 'err');
      if (!text) return toast('Xabar matnini yozing.', 'err');
      return run(async () => {
        const res = await adminApi('message', { method: 'POST', json: { id, text } });
        toast(res.message || 'Xabar yuborildi.', 'ok');
        haptic('success');
        const ta = $('admMsgText');
        if (ta) ta.value = '';
        t.disabled = false;
      });
    }
    if (act === 'bc-send') {
      const text = val('admBcText');
      if (!text) return toast("E'lon matnini yozing.", 'err');
      return run(async () => {
        const res = await adminApi('broadcast', { method: 'POST', json: { text } });
        toast(res.message || "E'lon yuborilmoqda.", 'ok');
        haptic('success');
        const ta = $('admBcText');
        if (ta) ta.value = '';
        t.disabled = false;
      });
    }
    if (act === 'limits-refresh') {
      return run(async () => {
        openSheet(ADMIN_TITLES.limits, '<div class="empty">⏳ Yangilanmoqda...</div>');
        await loadAdminLimits(true);
      });
    }
    if (act === 'admins-list') {
      openSheet(ADMIN_TITLES.perms, '<div class="empty">⏳ Yuklanmoqda...</div>');
      try {
        await loadAdminAdmins();
      } catch (e) {
        sheetMsg(e.message || 'Yuklab bo\'lmadi.', true);
      }
      return;
    }
    if (act === 'admin-open') {
      const id = Number(t.dataset.id);
      return run(() => openAdminPerms(id));
    }
    if (act === 'ch-add') {
      const link = val('admChLink');
      if (!link) return toast('Kanal havolasini kiriting.', 'err');
      return run(async () => {
        const res = await adminApi('channels', { method: 'POST', json: { action: 'add', link } });
        toast(res.message || 'Kanal qo\'shildi.', 'ok');
        haptic('success');
        await loadAdminChannels();
      });
    }
    if (act === 'ch-del') {
      const idx = Number(t.dataset.idx);
      return run(async () => {
        const res = await adminApi('channels', { method: 'POST', json: { action: 'del', idx } });
        toast(res.message || 'Kanal o\'chirildi.', 'ok');
        haptic('success');
        await loadAdminChannels();
      });
    }
    if (act === 'pay-card') {
      return run(async () => {
        const res = await adminApi('pay', { method: 'POST', json: { action: 'card', card: val('admCard') } });
        toast(res.message || 'Saqlandi.', 'ok');
        haptic('success');
        await loadAdminPay();
      });
    }
    if (act === 'pay-pack-add') {
      return run(async () => {
        const res = await adminApi('pay', {
          method: 'POST',
          json: { action: 'pack_add', chars: val('admPackChars'), price: val('admPackPrice') },
        });
        toast(res.message || 'Paket qo\'shildi.', 'ok');
        haptic('success');
        await loadAdminPay();
      });
    }
    if (act === 'pay-pack-del') {
      const idx = Number(t.dataset.idx);
      return run(async () => {
        const res = await adminApi('pay', { method: 'POST', json: { action: 'pack_del', idx } });
        toast(res.message || 'Paket o\'chirildi.', 'ok');
        haptic('success');
        await loadAdminPay();
      });
    }
    if (act === 'pay-cover') {
      return run(async () => {
        const res = await adminApi('pay', { method: 'POST', json: { action: 'cover_price', price: val('admCoverPrice') } });
        toast(res.message || 'Saqlandi.', 'ok');
        haptic('success');
        await loadAdminPay();
      });
    }
    if (act === 'acc-lookup') {
      const no = val('admAccNo');
      if (!no) return toast('Hisob raqamini kiriting.', 'err');
      return run(async () => {
        const res = await adminApi('account?no=' + encodeURIComponent(no));
        S.admin.accNo = no;
        loadAdminAccount(res.profile);
      });
    }
    if (act === 'acc-act') {
      const uid = Number(t.dataset.uid);
      const action = t.dataset.act;
      const body = { uid, action };
      if (action === 'add') {
        const amount = val('admAccAmt');
        if (!amount) return toast("Summani kiriting.", 'err');
        body.amount = amount;
      }
      return run(async () => {
        const res = await adminApi('account', { method: 'POST', json: body });
        toast(res.message || 'Bajarildi.', 'ok');
        haptic('success');
        loadAdminAccount(res.profile);
      });
    }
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
        tg.BackButton.onClick(() => goBack());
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
