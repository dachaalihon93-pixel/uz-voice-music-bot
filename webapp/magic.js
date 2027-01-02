/* Magic Kam — old kamera, yuz va qo'lni aniqlash, 5 soniya ushlash, neon sehrli shakllar. */
(() => {
  'use strict';

  const VISION_VER = '0.10.14';
  const VISION_BUNDLE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VER}/vision_bundle.mjs`;
  const VISION_WASM = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VER}/wasm`;
  const HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
  const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

  const HOLD_SECONDS = 5;
  const MAGIC_MS = 9000;
  const PALETTE = ['#22d3ee', '#f0abfc', '#a78bfa', '#f472b6', '#fbbf24', '#4ade80', '#60a5fa', '#fb7185'];
  const HAND_CONNECTIONS = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17],
  ];

  const $ = (id) => document.getElementById(id);

  const K = {
    stream: null,
    running: false,
    starting: false,
    raf: 0,
    ro: null,
    lastT: 0,
    lastDetect: 0,
    lastVideoTime: -1,
    lastPlayTry: 0,
    w: 0, h: 0, dpr: 1,
    faces: null,
    hands: null,
    modelsPromise: null,
    lastStatus: '',
    track: { hold: 0, prevPalm: null, face: null, hands: [], target: null, magicUntil: 0, spawnAt: 0 },
    shapes: [],
    parts: [],
    bursts: [],
  };

  // ---------- Helpers ----------
  function haptic(kind) {
    try {
      const tg = window.Telegram && window.Telegram.WebApp;
      if (!tg || !tg.HapticFeedback) return;
      if (kind === 'success') tg.HapticFeedback.notificationOccurred('success');
      else tg.HapticFeedback.impactOccurred(kind || 'light');
    } catch (e) {}
  }

  function setStatus(text) {
    if (text === K.lastStatus) return;
    K.lastStatus = text;
    const el = $('magicStatus');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('magic', text.indexOf('✨') === 0);
  }

  function showMsg(text) {
    const el = $('magicMsg');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
  }

  function hideMsg() {
    const el = $('magicMsg');
    if (el) el.classList.add('hidden');
  }

  function showRetry(show) {
    const el = $('magicRetryBtn');
    if (el) el.classList.toggle('hidden', !show);
  }

  function showStop(show) {
    const el = $('magicStopBtn');
    if (el) el.classList.toggle('hidden', !show);
  }

  function clearCanvas() {
    const cvs = $('magicCanvas');
    if (!cvs) return;
    const ctx = cvs.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cvs.width, cvs.height);
  }

  function cameraErrorText(err) {
    const name = (err && err.name) || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return "Kameraga ruxsat berilmadi. So'rov oynasida «Allow» ni bosing. Agar ruxsat bergan bo'lsangiz, Mini App ni qayta oching.";
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'Kamera topilmadi. Qurilmada kamera borligini tekshiring.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'Kamera band. Boshqa ilovadagi kamerani yopib, qayta urining.';
    }
    if (name === 'NotSupportedError') {
      return "Bu qurilma yoki brauzer kamerani qo'llab-quvvatlamaydi.";
    }
    if (name === 'ModelError') {
      return "Sehr modeli yuklanmadi. Internetni tekshirib, qayta urining.";
    }
    return "Kamerani ochib bo'lmadi. Qayta urinib ko'ring.";
  }

  // ---------- Modellar (MediaPipe, ochiq manba) ----------
  function loadModels() {
    if (K.modelsPromise) return K.modelsPromise;
    K.modelsPromise = (async () => {
      const vision = await import(VISION_BUNDLE);
      const fileset = await vision.FilesetResolver.forVisionTasks(VISION_WASM);
      const make = async (Ctor, opts) => {
        try {
          return await Ctor.createFromOptions(fileset, {
            ...opts,
            baseOptions: { ...opts.baseOptions, delegate: 'GPU' },
          });
        } catch (e) {
          return await Ctor.createFromOptions(fileset, {
            ...opts,
            baseOptions: { ...opts.baseOptions, delegate: 'CPU' },
          });
        }
      };
      const [hands, faces] = await Promise.all([
        make(vision.HandLandmarker, {
          runningMode: 'VIDEO',
          numHands: 2,
          minHandDetectionConfidence: 0.5,
          minHandPresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
          baseOptions: { modelAssetPath: HAND_MODEL },
        }),
        make(vision.FaceDetector, {
          runningMode: 'VIDEO',
          minDetectionConfidence: 0.5,
          baseOptions: { modelAssetPath: FACE_MODEL },
        }),
      ]);
      return { hands, faces };
    })().catch((e) => {
      K.modelsPromise = null;
      throw e;
    });
    return K.modelsPromise;
  }

  // ---------- Kamera ----------
  function stopStream() {
    if (K.stream) {
      try {
        K.stream.getTracks().forEach((tr) => tr.stop());
      } catch (e) {}
      K.stream = null;
    }
    const video = $('magicVideo');
    if (video) {
      try {
        video.pause();
      } catch (e) {}
      video.srcObject = null;
    }
  }

  function playVideo(video) {
    if (!video || !video.srcObject) return;
    try {
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) {}
  }

  function attachStream(video, stream) {
    // iOS/Android WebView uchun: muted va playsinline xossalarini majburiy qilamiz
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.autoplay = true;
    video.srcObject = stream;
    playVideo(video);
    // Metadata tayyor bo'lishi bilan yana bir marta ijro etamiz
    const onReady = () => playVideo(video);
    video.addEventListener('loadedmetadata', onReady, { once: true });
    video.addEventListener('canplay', onReady, { once: true });
  }

  async function openCamera() {
    const md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) {
      throw Object.assign(new Error('unsupported'), { name: 'NotSupportedError' });
    }
    try {
      return await md.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (e) {
      // Ba'zi qurilmalar aniqlangan cheklovlarni qabul qilmaydi — oddiy rejimda qayta so'raymiz
      const name = (e && e.name) || '';
      if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError' || name === 'TypeError') {
        return await md.getUserMedia({ video: true, audio: false });
      }
      throw e;
    }
  }

  async function start() {
    if (K.running || K.starting) return;
    K.starting = true;
    hideMsg();
    showRetry(false);
    showStop(true);
    setStatus("Kamera ruxsati so'ralmoqda...");

    const modelP = loadModels();
    modelP.catch(() => {});
    try {
      const stream = await openCamera();
      K.stream = stream;

      const video = $('magicVideo');
      attachStream(video, stream);

      // Kamera uzilganda xabar beramiz
      const tr0 = stream.getVideoTracks()[0];
      if (tr0) {
        tr0.addEventListener('ended', () => {
          if (K.running || K.starting) {
            stop();
            showMsg("Kamera uzildi. Qayta ochish uchun tugmani bosing.");
          }
        });
      }

      setStatus('Sehr tayyorlanmoqda...');
      let models;
      try {
        models = await modelP;
      } catch (e) {
        throw Object.assign(new Error('model'), { name: 'ModelError' });
      }
      K.hands = models.hands;
      K.faces = models.faces;

      resetTrack();
      K.lastT = 0;
      K.lastDetect = 0;
      K.lastVideoTime = -1;
      K.lastPlayTry = 0;
      K.w = 0;
      K.h = 0;
      K.running = true;
      K.starting = false;

      if (window.ResizeObserver && !K.ro) {
        K.ro = new ResizeObserver(() => resize());
        K.ro.observe($('magicStage'));
      }
      resize();
      showStop(true);
      showRetry(false);
      setStatus("Yuzingizni kameraga ko'rsating");
      haptic('light');
      K.raf = requestAnimationFrame(loop);
    } catch (err) {
      K.starting = false;
      K.running = false;
      stopStream();
      showStop(false);
      showRetry(true);
      clearCanvas();
      setStatus('Kamera ochilmadi');
      showMsg(cameraErrorText(err));
    }
  }

  function stop() {
    const wasActive = K.running || K.starting || K.stream;
    K.running = false;
    K.starting = false;
    if (K.raf) cancelAnimationFrame(K.raf);
    K.raf = 0;
    stopStream();
    K.shapes = [];
    K.parts = [];
    K.bursts = [];
    resetTrack();
    clearCanvas();
    showStop(false);
    showRetry(true);
    if (wasActive) {
      setStatus("Kamera o'chirilgan");
      showMsg("Kamera o'chirilgan. Sehrni boshlash uchun quyidagi tugmani bosing.");
    }
  }

  function resetTrack() {
    K.track.hold = 0;
    K.track.prevPalm = null;
    K.track.face = null;
    K.track.hands = [];
    K.track.target = null;
    K.track.magicUntil = 0;
    K.track.spawnAt = 0;
  }

  function resize() {
    const stage = $('magicStage');
    const cvs = $('magicCanvas');
    if (!stage || !cvs) return;
    const rect = stage.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (w === K.w && h === K.h && dpr === K.dpr) return;
    K.w = w;
    K.h = h;
    K.dpr = dpr;
    cvs.width = Math.round(w * dpr);
    cvs.height = Math.round(h * dpr);
  }

  // ---------- Kabling va aniqlash ----------
  function palmCenter(pts) {
    const idx = [0, 5, 9, 13, 17];
    let x = 0;
    let y = 0;
    let n = 0;
    for (const i of idx) {
      if (!pts[i]) continue;
      x += pts[i].x;
      y += pts[i].y;
      n++;
    }
    return n ? { x: x / n, y: y / n } : null;
  }

  function computeTarget(face, W, H) {
    if (face) {
      const r = Math.max(W * 0.15, Math.min(W * 0.26, face.w * 0.75));
      const x = Math.max(r * 1.05, Math.min(W - r * 1.05, face.x));
      const y = Math.max(r * 1.05, Math.min(H - r * 1.05, face.y + face.h * 0.95));
      return { x, y, r, face: true };
    }
    const r = W * 0.2;
    return { x: W / 2, y: H * 0.62, r, face: false };
  }

  function loop(now) {
    if (!K.running) return;
    K.raf = requestAnimationFrame(loop);
    const t = typeof now === 'number' ? now : performance.now();
    let dt = K.lastT ? (t - K.lastT) / 1000 : 0.016;
    K.lastT = t;
    dt = Math.min(0.05, Math.max(0.001, dt));

    resize();
    const cvs = $('magicCanvas');
    const ctx = cvs.getContext('2d');
    const W = K.w;
    const H = K.h;
    if (!W || !H) return;
    ctx.setTransform(K.dpr, 0, 0, K.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const video = $('magicVideo');
    if (!video) return;
    // Agar video avtomatik ijro etilmagan bo'lsa, vaqti-vaqti bilan qayta urinamiz
    if (video.srcObject && video.paused && t - K.lastPlayTry > 400) {
      K.lastPlayTry = t;
      playVideo(video);
    }
    if (video.readyState < 2 || !video.videoWidth || !K.hands || !K.faces) return;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const scale = Math.max(W / vw, H / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (W - dw) / 2;
    const oy = (H - dh) / 2;
    // Video ko'zgu (old kamera): gorizontal aks ettiriladi
    const mapX = (nx) => W - (ox + nx * dw);
    const mapY = (ny) => oy + ny * dh;

    const tr = K.track;
    let face = tr.face;
    let hands = tr.hands;

    // Aniqlashni ~25 fps bilan cheklaymiz
    if (video.currentTime !== K.lastVideoTime && t - K.lastDetect >= 40) {
      K.lastVideoTime = video.currentTime;
      K.lastDetect = t;
      try {
        const ts = Math.round(performance.now());
        const fres = K.faces.detectForVideo(video, ts);
        const hres = K.hands.detectForVideo(video, ts);

        let best = null;
        for (const d of (fres && fres.detections) || []) {
          const bb = d.boundingBox;
          if (!bb) continue;
          const cx = mapX((bb.originX + bb.width / 2) / vw);
          const cy = mapY((bb.originY + bb.height / 2) / vh);
          const bw = (bb.width / vw) * dw;
          const bh = (bb.height / vh) * dh;
          if (!best || bw * bh > best.w * best.h) best = { x: cx, y: cy, w: bw, h: bh };
        }
        if (best) {
          if (!face) face = { x: best.x, y: best.y, w: best.w, h: best.h, seenAt: t };
          else {
            face.x += (best.x - face.x) * 0.35;
            face.y += (best.y - face.y) * 0.35;
            face.w += (best.w - face.w) * 0.35;
            face.h += (best.h - face.h) * 0.35;
            face.seenAt = t;
          }
        }

        const hl = [];
        for (const lm of (hres && hres.landmarks) || []) {
          const pts = lm.map((p) => ({ x: mapX(p.x), y: mapY(p.y) }));
          if (pts.length) hl.push(pts);
        }
        hands = hl;
      } catch (e) {}
    }
    if (face && t - (face.seenAt || 0) > 450) face = null;
    tr.face = face;
    tr.hands = hands;

    const target = computeTarget(face, W, H);
    tr.target = target;

    // Qo'lni nishon zonasida qidirish
    let palmIn = null;
    if (hands.length) {
      let bestD = Infinity;
      let bestPalm = null;
      for (const pts of hands) {
        const p = palmCenter(pts);
        if (!p) continue;
        const d = Math.hypot(p.x - target.x, p.y - target.y);
        if (d < bestD) {
          bestD = d;
          bestPalm = p;
        }
      }
      if (bestPalm && bestD <= target.r * 1.15) palmIn = bestPalm;
    }

    // Holat mashinasi
    let hold = tr.hold;
    let magic = tr.magicUntil > 0;
    if (magic && t >= tr.magicUntil) {
      magic = false;
      tr.magicUntil = 0;
      hold = 0;
      tr.prevPalm = null;
    }

    let status = '';
    if (magic) {
      status = '✨ Magic!';
    } else if (!face) {
      status = "Yuzingizni kameraga ko'rsating";
      hold = Math.max(0, hold - dt * 4);
      tr.prevPalm = null;
    } else if (!palmIn) {
      status = "Qo'lingizni yorug' doiraga tushiring";
      hold = Math.max(0, hold - dt * 4);
      tr.prevPalm = null;
    } else {
      let stable = true;
      if (!tr.prevPalm) tr.prevPalm = { x: palmIn.x, y: palmIn.y };
      else {
        const mv = Math.hypot(palmIn.x - tr.prevPalm.x, palmIn.y - tr.prevPalm.y);
        if (mv > W * 0.045) stable = false;
        tr.prevPalm.x += (palmIn.x - tr.prevPalm.x) * 0.5;
        tr.prevPalm.y += (palmIn.y - tr.prevPalm.y) * 0.5;
      }
      if (stable) {
        hold = Math.min(HOLD_SECONDS, hold + dt);
        status = 'Yaxshi! Qimirlamang — ushlab turing';
      } else {
        hold = Math.max(0, hold - dt * 2.5);
        status = "Qimirlamang — qo'lni ushlab turing";
      }
    }

    if (!magic && hold >= HOLD_SECONDS && face && palmIn) {
      magic = true;
      tr.magicUntil = t + MAGIC_MS;
      tr.spawnAt = 0;
      hold = HOLD_SECONDS;
      triggerBurst(target, palmIn);
      haptic('success');
      status = '✨ Magic!';
    }

    if (magic) {
      if (t >= tr.spawnAt) {
        tr.spawnAt = t + 200;
        spawnShape(target, palmIn);
        spawnParticles(target, palmIn, 4);
      }
    }
    tr.hold = hold;
    setStatus(status);

    // ---------- Chizish ----------
    if (face) drawFace(ctx, face, t, magic);
    for (const pts of hands) drawHand(ctx, pts, t, magic);
    if (!magic) drawGuide(ctx, target, hold, t);
    drawEffects(ctx, dt, t);
  }

  // ---------- Chizish: yuz va qo'l ----------
  function drawFace(ctx, f, t, magic) {
    const pad = f.w * 0.12;
    const x = f.x - f.w / 2 - pad;
    const y = f.y - f.h / 2 - pad;
    const w = f.w + pad * 2;
    const h = f.h + pad * 2;
    const c = magic ? `hsl(${(t * 0.12) % 360}, 95%, 68%)` : '#22d3ee';
    const len = Math.min(w, h) * 0.22;
    ctx.save();
    ctx.strokeStyle = c;
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.shadowColor = c;
    ctx.shadowBlur = 14;
    const corners = [
      [x, y, 1, 1],
      [x + w, y, -1, 1],
      [x + w, y + h, -1, -1],
      [x, y + h, 1, -1],
    ];
    for (const [cx, cy, sx, sy] of corners) {
      ctx.beginPath();
      ctx.moveTo(cx + sx * len, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + sy * len);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawHand(ctx, pts, t, magic) {
    const hue = magic ? (t * 0.25) % 360 : 275;
    const col = magic ? `hsl(${hue}, 95%, 70%)` : '#c084fc';
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = col;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = col;
    ctx.shadowBlur = 12;
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      if (!pts[a] || !pts[b]) continue;
      ctx.moveTo(pts[a].x, pts[a].y);
      ctx.lineTo(pts[b].x, pts[b].y);
    }
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    for (const p of pts) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2.4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawGuide(ctx, target, hold, t) {
    const { x, y, r } = target;
    const prog = Math.max(0, Math.min(1, hold / HOLD_SECONDS));
    const hue = 280 - prog * 120;
    const col = `hsl(${hue}, 95%, 70%)`;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';

    // Yumshoq markaziy yorug'lik
    const g = ctx.createRadialGradient(x, y, r * 0.1, x, y, r * 1.25);
    g.addColorStop(0, `hsla(${hue}, 95%, 70%, ${0.16 + prog * 0.16})`);
    g.addColorStop(1, 'hsla(280, 95%, 70%, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.25, 0, Math.PI * 2);
    ctx.fill();

    // Tashqi aylanuvchi punktir halqa
    ctx.strokeStyle = 'rgba(240, 171, 252, 0.75)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([5, 12]);
    ctx.lineDashOffset = -t * 0.02;
    ctx.beginPath();
    ctx.arc(x, y, r + 9, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Asosiy neon halqa
    const pulse = 1 + Math.sin(t / 300) * 0.025;
    ctx.strokeStyle = col;
    ctx.lineWidth = 3;
    ctx.shadowColor = col;
    ctx.shadowBlur = 18;
    ctx.beginPath();
    ctx.arc(x, y, r * pulse, 0, Math.PI * 2);
    ctx.stroke();

    // Progress yoyi
    if (prog > 0.001) {
      ctx.lineWidth = 7;
      ctx.lineCap = 'round';
      ctx.strokeStyle = `hsl(${hue}, 100%, 74%)`;
      ctx.shadowBlur = 22;
      ctx.beginPath();
      ctx.arc(x, y, r * pulse, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * prog);
      ctx.stroke();
    }

    // Markazdagi yulduzcha
    const sp = 1 + Math.sin(t / 220) * 0.12;
    const sr = r * 0.16 * sp;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.shadowColor = col;
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.moveTo(x, y - sr);
    ctx.lineTo(x + sr * 0.28, y - sr * 0.28);
    ctx.lineTo(x + sr, y);
    ctx.lineTo(x + sr * 0.28, y + sr * 0.28);
    ctx.lineTo(x, y + sr);
    ctx.lineTo(x - sr * 0.28, y + sr * 0.28);
    ctx.lineTo(x - sr, y);
    ctx.lineTo(x - sr * 0.28, y - sr * 0.28);
    ctx.closePath();
    ctx.stroke();

    // Qolgan vaqt
    if (hold > 0.05) {
      const remain = Math.max(0, HOLD_SECONDS - hold);
      ctx.font = '800 28px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#ffffff';
      ctx.shadowColor = col;
      ctx.shadowBlur = 16;
      ctx.fillText(remain.toFixed(1), x, y);
    }
    ctx.restore();
  }

  // ---------- Chizish: neon effektlar ----------
  function triggerBurst(target, palm) {
    const x = palm ? (target.x + palm.x) / 2 : target.x;
    const y = palm ? (target.y + palm.y) / 2 : target.y;
    K.bursts.push({ x, y, t: 0, life: 0.9, hue: Math.random() * 360 });
    for (let i = 0; i < 10; i++) spawnShape(target, palm);
    spawnParticles(target, palm, 40);
  }

  function spawnShape(target, palm) {
    if (K.shapes.length >= 48) K.shapes.shift();
    const x0 = palm ? palm.x * 0.55 + target.x * 0.45 : target.x;
    const y0 = palm ? palm.y * 0.55 + target.y * 0.45 : target.y;
    const ang = Math.random() * Math.PI * 2;
    const dist = target.r * (0.15 + Math.random() * 1.55);
    const kinds = ['tri', 'sq', 'pent', 'hex', 'star', 'ring', 'diamond'];
    K.shapes.push({
      kind: kinds[(Math.random() * kinds.length) | 0],
      x: x0 + Math.cos(ang) * dist,
      y: y0 + Math.sin(ang) * dist * 0.85,
      r: target.r * (0.2 + Math.random() * 0.45),
      rot: Math.random() * Math.PI * 2,
      vr: (Math.random() - 0.5) * 3.4,
      t: 0,
      life: 1.5 + Math.random() * 1.1,
      color: PALETTE[(Math.random() * PALETTE.length) | 0],
    });
  }

  function spawnParticles(target, palm, n) {
    const x0 = palm ? (target.x + palm.x) / 2 : target.x;
    const y0 = palm ? (target.y + palm.y) / 2 : target.y;
    for (let i = 0; i < n; i++) {
      if (K.parts.length >= 180) K.parts.shift();
      const ang = Math.random() * Math.PI * 2;
      const sp = target.r * (0.6 + Math.random() * 2.6);
      K.parts.push({
        x: x0 + (Math.random() - 0.5) * target.r * 0.6,
        y: y0 + (Math.random() - 0.5) * target.r * 0.6,
        vx: Math.cos(ang) * sp,
        vy: Math.sin(ang) * sp - target.r * 0.4,
        t: 0,
        life: 0.7 + Math.random() * 1.1,
        size: 1.4 + Math.random() * 2.6,
        color: PALETTE[(Math.random() * PALETTE.length) | 0],
      });
    }
  }

  function traceShape(ctx, s, rr) {
    ctx.beginPath();
    if (s.kind === 'ring') {
      ctx.arc(s.x, s.y, rr, 0, Math.PI * 2);
      return;
    }
    let sides = 3;
    if (s.kind === 'sq' || s.kind === 'diamond') sides = 4;
    else if (s.kind === 'pent') sides = 5;
    else if (s.kind === 'hex' || s.kind === 'star') sides = 6;
    const star = s.kind === 'star';
    const n = star ? sides * 2 : sides;
    for (let i = 0; i < n; i++) {
      const a = s.rot + (i * Math.PI * 2) / n - Math.PI / 2;
      const rad = star ? (i % 2 ? rr * 0.46 : rr) : rr;
      const px = s.x + Math.cos(a) * rad;
      const py = s.y + Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  function drawEffects(ctx, dt, t) {
    if (!K.shapes.length && !K.parts.length && !K.bursts.length) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';

    // Portlash nurlari
    for (let i = K.bursts.length - 1; i >= 0; i--) {
      const b = K.bursts[i];
      b.t += dt;
      if (b.t >= b.life) {
        K.bursts.splice(i, 1);
        continue;
      }
      const p = b.t / b.life;
      const alpha = 1 - p;
      const rays = 24;
      for (let j = 0; j < rays; j++) {
        const a = (j / rays) * Math.PI * 2 + b.hue * 0.01 + p * 0.7;
        const r0 = K.track.target ? K.track.target.r * (0.8 + p * 3.2) : 60 + p * 200;
        const r1 = r0 + 18 + p * 34;
        ctx.strokeStyle = `hsla(${(b.hue + j * 15) % 360}, 100%, 72%, ${alpha * 0.85})`;
        ctx.lineWidth = 2.2;
        ctx.shadowColor = `hsl(${(b.hue + j * 15) % 360}, 100%, 70%)`;
        ctx.shadowBlur = 14;
        ctx.beginPath();
        ctx.moveTo(b.x + Math.cos(a) * r0, b.y + Math.sin(a) * r0);
        ctx.lineTo(b.x + Math.cos(a) * r1, b.y + Math.sin(a) * r1);
        ctx.stroke();
      }
    }

    // Geometrik neon shakllar
    for (let i = K.shapes.length - 1; i >= 0; i--) {
      const s = K.shapes[i];
      s.t += dt;
      if (s.t >= s.life) {
        K.shapes.splice(i, 1);
        continue;
      }
      s.rot += s.vr * dt;
      const p = s.t / s.life;
      const alpha = Math.sin(Math.PI * Math.min(1, p));
      const grow = 1 - Math.pow(1 - Math.min(1, p * 3.2), 3);
      const rr = s.r * (0.35 + 0.65 * grow);
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = s.color;
      ctx.shadowColor = s.color;
      ctx.shadowBlur = 18;
      ctx.lineWidth = 2.4;
      traceShape(ctx, s, rr);
      ctx.stroke();
      if (s.kind === 'ring') {
        ctx.globalAlpha = alpha * 0.7;
        traceShape(ctx, s, rr * 0.72);
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else {
        ctx.globalAlpha = alpha * 0.16;
        ctx.fillStyle = s.color;
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    // Uchqunlar
    for (let i = K.parts.length - 1; i >= 0; i--) {
      const q = K.parts[i];
      q.t += dt;
      if (q.t >= q.life) {
        K.parts.splice(i, 1);
        continue;
      }
      q.x += q.vx * dt;
      q.y += q.vy * dt;
      q.vx *= 0.985;
      q.vy *= 0.985;
      const p = q.t / q.life;
      const alpha = 1 - p;
      const size = q.size * (1 - p * 0.6);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = q.color;
      ctx.shadowColor = q.color;
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.arc(q.x, q.y, Math.max(0.4, size), 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.restore();
  }

  // ---------- Bog'lash ----------
  function bind() {
    const openBtn = $('magicOpenBtn');
    if (openBtn) openBtn.addEventListener('click', () => start());
    const retryBtn = $('magicRetryBtn');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        stop();
        start();
      });
    }
    const stopBtn = $('magicStopBtn');
    if (stopBtn) stopBtn.addEventListener('click', () => stop());
    // Video to'xtab qolsa, bosilganda qayta ijro etamiz (ba'zi WebView da avtoijro bloklanadi)
    const video = $('magicVideo');
    if (video) {
      video.addEventListener('click', () => playVideo(video));
      video.addEventListener('pause', () => {
        if (K.running && video.srcObject && !video.ended) setTimeout(() => { if (K.running) playVideo(video); }, 150);
      });
      video.addEventListener('loadeddata', () => playVideo(video));
    }
    window.addEventListener('pagehide', () => stop());
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  window.MagicKam = { start, stop };
})();
