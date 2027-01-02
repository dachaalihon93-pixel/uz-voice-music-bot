/* Magic Kam — qo'l imolari bilan neon shakllar.
   O'ng qo'l: 2 barmoq — aylanuvchi neon tayoqcha, 3 barmoq — neon uchburchak (animatsiya bilan).
   Chap qo'l: 1 barmoq — shaklni harakatlantirish/aylantirish, 2 barmoq — 3D neon.
   O'ng qo'l kameradan chiqsa — shakl parchalanadi. */
(() => {
  'use strict';

  const VISION_VER = '0.10.14';
  // Avval o'z serverimizdagi fayllar, ishlamasa CDN
  const LOCAL = {
    bundle: '/app/vendor/vision_bundle.mjs',
    wasm: '/app/vendor/wasm',
    model: '/app/vendor/hand_landmarker.task',
  };
  const CDN = {
    bundle: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VER}/vision_bundle.mjs`,
    wasm: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VER}/wasm`,
    model: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
  };

  const PALETTE = ['#22d3ee', '#f0abfc', '#a78bfa', '#f472b6', '#fbbf24', '#4ade80', '#60a5fa', '#fb7185'];
  const HAND_CONNECTIONS = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17],
  ];

  // Qo'l bir necha kadr ko'rinmasa — yo'qolgan hisoblanadi
  const LOST_MS = 220;
  const MORPH_SEC = 0.55;
  const MODE3D_SEC = 0.4;
  const ROT_SPEED = 1.7;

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
    hands: null,
    modelsPromise: null,
    lastStatus: '',
    tr: { right: null, left: null, rightAt: 0, leftAt: 0, lastRightAt: 0, leftTip: null },
    shape: null,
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
    el.classList.toggle('magic', text.indexOf('✦') === 0);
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
      return 'Qo\'l aniqlash modeli yuklanmadi. Internetni tekshirib, qayta urining.';
    }
    return "Kamerani ochib bo'lmadi. Qayta urinib ko'ring.";
  }

  // ---------- Model (MediaPipe HandLandmarker, ochiq manba) ----------
  async function createHands(src) {
    const vision = await import(src.bundle);
    const fileset = await vision.FilesetResolver.forVisionTasks(src.wasm);
    const make = async (delegate) => vision.HandLandmarker.createFromOptions(fileset, {
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
      baseOptions: { modelAssetPath: src.model, delegate },
    });
    try {
      return { hands: await make('GPU') };
    } catch (e) {
      return { hands: await make('CPU') };
    }
  }

  function loadModels() {
    if (K.modelsPromise) return K.modelsPromise;
    K.modelsPromise = (async () => {
      try {
        return await createHands(LOCAL);
      } catch (e) {
        return await createHands(CDN);
      }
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

      const tr0 = stream.getVideoTracks()[0];
      if (tr0) {
        tr0.addEventListener('ended', () => {
          if (K.running || K.starting) {
            stop();
            showMsg('Kamera uzildi. Qayta ochish uchun tugmani bosing.');
          }
        });
      }

      setStatus('Qo\'l aniqlash tayyorlanmoqda...');
      showMsg("Qo'l aniqlash modeli yuklanmoqda...");
      let models;
      try {
        models = await modelP;
      } catch (e) {
        throw Object.assign(new Error('model'), { name: 'ModelError' });
      }
      K.hands = models.hands;
      hideMsg();

      resetAll();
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
      setStatus("Qo'lingizni kameraga ko'rsating");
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
    resetAll();
    clearCanvas();
    showStop(false);
    showRetry(true);
    if (wasActive) {
      setStatus("Kamera o'chirilgan");
      showMsg("Kamera o'chirilgan. Sehrni boshlash uchun quyidagi tugmani bosing.");
    }
  }

  function resetAll() {
    K.tr.right = null;
    K.tr.left = null;
    K.tr.rightAt = 0;
    K.tr.leftAt = 0;
    K.tr.lastRightAt = 0;
    K.tr.leftTip = null;
    K.shape = null;
    K.parts = [];
    K.bursts = [];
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

  // ---------- Qo'l tahlili ----------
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

  function countFingers(pts) {
    const w = pts[0];
    if (!w) return 0;
    const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    let n = 0;
    for (const [tip, pip] of [[8, 6], [12, 10], [16, 14], [20, 18]]) {
      if (!pts[tip] || !pts[pip]) continue;
      if (d(pts[tip], w) > d(pts[pip], w) * 1.05) n++;
    }
    return n;
  }

  // ---------- Loop ----------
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
    if (video.srcObject && video.paused && t - K.lastPlayTry > 400) {
      K.lastPlayTry = t;
      playVideo(video);
    }
    if (video.readyState < 2 || !video.videoWidth || !K.hands) {
      drawEffects(ctx, dt, t);
      return;
    }

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const scale = Math.max(W / vw, H / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (W - dw) / 2;
    const oy = (H - dh) / 2;
    // Video oyna kabi ko'zgu (old kamera): gorizontal aks ettiriladi
    const mapX = (nx) => W - (ox + nx * dw);
    const mapY = (ny) => oy + ny * dh;

    // Qo'llarni ~30 fps bilan aniqlaymiz
    if (video.currentTime !== K.lastVideoTime && t - K.lastDetect >= 33) {
      K.lastVideoTime = video.currentTime;
      K.lastDetect = t;
      try {
        const hres = K.hands.detectForVideo(video, Math.round(t));
        const found = { R: null, L: null };
        const lms = (hres && hres.landmarks) || [];
        for (let i = 0; i < lms.length; i++) {
          const pts = lms[i].map((p) => ({ x: mapX(p.x), y: mapY(p.y) }));
          if (!pts.length || !pts[0] || !pts[9]) continue;
          const palm = palmCenter(pts);
          if (!palm) continue;
          const sizePx = Math.hypot(pts[0].x - pts[9].x, pts[0].y - pts[9].y);
          // Ekranda ko'zgu ko'rinish: odamning o'ng qo'li ekranning o'ng tomonida bo'ladi.
          const side = palm.x > W / 2 ? 'R' : 'L';
          const rec = { pts, palm, scalePx: sizePx, fingers: countFingers(pts), seenAt: t };
          if (!found[side] || rec.scalePx > found[side].scalePx) found[side] = rec;
        }
        if (found.R) {
          K.tr.right = found.R;
          K.tr.rightAt = t;
        }
        if (found.L) {
          K.tr.left = found.L;
          K.tr.leftAt = t;
        }
      } catch (e) {}
    }
    const right = K.tr.right && t - K.tr.rightAt <= LOST_MS ? K.tr.right : null;
    const left = K.tr.left && t - K.tr.leftAt <= LOST_MS ? K.tr.left : null;


    // ---------- O'ng qo'l: shakl turi ----------
    if (right) {
      K.tr.lastRightAt = t;
      const gesture = right.fingers >= 3 ? 'tri' : right.fingers === 2 ? 'rod' : null;
      if (!K.shape) {
        if (gesture) {
          K.shape = newShape(gesture, right, W);
          haptic('light');
        }
      } else {
        const s = K.shape;
        if (gesture && s.type !== gesture) {
          s.type = gesture;
          haptic('medium');
        }
        s.anchor = { x: right.palm.x, y: right.palm.y };
        s.handScale = right.scalePx;
      }
    } else if (K.shape && t - K.tr.lastRightAt > LOST_MS) {
      dissolveShape(K.shape, t);
      K.shape = null;
      haptic('heavy');
    }

    // ---------- Chap qo'l: harakat va 3D ----------
    const s = K.shape;
    if (s) {
      let target3d = 0;
      let tx = s.anchor ? s.anchor.x : s.x;
      let ty = s.anchor ? s.anchor.y : s.y;
      if (left) {
        if (left.fingers >= 2) {
          target3d = 1;
          K.tr.leftTip = null;
        } else if (left.fingers === 1) {
          const tip = left.pts[8];
          if (tip) {
            tx = tip.x;
            ty = tip.y;
            if (K.tr.leftTip) {
              s.angle += (tip.x - K.tr.leftTip.x) * 0.035;
            }
            K.tr.leftTip = { x: tip.x, y: tip.y };
          }
        } else {
          K.tr.leftTip = null;
        }
      } else {
        K.tr.leftTip = null;
      }
      s.target3d = target3d;
      s.tx = tx;
      s.ty = ty;
    }

    // ---------- Shaklni yangilash ----------
    if (s) {
      const k = Math.min(1, dt * 10);
      s.x += (s.tx - s.x) * k;
      s.y += (s.ty - s.y) * k;
      const targetL = Math.max(W * 0.16, Math.min(W * 0.44, (s.handScale || W * 0.12) * 2.4));
      s.L += (targetL - s.L) * Math.min(1, dt * 8);
      const tm = s.type === 'tri' ? 1 : 0;
      if (s.morph < tm) s.morph = Math.min(tm, s.morph + dt / MORPH_SEC);
      else if (s.morph > tm) s.morph = Math.max(tm, s.morph - dt / MORPH_SEC);
      if (s.m3d < s.target3d) s.m3d = Math.min(s.target3d, s.m3d + dt / MODE3D_SEC);
      else if (s.m3d > s.target3d) s.m3d = Math.max(s.target3d, s.m3d - dt / MODE3D_SEC);
      s.angle += ROT_SPEED * dt;
      s.appear = Math.min(1, s.appear + dt * 4);
    }

    // ---------- Holat matni ----------
    let status;
    if (!right && !left) {
      status = "Qo'lingizni kameraga ko'rsating";
    } else if (!s) {
      if (right) status = "O'ng qo'lda hozir 2 barmoq qiling (aniqlandi: " + right.fingers + ")";
      else status = "O'ng qo'lingizni ekranning o'ng tomonida ko'rsating";
    } else {
      const name = s.type === 'tri' ? 'neon uchburchak' : 'neon tayoqcha';
      let extra = '';
      if (target3dStatus(s)) extra = ' • 3D';
      else if (left && left.fingers === 1 && right) extra = " • chap qo'l bilan harakatlantiring";
      status = "O'ng qo'l: " + name + extra;
    }
    setStatus(status);

    // ---------- Chizish ----------
    if (right) {
      drawHandSkeleton(ctx, right.pts, '#22d3ee');
      drawPalmPulse(ctx, right, '#22d3ee', t);
    }
    if (left) {
      drawHandSkeleton(ctx, left.pts, '#c084fc');
      drawPalmPulse(ctx, left, '#c084fc', t);
    }
    if (s) drawShape(ctx, s, t);
    drawEffects(ctx, dt, t);
  }

  function target3dStatus(s) {
    return s && s.target3d > 0;
  }

  // ---------- Shakl ----------
  function newShape(type, right, W) {
    const L = Math.max(W * 0.16, Math.min(W * 0.44, right.scalePx * 2.4));
    return {
      type,
      x: right.palm.x,
      y: right.palm.y,
      tx: right.palm.x,
      ty: right.palm.y,
      anchor: { x: right.palm.x, y: right.palm.y },
      handScale: right.scalePx,
      L,
      angle: Math.random() * Math.PI * 2,
      morph: type === 'tri' ? 1 : 0,
      m3d: 0,
      target3d: 0,
      appear: 0,
    };
  }

  function smooth(x) {
    return x * x * (3 - 2 * x);
  }

  function shapeVerts(s) {
    const L = s.L;
    const e = smooth(s.morph);
    const H = L * 0.9;
    const rod = [[-L / 2, 0], [L / 2, 0], [0, 0]];
    const tri = [[0, -H * 0.58], [L / 2, H * 0.42], [-L / 2, H * 0.42]];
    return rod.map((p, i) => [
      (1 - e) * p[0] + e * tri[i][0],
      (1 - e) * p[1] + e * tri[i][1],
    ]);
  }

  function tracePoly(ctx, verts) {
    ctx.beginPath();
    ctx.moveTo(verts[0].x, verts[0].y);
    for (let i = 1; i < verts.length; i++) ctx.lineTo(verts[i].x, verts[i].y);
    ctx.closePath();
  }

  function rot3(p, rx, ry) {
    const cy = Math.cos(ry);
    const sy = Math.sin(ry);
    const x1 = p.x * cy + p.z * sy;
    const z1 = -p.x * sy + p.z * cy;
    const cx = Math.cos(rx);
    const sx = Math.sin(rx);
    const y1 = p.y * cx - z1 * sx;
    const z2 = p.y * sx + z1 * cx;
    return { x: x1, y: y1, z: z2 };
  }

  function drawEdges(ctx, verts3, edges, proj, color, alpha, lw) {
    if (alpha <= 0.01) return;
    ctx.globalAlpha = alpha * 0.4;
    ctx.strokeStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 22;
    ctx.lineWidth = lw * 2;
    ctx.beginPath();
    for (const [a, b] of edges) {
      const pa = proj(verts3[a]);
      const pb = proj(verts3[b]);
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
    }
    ctx.stroke();
    ctx.globalAlpha = alpha;
    ctx.shadowBlur = 10;
    ctx.lineWidth = lw;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    // uchlari
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;
    for (const v of verts3) {
      const p = proj(v);
      ctx.beginPath();
      ctx.arc(p.x, p.y, lw * 0.9, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawShape(ctx, s, t) {
    const L = s.L;
    const e = smooth(s.morph);
    const m = smooth(s.m3d);
    const ap = s.appear;
    const hue = (t * 0.11) % 360;
    const col = `hsl(${hue}, 100%, 68%)`;
    const col2 = `hsl(${(hue + 60) % 360}, 100%, 74%)`;

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // ----- 2D neon -----
    if (m < 0.999) {
      const cr = Math.cos(s.angle);
      const sr = Math.sin(s.angle);
      const verts = shapeVerts(s).map(([x, y]) => ({
        x: s.x + x * cr - y * sr,
        y: s.y + x * sr + y * cr,
      }));
      const lw = (1 - e) * 10 + e * 5;
      const a2 = ap * (1 - m);
      // tashqi yorug'lik
      ctx.globalAlpha = a2 * 0.35;
      ctx.strokeStyle = col;
      ctx.shadowColor = col;
      ctx.shadowBlur = 28;
      ctx.lineWidth = lw * 2;
      tracePoly(ctx, verts);
      ctx.stroke();
      // asosiy neon chiziq
      ctx.globalAlpha = a2;
      ctx.shadowBlur = 16;
      ctx.lineWidth = lw;
      tracePoly(ctx, verts);
      ctx.stroke();
      // oq yadro
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(1.4, lw * 0.28);
      ctx.shadowBlur = 8;
      tracePoly(ctx, verts);
      ctx.stroke();
      // ichki yumshoq to'ldirish
      ctx.globalAlpha = a2 * 0.14;
      ctx.fillStyle = col;
      ctx.fill();
    }

    // ----- 3D neon -----
    if (m > 0.001) {
      const rx = 0.55 + Math.sin(t * 0.0007) * 0.35;
      const ry = s.angle * 0.9 + t * 0.0011;
      const f = L * 2.4;
      const proj = (p) => {
        const r = rot3(p, rx, ry);
        const k = f / (f + r.z);
        return { x: s.x + r.x * k, y: s.y + r.y * k };
      };
      const grow = 0.55 + 0.45 * ap;

      // Tayoqcha -> 3D to'rtburchak prizma
      const aRod = ap * m * Math.max(0, 1 - e);
      if (aRod > 0.01) {
        const hx = (L / 2) * grow;
        const hy = L * 0.07 * grow;
        const hz = L * 0.07 * grow;
        const v = [];
        for (const z of [-hz, hz]) {
          for (const y of [-hy, hy]) {
            for (const x of [-hx, hx]) v.push({ x, y, z });
          }
        }
        const edges = [
          [0, 1], [1, 3], [3, 2], [2, 0],
          [4, 5], [5, 7], [7, 6], [6, 4],
          [0, 4], [1, 5], [2, 6], [3, 7],
        ];
        drawEdges(ctx, v, edges, proj, col2, aRod, 2.2);
      }

      // Uchburchak -> 3D uchburchak prizma
      const aTri = ap * m * e;
      if (aTri > 0.01) {
        const H = L * 0.9 * grow;
        const hz = L * 0.21 * grow;
        const base = [[0, -H * 0.58], [L * 0.5 * grow, H * 0.42], [-L * 0.5 * grow, H * 0.42]];
        const v = [];
        for (const z of [-hz, hz]) {
          for (const [x, y] of base) v.push({ x, y, z });
        }
        const edges = [
          [0, 1], [1, 2], [2, 0],
          [3, 4], [4, 5], [5, 3],
          [0, 3], [1, 4], [2, 5],
        ];
        drawEdges(ctx, v, edges, proj, col, aTri, 2.2);
      }
    }

    ctx.restore();
  }

  function drawPalmPulse(ctx, hand, color, t) {
    const r = Math.max(8, hand.scalePx * 0.28) + Math.sin(t * 0.008) * 3;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 16;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(hand.palm.x, hand.palm.y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // ---------- Qo'l skeleti ----------
  function drawHandSkeleton(ctx, pts, color) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.lineCap = 'round';
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      if (!pts[a] || !pts[b]) continue;
      ctx.moveTo(pts[a].x, pts[a].y);
      ctx.lineTo(pts[b].x, pts[b].y);
    }
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.globalAlpha = 0.6;
    for (const p of pts) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // ---------- Parchalanish va uchqunlar ----------
  function dissolveShape(s, t) {
    const cr = Math.cos(s.angle);
    const sr = Math.sin(s.angle);
    const verts = shapeVerts(s);
    const n = 54;
    for (let i = 0; i < n; i++) {
      const f = (i / n) * 3;
      const a = verts[Math.floor(f) % 3];
      const b = verts[(Math.floor(f) + 1) % 3];
      const u = f - Math.floor(f);
      const lx = a[0] + (b[0] - a[0]) * u;
      const ly = a[1] + (b[1] - a[1]) * u;
      const x = s.x + lx * cr - ly * sr;
      const y = s.y + lx * sr + ly * cr;
      const ang = Math.atan2(y - s.y, x - s.x) + (Math.random() - 0.5) * 0.9;
      const sp = s.L * (0.9 + Math.random() * 2.4);
      if (K.parts.length > 260) K.parts.shift();
      K.parts.push({
        x,
        y,
        vx: Math.cos(ang) * sp,
        vy: Math.sin(ang) * sp - s.L * 0.25,
        t: 0,
        life: 0.8 + Math.random() * 0.9,
        size: 1.5 + Math.random() * 2.8,
        color: PALETTE[(Math.random() * PALETTE.length) | 0],
      });
    }
    K.bursts.push({ x: s.x, y: s.y, t: 0, life: 0.8, hue: (t * 0.11) % 360, r: s.L * 0.45 });
  }

  function drawEffects(ctx, dt, t) {
    if (!K.parts.length && !K.bursts.length) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';

    // Parchalanish nurlari
    for (let i = K.bursts.length - 1; i >= 0; i--) {
      const b = K.bursts[i];
      b.t += dt;
      if (b.t >= b.life) {
        K.bursts.splice(i, 1);
        continue;
      }
      const p = b.t / b.life;
      const alpha = 1 - p;
      const rays = 20;
      for (let j = 0; j < rays; j++) {
        const a = (j / rays) * Math.PI * 2 + b.hue * 0.01 + p * 0.7;
        const r0 = b.r * (0.7 + p * 2.6);
        const r1 = r0 + 12 + p * 26;
        ctx.strokeStyle = `hsla(${(b.hue + j * 18) % 360}, 100%, 72%, ${alpha * 0.8})`;
        ctx.lineWidth = 2;
        ctx.shadowColor = `hsl(${(b.hue + j * 18) % 360}, 100%, 70%)`;
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.moveTo(b.x + Math.cos(a) * r0, b.y + Math.sin(a) * r0);
        ctx.lineTo(b.x + Math.cos(a) * r1, b.y + Math.sin(a) * r1);
        ctx.stroke();
      }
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
