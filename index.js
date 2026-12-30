import TelegramBot from 'node-telegram-bot-api';
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';

// Loglarga vaqt qo'shamiz
for (const k of ['log', 'error']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => orig(new Date().toISOString().slice(11, 19), ...a);
}
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  PDF_MAX_PAGES,
  PDF_SESSION_TTL_MS,
  PDF_MIN_CONFIDENCE,
  extractPdfImage,
  cleanPdfName,
  downloadTelegramFile,
  pdfOcr,
  buildPdf,
  buildImagePdf,
} from './pdf-tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const YTDLP = path.join(__dirname, 'bin', 'yt-dlp');

// YouTube cookies: server IP'si YouTube tomonidan bloklangani uchun yt-dlp'ga
// tizimga kirgan akkauntning cookies'i kerak bo'ladi.
// Render'da: YT_COOKIES_BASE64 (cookies.txt ning base64 ko'rinishi) yoki
// YT_COOKIES (cookies.txt matni) yoki YT_COOKIES_FILE (Render Secret File yo'li).
const YT_COOKIES_FILE = path.join(os.tmpdir(), 'yt-cookies.txt');
function ytCookieArgs() {
  const envFile = process.env.YT_COOKIES_FILE;
  if (envFile && fs.existsSync(envFile)) return ['--cookies', envFile];
  if (!fs.existsSync(YT_COOKIES_FILE)) {
    try {
      let txt = '';
      if (process.env.YT_COOKIES_BASE64) {
        txt = Buffer.from(process.env.YT_COOKIES_BASE64, 'base64').toString('utf8');
      } else if (process.env.YT_COOKIES) {
        txt = process.env.YT_COOKIES;
        if (!/^#\s*(HTTP Cookie File|Netscape)/m.test(txt)) {
          const dec = Buffer.from(txt.trim(), 'base64').toString('utf8');
          if (/^#\s*(HTTP Cookie File|Netscape)/m.test(dec)) txt = dec;
        }
      }
      if (!/^#\s*(HTTP Cookie File|Netscape)/m.test(txt)) return [];
      fs.writeFileSync(YT_COOKIES_FILE, txt, { mode: 0o600 });
    } catch {
      return [];
    }
  }
  return ['--cookies', YT_COOKIES_FILE];
}
function hasYtCookies() {
  return ytCookieArgs().length > 0;
}

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ELEVEN_KEY = process.env.ELEVENLABS_API_KEY;
const AZURE_KEY = process.env.AZURE_SPEECH_KEY;
const AZURE_REGION = process.env.AZURE_SPEECH_REGION;
const AZURE_VOICE = process.env.AZURE_SPEECH_VOICE || 'uz-UZ-SardorNeural';
const VOICE_ID = process.env.ELEVENLABS_VOICE_ID || 'EXAVITQu4vr4xnSDxMaL';
const MODEL_ID = process.env.ELEVENLABS_MODEL_ID || 'eleven_v4';
const LANGUAGE_CODE = process.env.ELEVENLABS_LANGUAGE_CODE || 'uz';

if (!TOKEN) { console.error('TELEGRAM_BOT_TOKEN yo\'q'); process.exit(1); }
if (!AZURE_KEY && !ELEVEN_KEY) { console.error('AZURE_SPEECH_KEY yoki ELEVENLABS_API_KEY yo\'q'); process.exit(1); }

const bot = new TelegramBot(TOKEN, { polling: false, request: { timeout: 120000 } });

// ---------- Tugmalar ----------
const BTN_TTS = '🎤 Matndan ovozga';
const BTN_PDF = '📄 Rasmdan PDF ga';
const BTN_PDF_DONE = '✅ Tayyor';
const BTN_PDF_CANCEL = '❌ Bekor qilish';
const BTN_SETTINGS = '⚙️ Ovoz sozlamalari';
const BTN_FEEDBACK = '📨 Takliflar va murojaatlar';
const BTN_SHARE = '🔗 Botni ulashish';
const BTN_ACCOUNT = '💰 Mening hisobim';
const BTN_WITHDRAW = '💸 Yechib olish';
const BTN_WD_CARD = '💳 Kartaga';
const BTN_WD_PHONE = '📱 Telefon raqam';
const BTN_FB_SUGGEST = '💡 Taklif';
const BTN_FB_REQUEST = '❗ Murojaat';
const fbPending = new Map(); // chatId -> 'taklif' | 'murojaat'

const BTN_SPEED = '🎚 Ovoz tezligi';
const BTN_CHARACTER = '🎭 Harakter';
const BTN_MY_VOICE = '🎙 Mening ovozim';
const BTN_MY_VOICES = '🗣 Mening ovozlarim';
const BTN_TTS_PACK = '🛒 Paket sotib olish';
const BTN_COVER = '🎵 Ovoz almashtirish';
const BTN_BACK = '⬅️ Ortga';

// TTS belgi limiti va sotib olinadigan paket (paket narxi admin panelda o'zgartiriladi)
const TTS_FREE_CHARS = 700;
let ttsPacks = [{ chars: 1000, price: 12000 }];
// Foydalanuvchi tanlagan paket: chatId -> paket indeksi
const ttsPick = new Map();
function ttsPackAt(i) {
  const idx = Number(i);
  if (Number.isInteger(idx) && idx >= 0 && idx < ttsPacks.length) return { idx, ...ttsPacks[idx] };
  return { idx: 0, ...ttsPacks[0] };
}
function ttsPackLines() {
  return ttsPacks.map((p, i) => `${i + 1}. ${p.chars} belgi — ${fmtSom(p.price)} so'm`).join('\n');
}

// Ovoz almashtirish (qo'shiqni cover qilish): narx admin panelda o'zgartiriladi
let coverPrice = 40000;
const coverCredits = new Map(); // chatId -> to'langan almashtirishlar soni
const coverPurchases = []; // { t, uid, price, status, method }
const coverBuyAt = new Map(); // chatId -> chek kutilayotgan vaqt
const coverBusy = new Set();
const COVER_FREE_TRIALS = 5; // har bir foydalanuvchiga bepul sinovlar soni
const coverTrials = new Map(); // chatId -> ishlatilgan bepul sinovlar soni
const coverPending = new Map(); // chatId -> { buf, voice, at }
function coverIsFree(id) {
  return isSuper(id) || hasPerm(id, 'voicecover');
}
function coverTrialLeft(uid) {
  return Math.max(0, COVER_FREE_TRIALS - (coverTrials.get(Number(uid)) || 0));
}

// ---------- Seed-VC: bepul, lokal qo'shiq ovozini almashtirish (ElevenLabs'siz) ----------
// Python xizmat seedvc_cover.py ni ishlatadi (Seed-VC + Demucs + FFmpeg).
// Yoqish: SEEDVC_ENABLE=1 muhit o'zgaruvchisi. Render bepul tarifida (512 MB) bu model
// sig'maydi, shuning uchun u yerda o'chiq turadi va eski ElevenLabs ishlayveradi.
const SEEDVC_ENABLED = /^(1|true|yes)$/i.test(process.env.SEEDVC_ENABLE || '');
const SEEDVC_PY = process.env.SEEDVC_PYTHON || 'python3';
const SEEDVC_SCRIPT = path.join(__dirname, 'seedvc_cover.py');
const SEEDVC_STEPS = Math.max(1, Math.min(100, Math.floor(Number(process.env.SEEDVC_STEPS) || 25)));
const SEEDVC_TIMEOUT_MS = Math.max(60000, Number(process.env.SEEDVC_TIMEOUT_SEC) || 3600) * 1000;
// Masofaviy Seed-VC: Render 512 MB da model sig'magani uchun qo'shiq GitHub Actions
// runnerida (bepul) qayta ishlanadi. Yoqish: SEEDVC_GH_ENABLE=1 muhit o'zgaruvchisi.
const SEEDVC_GH_ENABLED = /^(1|true|yes)$/i.test(process.env.SEEDVC_GH_ENABLE || '');
const SEEDVC_GH_REPO = process.env.SEEDVC_GH_REPO || 'dachaalihon93-pixel/uz-voice-music-bot';
const SEEDVC_GH_WORKFLOW = process.env.SEEDVC_GH_WORKFLOW || 'seedvc.yml';
const SEEDVC_PUBLIC_URL = String(process.env.RENDER_EXTERNAL_URL || 'https://uz-voice-music-bot.onrender.com').replace(/\/+$/, '');
const seedvcGhJobs = new Map(); // jobId -> GitHub Actions ishi holati
const VOICE_SAMPLES_DIR = path.join(__dirname, 'voice-samples');

function voiceSampleRel(uid, voiceId) {
  const safe = String(voiceId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  if (!safe) return null;
  return `voice-samples/${Number(uid)}-${safe}.ogg`;
}

function voiceSampleSaveLocal(rel, buf) {
  try {
    const file = path.join(__dirname, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
    return file;
  } catch (e) {
    console.error('Ovoz namunasi saqlanmadi:', e.message);
    return null;
  }
}

async function ghFileRequest(method, relPath, body) {
  if (!GH_DATA_TOKEN) return null;
  const res = await fetch(`https://api.github.com/repos/${GH_DATA_REPO}/contents/${relPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${GH_DATA_TOKEN}`,
      Accept: 'application/vnd.github+json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      'User-Agent': 'uz-voice-bot',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  return res.json().catch(() => null);
}

async function voiceSampleSaveCloud(rel, buf) {
  try {
    await ghFileRequest('PUT', rel, { message: `Ovoz namunasi: ${rel}`, content: buf.toString('base64') });
  } catch (e) {
    console.error('Ovoz namunasi bulutga saqlanmadi:', e.message);
  }
}

async function voiceSampleDeleteCloud(rel) {
  try {
    const cur = await ghFileRequest('GET', rel);
    if (cur && cur.sha) await ghFileRequest('DELETE', rel, { message: `Ovoz namunasi o'chirildi: ${rel}`, sha: cur.sha });
  } catch (e) {
    console.error('Ovoz namunasi bulutdan o\'chmadi:', e.message);
  }
}

function voiceSampleDeleteLocal(rel) {
  try {
    const file = path.join(__dirname, rel);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch { /* muhim emas */ }
}

async function voiceSampleGet(uid, voice) {
  // Foydalanuvchining saqlangan asl ovoz namunasi (lokal yoki bulutdan)
  const rel = voice && voice.sample ? String(voice.sample) : '';
  if (!rel || !/^voice-samples\/[A-Za-z0-9_.-]+$/.test(rel)) return null;
  const local = path.join(__dirname, rel);
  if (fs.existsSync(local)) return local;
  const cloud = await ghFileRequest('GET', rel).catch(() => null);
  if (!cloud || !cloud.content) return null;
  return voiceSampleSaveLocal(rel, Buffer.from(cloud.content, 'base64'));
}

// Seed-VC Python xizmati: model bir marta yuklanadi va jarayon ishlaguncha xotirada qoladi
let seedvcProc = null;
let seedvcReqSeq = 0;
const seedvcWaiters = new Map();

const SEEDVC_STAGE_TEXT = {
  queued: 'Navbatda kutilmoqda...',
  separate: 'Vokal ajratilmoqda...',
  features: 'Ovoz tahlil qilinmoqda...',
  synth: 'Yangi ovoz yaratilmoqda...',
  vocode: 'Ovoz tayyorlanmoqda...',
  encode: 'MP3 tayyorlanmoqda...',
};

function seedvcStart() {
  if (seedvcProc && !seedvcProc.killed && seedvcProc.exitCode === null) return seedvcProc;
  const env = { ...process.env };
  if (!env.SEEDVC_HOME) {
    const local = path.join(__dirname, 'seedvc-models');
    if (fs.existsSync(local)) env.SEEDVC_HOME = local;
  }
  const proc = spawn(SEEDVC_PY, [SEEDVC_SCRIPT, '--worker'], { cwd: __dirname, env, stdio: ['pipe', 'pipe', 'pipe'] });
  seedvcProc = proc;
  let outBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { console.error('Seed-VC javob xato:', line.slice(0, 200)); continue; }
      const w = seedvcWaiters.get(msg.id);
      if (!w) continue;
      if (msg.progress !== undefined && msg.ok === undefined) {
        if (w.onProgress) { try { w.onProgress(msg.progress, msg.stage); } catch { /* muhim emas */ } }
        continue;
      }
      seedvcWaiters.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.ok) w.resolve(msg);
      else w.reject(Object.assign(new Error(msg.message || 'Seed-VC xato'), { code: msg.error || 'seedvc' }));
    }
  });
  proc.stderr.on('data', (d) => {
    const s = d.toString().replace(/\r/g, '').trim();
    if (s) console.log('Seed-VC:', s.slice(-500));
  });
  const fail = (why) => {
    if (seedvcProc === proc) seedvcProc = null;
    for (const w of seedvcWaiters.values()) {
      clearTimeout(w.timer);
      w.reject(Object.assign(new Error(why), { code: 'seedvc' }));
    }
    seedvcWaiters.clear();
  };
  proc.on('exit', (code, sig) => fail(`Seed-VC jarayoni to'xtadi (${code || sig})`));
  proc.on('error', (e) => fail('Seed-VC ishga tushmadi: ' + e.message));
  console.log('Seed-VC xizmati ishga tushdi (PID', proc.pid + ')');
  return proc;
}

function seedvcRequest(req, timeoutMs = SEEDVC_TIMEOUT_MS, onProgress = null) {
  return new Promise((resolve, reject) => {
    let proc;
    try { proc = seedvcStart(); } catch (e) { reject(Object.assign(e, { code: 'seedvc' })); return; }
    const id = ++seedvcReqSeq;
    const timer = setTimeout(() => { seedvcWaiters.delete(id); reject(Object.assign(new Error('Seed-VC vaqt tugadi'), { code: 'seedvc' })); }, timeoutMs);
    timer.unref?.();
    seedvcWaiters.set(id, { resolve, reject, timer, onProgress });
    try {
      proc.stdin.write(JSON.stringify({ ...req, id }) + '\n');
    } catch (e) {
      clearTimeout(timer);
      seedvcWaiters.delete(id);
      reject(Object.assign(e, { code: 'seedvc' }));
    }
  });
}

function seedvcStop() {
  if (!seedvcProc) return;
  try { seedvcProc.stdin.write(JSON.stringify({ id: ++seedvcReqSeq, cmd: 'shutdown' }) + '\n'); } catch { /* muhim emas */ }
  try { seedvcProc.kill('SIGTERM'); } catch { /* muhim emas */ }
  seedvcProc = null;
}

// GitHub Actions ishchisi bot bilan shu HTTP yo'llar orqali gaplashadi (bir martalik token bilan):
//   POST /seedvc/job/input     — qo'shiq va ovoz namunasini oladi
//   POST /seedvc/job/progress  — jarayon foizini yuboradi
//   POST /seedvc/job/result    — tayyor MP3 larni qaytaradi
function seedvcGhReady() {
  return SEEDVC_GH_ENABLED && !!GH_DATA_TOKEN;
}

async function seedvcGhHandleHttp(req, res, p) {
  const jid = String(req.headers['x-seedvc-job'] || '');
  const tok = String(req.headers['x-seedvc-token'] || '');
  const job = seedvcGhJobs.get(jid);
  if (!job || !tok) return webJson(res, 404, { ok: false });
  const a = Buffer.from(tok);
  const b = Buffer.from(job.token);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return webJson(res, 403, { ok: false });
  if (Date.now() > job.expires) return webJson(res, 410, { ok: false });
  try {
    if (p === '/seedvc/job/input' && req.method === 'POST') {
      return webJson(res, 200, {
        ok: true,
        input: job.input.toString('base64'),
        target: job.target.toString('base64'),
        target_name: job.targetName,
      });
    }
    if (p === '/seedvc/job/progress' && req.method === 'POST') {
      const body = await webJsonBody(req, 10000);
      const pct = Math.max(0, Math.min(100, Math.floor(Number(body.progress) || 0)));
      if (pct >= job.progress) {
        job.progress = pct;
        if (body.stage) job.stage = String(body.stage).slice(0, 40);
      }
      if (job.status === 'dispatched') job.status = 'running';
      return webJson(res, 200, { ok: true });
    }
    if (p === '/seedvc/job/result' && req.method === 'POST') {
      const body = await webJsonBody(req, 80 * 1024 * 1024);
      if (body.error) {
        job.status = 'error';
        job.message = String(body.message || 'Seed-VC xato').slice(0, 300);
      } else {
        job.voiceBuf = body.voice ? Buffer.from(String(body.voice), 'base64') : null;
        job.mixBuf = body.mix ? Buffer.from(String(body.mix), 'base64') : null;
        if (!job.voiceBuf && !job.mixBuf) {
          job.status = 'error';
          job.message = "Natija bo'sh";
        } else {
          job.status = 'done';
        }
      }
      return webJson(res, 200, { ok: true });
    }
    return webJson(res, 404, { ok: false });
  } catch (e) {
    return webJson(res, 500, { ok: false, message: e.message });
  }
}

// Seed-VC ni GitHub Actions orqali ishga tushirib, natijani kutadi
async function convertCoverSeedVCRemote(inputBuf, sample, mix, prog) {
  const deadline = Date.now() + SEEDVC_TIMEOUT_MS;
  const id = randomBytes(10).toString('hex');
  const token = randomBytes(24).toString('hex');
  const targetName = path.basename(sample);
  const job = {
    token, status: 'dispatched', progress: 0, stage: 'queued',
    input: inputBuf, target: fs.readFileSync(sample), targetName, mix,
    voiceBuf: null, mixBuf: null, message: '', created: Date.now(),
    expires: Date.now() + Math.max(SEEDVC_TIMEOUT_MS, 60 * 60 * 1000),
  };
  seedvcGhJobs.set(id, job);
  try {
    const disp = await fetch(`https://api.github.com/repos/${SEEDVC_GH_REPO}/actions/workflows/${encodeURIComponent(SEEDVC_GH_WORKFLOW)}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GH_DATA_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'uz-voice-bot',
      },
      body: JSON.stringify({
        ref: 'main',
        inputs: {
          job_id: id, token, base_url: SEEDVC_PUBLIC_URL,
          mix: mix ? '1' : '0', steps: String(SEEDVC_STEPS),
        },
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!disp.ok) {
      throw Object.assign(new Error(`GitHub Actions xato (${disp.status})`), { code: 'seedvc', fatal: true });
    }
  } catch (e) {
    seedvcGhJobs.delete(id);
    if (e && e.fatal) throw e;
    throw Object.assign(new Error('GitHub Actions bilan aloqa yo\'q'), { code: 'seedvc' });
  }
  let lastPct = -1;
  try {
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      if (job.status === 'dispatched' || job.status === 'running') {
        if (job.progress !== lastPct) {
          lastPct = job.progress;
          prog(job.progress, job.stage);
        }
        // 20 daqiqa ichida ishchi javob bermasa — navbat yoki ishga tushmadi
        if (job.status === 'dispatched' && !job.progress && Date.now() - job.created > 20 * 60 * 1000) {
          throw Object.assign(new Error('Seed-VC ishga tushmadi (vaqt tugadi)'), { code: 'seedvc', fatal: true });
        }
        continue;
      }
      if (job.status === 'done') {
        if (!job.voiceBuf && !job.mixBuf) throw Object.assign(new Error('empty'), { code: 'vocal', fatal: true });
        return { voiceBuf: job.voiceBuf, mixBuf: job.mixBuf };
      }
      throw Object.assign(new Error(job.message || 'Seed-VC xato'), { code: 'seedvc', fatal: true });
    }
    throw Object.assign(new Error('Seed-VC vaqt tugadi'), { code: 'seedvc', fatal: true });
  } finally {
    seedvcGhJobs.delete(id);
  }
}

// Seed-VC orqali qo'shiqni cover qilish: foydalanuvchining saqlangan ovoz namunasi bilan
async function convertCoverSeedVC(inputBuf, uid, voice, choice, onProgress = null) {
  const sample = await voiceSampleGet(uid, voice);
  if (!sample) throw Object.assign(new Error('voice_sample_missing'), { code: 'nosample' });
  const mix = choice !== 1;
  const prog = (pct, stage) => {
    if (!onProgress) return;
    try { onProgress(0.05 + Math.min(1, Math.max(0, Number(pct) / 100)) * 0.82, SEEDVC_STAGE_TEXT[stage] || 'Ovoz almashtirilmoqda...'); } catch { /* muhim emas */ }
  };
  if (onProgress) { try { onProgress(0.04, 'Ovoz tayyorlanmoqda...'); } catch { /* muhim emas */ } }
  if (seedvcGhReady()) return await convertCoverSeedVCRemote(inputBuf, sample, mix, prog);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-'));
  try {
    const inFile = path.join(dir, 'qoshiq.mp3');
    fs.writeFileSync(inFile, inputBuf);
    const outBase = path.join(dir, 'natija');
    const res = await seedvcRequest({
      cmd: 'convert',
      input: inFile,
      target: sample,
      out_base: outBase,
      mix,
      vocal_only: false,
      steps: SEEDVC_STEPS,
    }, undefined, prog);
    const voiceBuf = fs.existsSync(res.voice) ? fs.readFileSync(res.voice) : null;
    const mixBuf = res.mix && fs.existsSync(res.mix) ? fs.readFileSync(res.mix) : null;
    if (!voiceBuf && !mixBuf) throw Object.assign(new Error('empty'), { code: 'vocal' });
    return { voiceBuf, mixBuf };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function coverConvert(uid, buf, voice, choice, onProgress = null) {
  const useSeed = (SEEDVC_ENABLED || seedvcGhReady()) && voice && voice.sample;
  if (useSeed) {
    try {
      return await convertCoverSeedVC(buf, uid, voice, choice, onProgress);
    } catch (e) {
      // Namuna topilmadi yoki Seed-VC ishlamadi: eski ElevenLabs mavjud bo'lsa, o'shanga o'tamiz
      console.error('Seed-VC cover xato:', e.message);
      if (e.code === 'seedvc' && !/tugadi/i.test(e.message)) seedvcStop();
      if (e.code === 'nosample') {
        if (!ELEVEN_KEY) throw e;
      } else if (!ELEVEN_KEY) {
        throw Object.assign(e, { code: e.code || 'seedvc' });
      }
    }
  }
  if (!ELEVEN_KEY) throw Object.assign(new Error('eleven_missing'), { code: 'nosample' });
  return await convertCoverFull(buf, voice.id, choice !== 1, onProgress);
}

// ---------- O'zbekcha TTS: Chatterbox modeli GitHub Actions pool orqali ----------
// Render 512 MB da model sig'magani uchun sintez GitHub Actions runnerida bajariladi.
// Yoqish: UZTTS_ENABLE=1 muhit o'zgaruvchisi.
const UZTTS_ENABLED = /^(1|true|yes)$/i.test(process.env.UZTTS_ENABLE || '');
const UZTTS_GH_WORKFLOW = process.env.UZTTS_GH_WORKFLOW || 'uztts.yml';
const UZTTS_JOB_TIMEOUT_MS = Math.max(60000, Number(process.env.UZTTS_TIMEOUT_SEC) || 900) * 1000;
const UZTTS_POOL_FRESH_MS = 8000;
const UZTTS_POOL_KEY = randomBytes(18).toString('hex');
const uzTtsJobs = new Map(); // jobId -> { id, text, refBuf, refName, status, progress, ... }
const uzTtsQueue = []; // kutayotgan ish id lari
let uzTtsPoolSeen = 0;
let uzTtsPoolDispatchAt = 0;

function uzTtsReady() {
  return UZTTS_ENABLED;
}

async function uzTtsDispatchPool() {
  if (!GH_DATA_TOKEN) throw new Error('GH_DATA_TOKEN yo\'q');
  const res = await fetch(`https://api.github.com/repos/${SEEDVC_GH_REPO}/actions/workflows/${UZTTS_GH_WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GH_DATA_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'uz-voice-bot',
    },
    body: JSON.stringify({ ref: 'main', inputs: { mode: 'pool', base_url: SEEDVC_PUBLIC_URL, pool_key: UZTTS_POOL_KEY } }),
  });
  if (!res.ok && res.status !== 204) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Actions ${res.status}: ${txt.slice(0, 120)}`);
  }
}

async function uzTtsEnsurePool() {
  if (uzTtsPoolSeen > Date.now() - UZTTS_POOL_FRESH_MS) return;
  if (Date.now() - uzTtsPoolDispatchAt < 30000) return;
  uzTtsPoolDispatchAt = Date.now();
  try {
    await uzTtsDispatchPool();
    console.log('TTS pool ishga tushirildi');
  } catch (e) {
    console.error('TTS pool dispatch xato:', e.message);
  }
}

function uzTtsRunJob({ text, refBuf, refName, onProgress }) {
  return new Promise((resolve, reject) => {
    const id = randomBytes(10).toString('hex');
    const job = { id, text, refBuf, refName: refName || 'ref.ogg', status: 'queued', progress: 0, created: Date.now(), onProgress: onProgress || null, resolve, reject };
    job.timer = setTimeout(() => {
      if (job.status === 'queued' || job.status === 'processing') {
        uzTtsJobs.delete(id);
        const i = uzTtsQueue.indexOf(id);
        if (i >= 0) uzTtsQueue.splice(i, 1);
        reject(Object.assign(new Error('TTS vaqt tugadi'), { code: 'tts_timeout' }));
      }
    }, UZTTS_JOB_TIMEOUT_MS);
    uzTtsJobs.set(id, job);
    uzTtsQueue.push(id);
    uzTtsEnsurePool();
  });
}

async function uzTtsPoolHandleHttp(req, res, p) {
  const key = String(req.headers['x-uztts-key'] || '');
  if (!UZTTS_ENABLED) { webJson(res, 404, { ok: false, error: 'off' }); return; }
  if (!key || key !== UZTTS_POOL_KEY) { webJson(res, 403, { ok: false, error: 'key' }); return; }
  if (p === '/uztts/pool/poll' && req.method === 'POST') {
    uzTtsPoolSeen = Date.now();
    await webJsonBody(req, 1024).catch(() => null);
    while (uzTtsQueue.length) {
      const id = uzTtsQueue.shift();
      const job = uzTtsJobs.get(id);
      if (!job || job.status !== 'queued') continue;
      job.status = 'processing';
      return webJson(res, 200, {
        ok: true,
        job: { id: job.id, text: job.text, ref: job.refBuf.toString('base64'), refName: job.refName },
      });
    }
    return webJson(res, 200, { ok: true, job: null });
  }
  if (p === '/uztts/pool/progress' && req.method === 'POST') {
    const body = await webJsonBody(req, 4096).catch(() => ({}));
    const job = uzTtsJobs.get(String(body.id || ''));
    if (job && Number.isFinite(Number(body.pct))) {
      job.progress = Math.max(job.progress, Math.min(0.66, (Number(body.pct) / 100) * 0.66));
      if (job.onProgress) { try { job.onProgress(job.progress); } catch { /* muhim emas */ } }
    }
    return webJson(res, 200, { ok: true });
  }
  if (p === '/uztts/pool/result' && req.method === 'POST') {
    const body = await webJsonBody(req, 40 * 1024 * 1024).catch(() => null);
    if (!body) return webJson(res, 400, { ok: false, error: 'bad' });
    const job = uzTtsJobs.get(String(body.id || ''));
    if (!job) return webJson(res, 200, { ok: true, stale: true });
    uzTtsJobs.delete(job.id);
    clearTimeout(job.timer);
    if (body.ok && body.wav) {
      if (job.onProgress) { try { job.onProgress(0.68); } catch { /* muhim emas */ } }
      job.resolve(Buffer.from(String(body.wav), 'base64'));
    } else {
      job.reject(Object.assign(new Error(String(body.error || 'tts xato').slice(0, 200)), { code: 'tts' }));
    }
    return webJson(res, 200, { ok: true });
  }
  if (p === '/uztts/pool/bye' && req.method === 'POST') {
    uzTtsPoolSeen = 0;
    return webJson(res, 200, { ok: true });
  }
  webJson(res, 404, { ok: false, error: 'not_found' });
}

function uzTtsBuiltinRef(gender) {
  const f = gender === 'female' ? 'female_ref.wav' : 'male_ref.wav';
  return { buf: fs.readFileSync(path.join(__dirname, 'assets', 'uztts', f)), name: f };
}

// Qaysi ovoz bilan o'qiladi: tanlangan klon, buyurtma ovoz yoki jins bo'yicha tayyor namuna
async function uzTtsVoiceRef(uid, voiceOverride) {
  const sampleOf = async (v) => {
    if (!v) return null;
    const p = await voiceSampleGet(uid, v).catch(() => null);
    if (!p) return null;
    return { buf: fs.readFileSync(p), name: /\.wav$/i.test(p) ? 'namuna.wav' : 'namuna.ogg' };
  };
  const genderRef = (g) => uzTtsBuiltinRef(g === 'female' ? 'female' : 'male');
  if (voiceOverride) {
    const g = GENDERS.find((x) => x.voiceId === voiceOverride || x.id === voiceOverride);
    if (g) return genderRef(g.id);
    const v = uid ? userVoices(uid).find((x) => x.id === voiceOverride) : null;
    const ref = await sampleOf(v);
    if (ref) return ref;
    return genderRef(uid ? getSettings(uid).gender : 'male');
  }
  const clone = uid ? selectedClone(uid) : null;
  if (clone && !clone.builtin) {
    const ref = await sampleOf(clone);
    if (ref) return ref;
    return genderRef(getSettings(uid).gender);
  }
  if (clone && clone.builtin) return genderRef(clone.gender);
  return genderRef(uid ? getSettings(uid).gender : 'male');
}

// WAV (24 kHz, mono) -> Telegram voice uchun OGG/Opus
async function uzTtsWavToOgg(wavBuf, speed = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uztts-'));
  try {
    const src = path.join(dir, 'in.wav');
    const dst = path.join(dir, 'ovoz.ogg');
    fs.writeFileSync(src, wavBuf);
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', src];
    if (Math.abs(speed - 1) > 0.01) args.push('-af', `atempo=${speed.toFixed(2)}`);
    args.push('-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '64k', '-vbr', 'on', '-application', 'voip', dst);
    await ffRun(args, 120000);
    return fs.readFileSync(dst);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Hisob raqami va pul tushirish
const BTN_DEPOSIT = '💰 Pul tushirish';
const DEPOSIT_AMOUNTS = [5000, 10000, 15000, 20000];
const accountNos = new Map(); // chatId -> hisob raqami
const accountDeposits = []; // { t, uid, account, amount, status, method, by, wd }
const accountTransfers = []; // { t, uid, amount, wd }
const depositPick = new Map(); // chatId -> { amount, t }
const accountWithdrawals = []; // { t, uid, amount, by, refT }
const accountBlocked = new Set(); // vaqtincha bloklangan hisob raqami egalari
const accAdminTarget = new Map(); // admin chatId -> hisob egasi uid
const BTN_ACC_TOOL = '🔎 Hisob raqam orqali';

const CHECK = '✅ ';

// Har bir natija ostidagi bot havolasi
const PROMO_BOT = '@universal_rebot';
const PROMO_URL = 'https://t.me/universal_rebot';

function escHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function promoText(kind) {
  return `Ushbu ${kind} <a href="${PROMO_URL}">${PROMO_BOT}</a> boti orqali yuklandi`;
}

function withPromo(caption, kind) {
  const footer = promoText(kind);
  const base = String(caption || '').trim().slice(0, Math.max(0, 1000 - footer.length - 2));
  return base ? base + '\n\n' + footer : footer;
}

const SPEEDS = [
  { id: 'slow', label: '🐢 Sekin', speed: 0.85 },
  { id: 'normal', label: '▶️ Odatiy', speed: 1.0 },
  { id: 'fast', label: '⚡ Tez', speed: 1.15 },
];

const GENDERS = [
  { id: 'male', label: '👦 O\'g\'il bola', voiceId: 'JBFqnCBsd6RMkjVDRZzb' },
  { id: 'female', label: '👧 Qiz bola', voiceId: 'EXAVITQu4vr4xnSDxMaL' },
];

// «Mening ovozlarim» dagi tayyor bot ovozlari
function builtinVoiceLabel(g) {
  return g.id === 'male' ? "👦 Bot o'g'il bola" : '👧 Bot qiz bola';
}

// Har bir harakter uchun tabiiy ovoz yo'nalishi (Eleven v4 audio teglari),
// chuqur nafas belgisi va ovoz sozlamalari
const CHARACTERS = [
  {
    id: 'normal',
    label: 'Odatiy',
    tag: '',
    direction: '[calm, friendly, natural conversational voice, native Uzbek speaker]',
    breath: '[inhales deeply]',
    stability: 0.5,
    similarity: 0.8,
    pace: { slow: '[speaking slowly, calm measured pace]', fast: '[speaking a bit faster, brisk natural pace]' },
  },
  {
    id: 'soft',
    label: 'Yumshoq',
    tag: '[soft voice]',
    direction: '[soft, gentle, soothing voice, calm and tender]',
    breath: '[inhales softly]',
    stability: 0.45,
    similarity: 0.8,
    pace: { slow: '[speaking slowly, soft relaxed pace]', fast: '[speaking a bit faster, light and soft]' },
  },
  {
    id: 'kind',
    label: 'Judayam mehribon',
    tag: '[warm, loving voice]',
    direction: '[warm, loving, caring voice, smiling gently]',
    breath: '[inhales deeply]',
    stability: 0.4,
    similarity: 0.8,
    pace: { slow: '[speaking slowly, warm soothing pace]', fast: '[speaking a bit faster, warm cheerful pace]' },
  },
  {
    id: 'happy',
    label: 'Xursand',
    tag: '[happy]',
    direction: '[cheerful, happy, smiling voice, upbeat and lively]',
    breath: '[inhales deeply]',
    stability: 0.35,
    similarity: 0.8,
    pace: { slow: '[speaking slowly, cheerful relaxed pace]', fast: '[speaking faster, excited lively pace]' },
  },
  {
    id: 'sad',
    label: "Hafa bo'lgan",
    tag: '[sad]',
    direction: '[sad, melancholic, quiet voice, heavy and slow]',
    breath: '[sighs]',
    stability: 0.4,
    similarity: 0.8,
    pace: { slow: '[speaking very slowly, sad heavy pace]', fast: '[speaking slowly, sad quiet pace]' },
  },
  {
    id: 'angry',
    label: 'Jahli chiqqan',
    tag: '[angry]',
    direction: '[angry, firm, irritated voice, stern and tense]',
    breath: '[exhales sharply]',
    stability: 0.35,
    similarity: 0.8,
    pace: { slow: '[speaking slowly, stern tense pace]', fast: '[speaking faster, angry sharp pace]' },
  },
];

const DEFAULTS = { speed: 'normal', gender: 'female', character: 'normal' };

// Eski sozlamalardagi "voice"/"format" ni qayta "gender" ga o'giradi
function normalizeSettings(s) {
  const out = { ...DEFAULTS, ...(s || {}) };
  const hasGender = !!(s && GENDERS.some((g) => g.id === s.gender));
  if (!hasGender) {
    const v = s && s.voice;
    out.gender = (v === 'jasur' || v === 'sardor' || v === 'boboy' || v === 'monster') ? 'male' : 'female';
  }
  if (!SPEEDS.some((x) => x.id === out.speed)) out.speed = DEFAULTS.speed;
  if (!CHARACTERS.some((c) => c.id === out.character)) out.character = DEFAULTS.character;
  delete out.voice;
  delete out.format;
  return out;
}

// ---------- Klaviaturalar ----------
function kb(rows) {
  return { reply_markup: { keyboard: rows, resize_keyboard: true } };
}

function mainKeyboardFor(chatId) {
  const rows = [
    [{ text: BTN_TTS }, { text: BTN_PDF }],
    [{ text: BTN_COVER }, { text: BTN_SETTINGS }],
    [{ text: BTN_FEEDBACK }, { text: BTN_SHARE }],
    isAdmin(chatId) ? [{ text: BTN_ACCOUNT }, { text: BTN_ADMIN }] : [{ text: BTN_ACCOUNT }],
  ];
  return kb(rows);
}

function mark(label, selected) {
  return (selected ? CHECK : '') + label;
}

function optionsKeyboard(options, selectedId) {
  const rows = options.map((o) => [{ text: mark(o.label, o.id === selectedId) }]);
  rows.push([{ text: BTN_BACK }]);
  return kb(rows);
}

function stripCheck(text) {
  return text.startsWith(CHECK) ? text.slice(CHECK.length) : text;
}

// ---------- Holat ----------
// chatId -> 'main' | 'tts' | 'menu' | 'speed' | 'gender' | 'character'
const mode = new Map();
// TTS rejimi faqat tugma bosilgandan keyin 10 daqiqa ichida amal qiladi
// chatId -> bosilgan vaqt (ms)
const ttsAt = new Map();
const TTS_WINDOW_MS = 10 * 60 * 1000;
// chatId -> { speed, gender, character }
const settings = new Map();
// Klonlangan ovozlar: chatId -> [{ id: ElevenLabs voice_id, name, t }]
const clonedVoices = new Map();
// Tanlangan klon ovoz: chatId -> voice_id
const cloneSel = new Map();
// Nom berilishi kutilayotgan klon: chatId -> { voiceId, t }
const pendingClone = new Map();
const CLONE_MAX = 3;

// Sotib olingan qo'shimcha belgilar: chatId -> qolgan belgi
const ttsExtraChars = new Map();
// Limit sotib olish so'rovlari: { t, uid, chars, price, status: 'pending'|'approved'|'rejected' }
const ttsPurchases = [];

// Rasmdan PDF ga: chatId -> { images: [{ fileId, kind }], createdAt }
const pdfSessions = new Map();

try {
  if (fs.existsSync('settings.json')) {
    const data = JSON.parse(fs.readFileSync('settings.json', 'utf8'));
    for (const [k, v] of Object.entries(data)) settings.set(Number(k), normalizeSettings(v));
  }
} catch (e) {
  console.error('settings.json o\'qilmadi:', e.message);
}

function saveSettings() {
  fs.writeFileSync('settings.json', JSON.stringify(Object.fromEntries(settings), null, 2));
}

function getSettings(chatId) {
  if (!settings.has(chatId)) settings.set(chatId, { ...DEFAULTS });
  const s = settings.get(chatId);
  if (!GENDERS.some((g) => g.id === s.gender) || s.voice !== undefined || s.format !== undefined) {
    settings.set(chatId, normalizeSettings(s));
  }
  return settings.get(chatId);
}

// ---------- Matnni tozalash ----------
const IPA_FIXES = [
  ['matnni', '/ˈmɑtni/'],
  ['matnning', '/ˈmɑtnɪŋ/'],
  ['matni', '/ˈmɑtni/'],
  ['matn', '/ˈmɑtn/'],
];

const UZ_IPA_MAP = {
  a: 'ɑ', b: 'b', d: 'd', e: 'e', f: 'f', g: 'ɡ', h: 'h', i: 'i',
  j: 'dʒ', k: 'k', l: 'l', m: 'm', n: 'n', o: 'o', p: 'p', q: 'q',
  r: 'r', s: 's', t: 't', u: 'u', v: 'v', x: 'χ', y: 'j', z: 'z',
  'ʃ': 'ʃ', 'ʧ': 'ʧ', 'ŋ': 'ŋ', 'ʁ': 'ʁ',
};

// O'zbekcha so'zni IPA ga o'giradi. Oxiri "i" bilan tugagan ko'p bo'g'inli
// so'zlarda urg'uni birinchi bo'g'inga qo'yadi (i haddan tashqari cho'zilmasin).
function uzWordToIpa(word) {
  const lower = word.toLowerCase().replace(/[ʻ‘’`´']/g, "'");
  const vowelCount = (lower.match(/[aeiou]/g) || []).length;
  const endsWithI = lower.endsWith('i') && !lower.endsWith('iy');

  let s = lower
    .replace(/o'/g, 'o')
    .replace(/g'/g, 'ʁ')
    .replace(/sh/g, 'ʃ')
    .replace(/ch/g, 'ʧ')
    .replace(/ng/g, 'ŋ');

  let ipa = '';
  for (const ch of s) ipa += UZ_IPA_MAP[ch] ?? ch;

  if (endsWithI && vowelCount >= 2) {
    ipa = 'ˈ' + ipa;
  }
  return `/${ipa}/`;
}

// Faqat aniq noto'g'ri o'qiladigan so'zlarni IPA bilan tuzatamiz.
// Boshqa so'zlarga urg'u qo'shmaymiz: model o'zbek tilini o'zi tabiiy o'qiydi.
function applyPronunciationFixes(text) {
  if (MODEL_ID !== 'eleven_v4' && MODEL_ID !== 'eleven_v4_turbo') return text;
  let out = text;
  for (const [word, ipa] of IPA_FIXES) {
    const re = new RegExp(`(?<![\\p{L}])${word}(?![\\p{L}])`, 'giu');
    out = out.replace(re, ipa);
  }
  return out;
}

// ---------- TTS ----------
async function azureTTS(text) {
  const safe = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const ssml =
    `<speak version='1.0' xml:lang='uz-UZ'>` +
    `<voice name='${AZURE_VOICE}'>${safe}</voice></speak>`;
  const res = await fetch(
    `https://${AZURE_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`,
    {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': AZURE_KEY,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'ogg-48khz-16bit-mono-opus',
      },
      body: ssml,
    }
  );
  if (!res.ok) {
    const err = await res.text().catch(() => '');
    throw new Error(`Azure TTS ${res.status}: ${err.slice(0, 200)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

// Gaplar orasiga chuqur nafas olish/olish belgisini mos joylarga qo'yadi
function addBreaths(text, breath) {
  const raw = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
  if (!raw) return raw;
  const found = raw.match(/[^.!?…]+[.!?…]+["»”']*|[^.!?…]+$/g) || [];
  const sentences = found.map((s) => s.trim()).filter(Boolean);
  if (!sentences.length) return raw;
  const last = sentences[sentences.length - 1];
  if (!/[.!?…]["»”']*$/.test(last)) sentences[sentences.length - 1] = last + '.';
  const totalLen = sentences.join(' ').length;
  if (sentences.length >= 2 && totalLen >= 50) {
    sentences[0] = sentences[0] + ' ' + breath;
  }
  if (sentences.length >= 4 && totalLen >= 220) {
    sentences[sentences.length - 1] = breath + ' ' + sentences[sentences.length - 1];
  }
  // Bitta uzun gap bo'lsa, birinchi verguldan keyin nafas olamiz
  if (sentences.length === 1 && totalLen >= 120) {
    const i = sentences[0].search(/[,:;]\s/);
    if (i > 25) {
      sentences[0] = sentences[0].slice(0, i + 1) + ' ' + breath + ' ' + sentences[0].slice(i + 1).trim();
    }
  }
  return sentences.join(' ');
}

// ---------- Ovoz kalitlari ----------
// Matn ichiga /kalit yozilsa, u shu joyda audio tegga o'giriladi.
// Kalitlar foydalanuvchiga bot ichida ko'rsatilmaydi, faqat ishlaydi.
const TTS_TAGS = {
  'kulgu': '[laughs]',
  'qattiq_kulgu': '[laughs loudly]',
  'hehe': '[chuckles]',
  'tabassum': '[smiling]',
  'yiglash': '[crying]',
  "yig'i": '[sobbing]',
  'xafa': '[sadly]',
  'jahl': '[angry]',
  'bahs': '[arguing]',
  'hayrat': '[surprised]',
  'qichqiriq': '[screams]',
  'xursand': '[cheerfully]',
  'afsus': '[regretful]',
  'past_ovoz': '[quietly]',
  'baland_ovoz': '[loudly]',
  'shivirlash': '[whispers]',
  'baqirish': '[shouts]',
  'jiddiy': '[serious]',
  'quvnoq': '[playful]',
  "qo'rqinchli": '[scared]',
  'romantik': '[romantic]',
  'xotirjam': '[calm]',
  'tez': '[speaking fast]',
  'sekin': '[speaking slowly]',
  'nafas_olish': '[inhales deeply]',
  "yo'tal": '[coughs]',
  'aksirish': '[sneezes]',
  'uf_tortish': '[sighs]',
  "xo'rsinish": '[snoring]',
  'hayratlanish': '[amazed]',
  'kulib_gapirish': '[laughing while speaking]',
  "yig'lab_gapirish": '[crying while speaking]',
  'sevgi': '[lovingly]',
  "sog'inch": '[longing]',
  'hasrat': '[yearning]',
  'mehr': '[affectionately]',
  "qo'rquv": '[fearful]',
  'ishonch': '[confidently]',
  'kinoya': '[sarcastic]',
  'hazil': '[joking]',
  'sirli': '[mysteriously]',
};
const TTS_TAG_KEYS = Object.keys(TTS_TAGS).sort((a, b) => b.length - a.length);
const TTS_TAG_RE = new RegExp(
  `/(?:${TTS_TAG_KEYS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}_'])`,
  'giu'
);

function normalizeApostrophes(text) {
  return String(text || '').replace(/[\u02BB\u02BC\u2018\u2019`\u00B4]/g, "'");
}

// Matndagi /kalit larni audio tegga o'giradi
function replaceTtsKeys(text) {
  const s = normalizeApostrophes(text);
  return s.replace(TTS_TAG_RE, (m) => TTS_TAGS[m.slice(1).toLowerCase()] || ' ');
}

// Xabar boshida tanilgan /kalit bormi?
function isTtsKeyMessage(text) {
  const m = normalizeApostrophes(text).match(/^\/([^\s]+)(?:\s|$)/);
  return !!m && Object.prototype.hasOwnProperty.call(TTS_TAGS, m[1].toLowerCase());
}

// Har bir harakterga mos tabiiy matn tuzamiz: yo'nalish tegi + nafas
function buildSpokenText(text, charOpt, speedOpt) {
  let t = applyPronunciationFixes(replaceTtsKeys(text));
  t = addBreaths(t, charOpt.breath || '[inhales deeply]');
  const head = [charOpt.direction];
  if (speedOpt && speedOpt.id !== 'normal' && charOpt.pace && charOpt.pace[speedOpt.id]) {
    head.push(charOpt.pace[speedOpt.id]);
  }
  return head.filter(Boolean).join(' ') + ' ' + t;
}

async function elevenTTS(text, userSettings, chatId, voiceOverride) {
  const gender = GENDERS.find((g) => g.id === userSettings.gender) || GENDERS[1];
  const speedOpt = SPEEDS.find((s) => s.id === userSettings.speed) || SPEEDS[1];
  const charOpt = CHARACTERS.find((c) => c.id === userSettings.character) || CHARACTERS[0];
  const clone = chatId ? selectedClone(chatId) : null;
  const voiceId = voiceOverride || (clone ? clone.id : (gender.voiceId || VOICE_ID));
  const isV4 = MODEL_ID === 'eleven_v4' || MODEL_ID === 'eleven_v4_turbo';
  // v4 da tezlik va uslub regulyatorlari yo'q: tezlikni audio teg orqali beramiz
  const spokenText = isV4
    ? buildSpokenText(text, charOpt, speedOpt)
    : (charOpt.tag ? charOpt.tag + ' ' : '') + replaceTtsKeys(text);

  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=opus_48000_128`;
  const headers = {
    'xi-api-key': ELEVEN_KEY,
    'Content-Type': 'application/json',
    Accept: 'audio/ogg',
  };

  console.log('TTS:', voiceId, MODEL_ID, clone ? (clone.builtin ? clone.gender : 'klon') : gender.id, charOpt.id, speedOpt.id, 'belgi:', spokenText.length);

  const payload = { text: spokenText, model_id: MODEL_ID };
  payload.voice_settings = isV4
    ? { stability: charOpt.stability, similarity_boost: charOpt.similarity }
    : { speed: speedOpt.speed, stability: charOpt.stability, similarity_boost: charOpt.similarity, style: 0.35 };
  if (LANGUAGE_CODE) payload.language_code = LANGUAGE_CODE;

  // Model qabul qilmagan maydonni olib tashlab, qayta urinamiz
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const err = await res.text().catch(() => '');
    let dropped = false;
    const vs = payload.voice_settings;
    if (res.status === 400) {
      if (payload.language_code && /language_code/i.test(err)) { delete payload.language_code; dropped = true; }
      if (vs && 'speed' in vs && /speed/i.test(err)) { delete vs.speed; dropped = true; }
      if (vs && 'stability' in vs && /stability/i.test(err)) { delete vs.stability; dropped = true; }
      if (vs && 'similarity_boost' in vs && /similarity/i.test(err)) { delete vs.similarity_boost; dropped = true; }
      if (vs && 'style' in vs && /style/i.test(err)) { delete vs.style; dropped = true; }
      if (!dropped && vs && Object.keys(vs).length) { delete payload.voice_settings; dropped = true; }
    }
    if (!dropped) throw new Error(`ElevenLabs ${res.status}: ${err.slice(0, 200)}`);
  }
  throw new Error('ElevenLabs: so\'rov qabul qilinmadi');
}

async function textToSpeech(text, chatId, voiceOverride, settingsOverride, onProgress = null) {
  if (!uzTtsReady()) throw Object.assign(new Error('TTS tizimi o\'chirilgan'), { code: 'tts_off' });
  const baseSettings = chatId ? getSettings(chatId) : normalizeSettings({});
  const userSettings = { ...baseSettings, ...(settingsOverride || {}) };
  const speedOpt = SPEEDS.find((s) => s.id === userSettings.speed) || SPEEDS[1];
  const spoken = replaceTtsKeys(text);
  if (!String(spoken || '').replace(/\[[^\]]*\]/g, ' ').trim()) throw Object.assign(new Error('empty'), { code: 'empty' });
  const ref = await uzTtsVoiceRef(chatId, voiceOverride);
  if (onProgress) { try { onProgress(0.02); } catch { /* muhim emas */ } }
  await uzTtsEnsurePool();
  const wav = await uzTtsRunJob({ text: spoken, refBuf: ref.buf, refName: ref.name, onProgress });
  if (onProgress) { try { onProgress(0.72); } catch { /* muhim emas */ } }
  return await uzTtsWavToOgg(wav, speedOpt.speed);
}

// ---------- Ovoz klonlash (ElevenLabs Instant Voice Cloning) ----------
const CLONE_SAMPLE_TEXT =
  "Assalomu alaykum. Bu mening ovozim. Bugun havo juda yaxshi, kayfiyatim a'lo. " +
  "Men bu matnni bot orqali ovozimni klonlash uchun o'qiyapman. O'zbek tili juda boy va go'zal til. " +
  'Kundalik hayotda ko\'p gaplashaman, do\'stlarim bilan suhbatlashaman va kitob o\'qiyman. ' +
  "Rahmat, e'tiboringiz uchun.";

function userVoices(chatId) {
  return clonedVoices.get(chatId) || [];
}

function selectedClone(chatId) {
  const id = cloneSel.get(chatId);
  if (!id) return null;
  const g = GENDERS.find((x) => x.id === id);
  if (g) return { id: g.voiceId, name: builtinVoiceLabel(g), builtin: true, gender: g.id };
  return userVoices(chatId).find((v) => v.id === id) || null;
}

function cleanVoiceName(raw) {
  return String(raw || '')
    .replace(/[\r\n\t]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/^\s*🗑\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 30)
    .trim();
}

async function elevenAddVoice(buf, mime, name) {
  if (!ELEVEN_KEY) throw new Error('ELEVENLABS_API_KEY yo\'q');
  const fd = new FormData();
  fd.append('name', name);
  fd.append('files', new Blob([buf], { type: mime || 'audio/ogg' }), 'sample.ogg');
  const res = await fetch('https://api.elevenlabs.io/v1/voices/add', {
    method: 'POST',
    headers: { 'xi-api-key': ELEVEN_KEY },
    body: fd,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    const e = new Error(txt.slice(0, 300));
    e.status = res.status;
    throw e;
  }
  const j = await res.json();
  if (!j || !j.voice_id) throw new Error('voice_id qaytmadi');
  return j.voice_id;
}

async function elevenDeleteVoice(voiceId) {
  if (!ELEVEN_KEY || !voiceId) return;
  try {
    await fetch(`https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voiceId)}`, {
      method: 'DELETE',
      headers: { 'xi-api-key': ELEVEN_KEY },
    });
  } catch { /* muhim emas */ }
}

function cloneErrorText(e) {
  const s = String((e && e.message) || '');
  const st = e && e.status;
  if (st === 401 || st === 403 || /permission|unauthorized/i.test(s)) {
    return "Ovoz klonlash ruxsati yo'q. ElevenLabs API kalitida ovoz yozish ruxsati bo'lsin.";
  }
  if (/voice_limit|limit reached|maximum.*voices|too many voices/i.test(s)) {
    return "Ovoz joylari tugagan. Keyinroq qayta urinib ko'ring.";
  }
  if (st === 402 || /subscription|plan|upgrade|payment|quota|credits/i.test(s)) {
    return "ElevenLabs tarifida ovoz klonlash yo'q. Starter tarif kerak.";
  }
  return "Ovozni klonlab bo'lmadi. Qayta urinib ko'ring.";
}

function clonePreviewKeyboard() {
  return kb([[{ text: BTN_MY_VOICES }], [{ text: BTN_BACK }]]);
}

function cloneNameKeyboard() {
  return kb([[{ text: BTN_PDF_CANCEL }]]);
}

function voicesKeyboard(chatId) {
  const list = userVoices(chatId);
  const sel = cloneSel.get(chatId) || getSettings(chatId).gender;
  const rows = GENDERS.map((g) => [{ text: mark(builtinVoiceLabel(g), sel === g.id) }]);
  for (const v of list) rows.push([{ text: mark(v.name, v.id === sel) }, { text: `🗑 ${v.name}` }]);
  rows.push([{ text: BTN_MY_VOICE }]);
  rows.push([{ text: BTN_BACK }]);
  return kb(rows);
}

async function startCloneFlow(chatId) {
  if (!uzTtsReady()) {
    mode.set(chatId, 'main');
    await bot.sendMessage(chatId, 'Ovoz klonlash hozircha mavjud emas.', mainKeyboardFor(chatId));
    return;
  }
  if (userVoices(chatId).length >= CLONE_MAX) {
    mode.set(chatId, 'main');
    await bot.sendMessage(
      chatId,
      `Sizda ${CLONE_MAX} ta ovoz bor. Yangi ovoz qo'shish uchun «${BTN_SETTINGS}» → «${BTN_MY_VOICES}» bo'limidan keraksizini o'chiring.`,
      mainKeyboardFor(chatId)
    );
    return;
  }
  const old = pendingClone.get(chatId);
  if (old) {
    pendingClone.delete(chatId);
    if (old.sample) {
      voiceSampleDeleteLocal(old.sample);
      voiceSampleDeleteCloud(old.sample).catch(() => {});
    }
  }
  mode.set(chatId, 'clone_sample');
  ttsAt.delete(chatId);
  await bot.sendMessage(
    chatId,
    `🎙 Ovozingizni klonlash uchun quyidagi matnni ovozli xabar qilib yuboring.\n\n` +
      `«${CLONE_SAMPLE_TEXT}»\n\n` +
      `Shartlar:\n` +
      `• 20 soniyadan 2 daqiqagacha gapiring\n` +
      `• Tinch va shovqinsiz joyda o'qing\n` +
      `• Mikrofon tugmasini bosib yozib, yuboring\n\n` +
      `Faqat o'z ovozingizni yuboring.`,
    clonePreviewKeyboard()
  );
}

async function showVoicesMenu(chatId) {
  mode.set(chatId, 'clone_select');
  ttsAt.delete(chatId);
  await bot.sendMessage(
    chatId,
    `🗣 Mening ovozlarim\n\nMatnni qaysi ovozda o'qishni tanlang:\n` +
      `👦 Bot o'g'il bola va 👧 Bot qiz bola — tayyor ovozlar.\n` +
      `Pastda sizning klonlangan ovozlaringiz turadi.\n\n` +
      `Yangi ovoz qo'shish uchun «${BTN_MY_VOICE}» tugmasini bosing. O'chirish uchun 🗑 tugmasini bosing.`,
    voicesKeyboard(chatId)
  );
}

async function handleCloneMedia(msg, chatId) {
  const curMode = mode.get(chatId) || 'main';
  if (curMode !== 'clone_sample' && curMode !== 'clone_upload') return false;
  if (curMode === 'clone_upload') {
    await bot.sendMessage(chatId, '⏳ Ovozingiz klonlanmoqda. Biroz kuting.');
    return true;
  }
  const a = msg.voice || msg.audio;
  if (!a) {
    await bot.sendMessage(chatId, 'Ovozli xabar yuboring (mikrofon tugmasi orqali).', clonePreviewKeyboard());
    return true;
  }
  const dur = Number(a.duration) || 0;
  if (dur && dur < 15) {
    await bot.sendMessage(chatId, 'Ovozli xabar juda qisqa. Kamida 20 soniya gapiring.', clonePreviewKeyboard());
    return true;
  }
  if (dur > 150) {
    await bot.sendMessage(chatId, 'Ovozli xabar juda uzun. 2 daqiqagacha yuboring.', clonePreviewKeyboard());
    return true;
  }
  if (a.file_size && a.file_size > 15 * 1024 * 1024) {
    await bot.sendMessage(chatId, 'Ovozli xabar hajmi juda katta. Qisqaroq yuboring.', clonePreviewKeyboard());
    return true;
  }
  mode.set(chatId, 'clone_upload');
  const wait = await bot.sendMessage(chatId, '⏳ Ovozingiz klonlanmoqda...').catch(() => null);
  try {
    const buf = await downloadTelegramFile(bot, a.file_id);
    // Ovoz klonlash endi mahalliy: namuna saqlanadi, TTS shu namunadan ovozni tiklaydi
    const voiceId = `uz${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
    // Asl ovoz namunasini saqlaymiz: TTS va Seed-VC cover shu namunadan foydalanadi
    let sampleRel = null;
    try {
      sampleRel = voiceSampleRel(chatId, voiceId);
      if (sampleRel) {
        voiceSampleSaveLocal(sampleRel, buf);
        voiceSampleSaveCloud(sampleRel, buf);
      }
    } catch (e) {
      console.error('Ovoz namunasi xato:', e.message);
    }
    pendingClone.set(chatId, { voiceId, t: Date.now(), sample: sampleRel });
    mode.set(chatId, 'clone_name');
    if (wait) await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
    await bot.sendMessage(
      chatId,
      '✅ Ovoz tayyor.\n\nEndi ovozga nom bering (masalan: «Ali ovozi») va yozib yuboring:',
      cloneNameKeyboard()
    );
  } catch (e) {
    console.error('Ovoz klonlash xato:', e.message);
    mode.set(chatId, 'main');
    if (wait) {
      await bot
        .editMessageText(`❌ ${cloneErrorText(e)}`, { chat_id: chatId, message_id: wait.message_id })
        .catch(() => {});
    }
    await bot.sendMessage(chatId, 'Bosh menyu. Tugmalardan birini tanlang:', mainKeyboardFor(chatId)).catch(() => {});
  }
  return true;
}

// ---------- Ovoz almashtirish (qo'shiqni cover qilish) ----------
const COVER_MAX_MB = 20; // Telegram bot faylni 20 MB gacha yuklab oladi
const COVER_MAX_SEC = 600; // 10 daqiqagacha (5 daqiqalik bo'laklarga bo'linadi)
const ELEVEN_STS_CHUNK_SEC = 270; // API bir so'rovda 5 daqiqagacha qabul qiladi
const ELEVEN_VC_MODEL = 'eleven_voice_changer_v2';

function coverVoiceFor(chatId) {
  const clone = selectedClone(chatId);
  if (clone) return clone;
  const s = getSettings(chatId);
  const g = GENDERS.find((x) => x.id === s.gender) || GENDERS[1];
  return { id: g.voiceId, name: builtinVoiceLabel(g), builtin: true, gender: g.id };
}

function coverErrorText(e) {
  const code = e && e.code;
  const s = String((e && e.message) || '');
  const st = e && e.status;
  if (code === 'bad_audio') return "Audio faylni o'qib bo'lmadi. Boshqa MP3 fayl yuboring.";
  if (code === 'short') return "Audio juda qisqa. Kamida 5 soniyalik qo'shiq yuboring.";
  if (code === 'long') return "Qo'shiq juda uzun. 10 daqiqagacha bo'lgan qismini yuboring.";
  if (code === 'quota') return "⚠️ Ovoz almashtirish xizmatining limiti tugagan. Limit yangilangach yana ishlaydi.";
  if (code === 'copyright') return "⚠️ Bu qo'shiq mualliflik huquqi bilan himoyalangan. ElevenLabs bunday qo'shiqni qabul qilmaydi. Boshqa qo'shiq sinab ko'ring.";
  if (code === 'auth') return "Ovoz almashtirish ruxsati yo'q. ElevenLabs API kalitida voice changer ruxsati bo'lsin.";
  if (code === 'vocal') return "Qo'shiqdagi vokalni ajratib bo'lmadi. Qayta urinib ko'ring.";
  if (code === 'nosample') return "Ovoz namunasi topilmadi. «Mening ovozlarim» bo'limida ovozingizni qaytadan qo'shing.";
  if (/juda katta/i.test(s)) return `Audio fayl juda katta. ${COVER_MAX_MB} MB dan kichik MP3 yuboring.`;
  if (/quota_exceeded/i.test(s)) return "⚠️ Ovoz almashtirish xizmatining limiti tugagan. Limit yangilangach yana ishlaydi.";
  if (/copyrighted_material_detected|contains copyrighted/i.test(s)) return "⚠️ Bu qo'shiq mualliflik huquqi bilan himoyalangan. ElevenLabs bunday qo'shiqni qabul qilmaydi. Boshqa qo'shiq sinab ko'ring.";
  if (st === 401 || st === 403 || /permission|unauthorized/i.test(s)) {
    return "Ovoz almashtirish ruxsati yo'q. ElevenLabs API kalitida voice changer ruxsati bo'lsin.";
  }
  if (st === 402 || /quota|credits|subscription|plan|payment/i.test(s)) {
    return "Ovoz almashtirish xizmatining limiti tugagan. Keyinroq qayta urinib ko'ring.";
  }
  if (/temporarily|unavailable|overload|\b50[0-9]\b/i.test(s)) {
    return "Xizmat hozir band. Bir necha daqiqadan keyin qayta urinib ko'ring.";
  }
  return "Ovozni almashtirib bo'lmadi. Qayta urinib ko'ring.";
}

function ffRun(args, timeoutMs = 420000) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error('ffmpeg: ' + String(stderr || err.message || '').trim().slice(-300)));
      else resolve();
    });
  });
}

// vocalcut.py: asl qo'shiqdan vokalni spektral niqoblash bilan olib tashlaydi
function pyRun(args, timeoutMs = 420000) {
  return new Promise((resolve, reject) => {
    execFile('python3', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error('vocalcut: ' + String(stderr || err.message || '').trim().slice(-300)));
      else resolve();
    });
  });
}

// ElevenLabs xatolarini turiga ajratadi: quota, copyright, auth.
function elevenErrorCode(txt, status) {
  const s = String(txt || '');
  if (status === 402 || /quota_exceeded/i.test(s)) return 'quota';
  if (/copyrighted_material_detected|contains copyrighted/i.test(s)) return 'copyright';
  if (status === 401 || status === 403 || /missing_permissions|invalid_api_key|unauthorized|permission/i.test(s)) return 'auth';
  return null;
}

// ElevenLabs Voice Changer v2: xonanda ovozini tanlangan ovozga almashtiradi.
// singing rejimi kuylangan ohangni (nota, cho'zilish) saqlaydi.
async function elevenVoiceChanger(buf, voiceId) {
  if (!ELEVEN_KEY) throw new Error('ELEVENLABS_API_KEY yo\'q');
  const fd = new FormData();
  fd.append('audio', new Blob([buf], { type: 'audio/mpeg' }), 'audio.mp3');
  fd.append('model_id', ELEVEN_VC_MODEL);
  fd.append('voice_changer_mode', 'singing');
  const res = await fetch(`https://api.elevenlabs.io/v1/voice-changer/${encodeURIComponent(voiceId)}`, {
    method: 'POST',
    headers: { 'xi-api-key': ELEVEN_KEY, Accept: 'audio/mpeg' },
    body: fd,
    signal: AbortSignal.timeout(300000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    const e = new Error(txt.slice(0, 300));
    e.status = res.status;
    const code = elevenErrorCode(txt, res.status);
    if (code) e.code = code;
    throw e;
  }
  const out = Buffer.from(await res.arrayBuffer());
  if (out.length < 500) throw new Error('Ovoz almashtirish bo\'sh natija qaytardi');
  return out;
}

async function convertCoverAudio(inputBuf, voiceId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-'));
  try {
    const src = path.join(dir, 'input');
    fs.writeFileSync(src, inputBuf);
    const dur = await probeDuration(src);
    if (!dur) throw Object.assign(new Error('audio_duration'), { code: 'bad_audio' });
    if (dur < 3) throw Object.assign(new Error('audio_short'), { code: 'short' });
    if (dur > COVER_MAX_SEC) throw Object.assign(new Error('audio_long'), { code: 'long' });
    const prep = path.join(dir, 'prep.mp3');
    await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', prep]);
    if (dur <= ELEVEN_STS_CHUNK_SEC) {
      return await elevenVoiceChanger(fs.readFileSync(prep), voiceId);
    }
    // 5 daqiqadan uzun qo'shiqni bo'laklarga bo'lib, har birini almashtiramiz
    const total = Math.ceil(dur / ELEVEN_STS_CHUNK_SEC);
    const listLines = [];
    for (let i = 0; i < total; i++) {
      const start = i * ELEVEN_STS_CHUNK_SEC;
      const len = Math.min(ELEVEN_STS_CHUNK_SEC, dur - start);
      const partIn = path.join(dir, `in${i}.mp3`);
      await ffRun([
        '-y', '-hide_banner', '-loglevel', 'error',
        '-ss', start.toFixed(3), '-t', len.toFixed(3), '-i', prep,
        '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', partIn,
      ]);
      const partOut = path.join(dir, `out${i}.mp3`);
      fs.writeFileSync(partOut, await elevenVoiceChanger(fs.readFileSync(partIn), voiceId));
      listLines.push(`file '${partOut.replace(/'/g, "'\\''")}'`);
    }
    const listFile = path.join(dir, 'list.txt');
    fs.writeFileSync(listFile, listLines.join('\n') + '\n');
    const joined = path.join(dir, 'joined.mp3');
    await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-vn', '-c:a', 'copy', joined]);
    return fs.readFileSync(joined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ElevenLabs Audio Isolation: vokalni ajratadi, musiqa fonini olib tashlaydi.
async function elevenIsolateVoice(buf) {
  if (!ELEVEN_KEY) throw new Error("ELEVENLABS_API_KEY yo'q");
  const fd = new FormData();
  fd.append('audio', new Blob([buf], { type: 'audio/mpeg' }), 'audio.mp3');
  const res = await fetch('https://api.elevenlabs.io/v1/audio-isolation', {
    method: 'POST',
    headers: { 'xi-api-key': ELEVEN_KEY, Accept: 'audio/mpeg' },
    body: fd,
    signal: AbortSignal.timeout(300000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    const e = new Error(txt.slice(0, 300));
    e.status = res.status;
    const code = elevenErrorCode(txt, res.status);
    if (code) e.code = code;
    throw e;
  }
  const out = Buffer.from(await res.arrayBuffer());
  if (out.length < 500) throw new Error("Vokal ajratish bo'sh natija qaytardi");
  return out;
}

async function probeDurSafe(file) {
  try {
    return (await probeDuration(file)) || 0;
  } catch (e) {
    return 0;
  }
}

// Qo'shiqni ikkita faylga aylantiradi:
//  voiceBuf — faqat yangi ovoz (musiqa olib tashlangan)
//  mixBuf  — yangi ovoz + asl musiqa (ohang saqlanadi)
async function convertCoverFull(inputBuf, voiceId, needMix = true, onProgress = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-'));
  const prog = (f, s) => {
    if (!onProgress) return;
    try { onProgress(Math.max(0, Math.min(1, f)), s); } catch { /* muhim emas */ }
  };
  try {
    const src = path.join(dir, 'input');
    fs.writeFileSync(src, inputBuf);
    const dur = await probeDurSafe(src);
    if (!dur) throw Object.assign(new Error('audio_duration'), { code: 'bad_audio' });
    if (dur < 3) throw Object.assign(new Error('audio_short'), { code: 'short' });
    if (dur > COVER_MAX_SEC) throw Object.assign(new Error('audio_long'), { code: 'long' });
    const prep = path.join(dir, 'prep.mp3');
    await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', prep]);
    const total = Math.max(1, Math.ceil(dur / ELEVEN_STS_CHUNK_SEC));
    const voiceParts = [];
    const mixParts = [];
    // Bo'laklar teng bo'linadi: oxirgi bo'lak juda qisqa bo'lib qolmaydi
    const partLen = dur / total;
    prog(0.02, 'Audio tayyorlanmoqda...');
    for (let i = 0; i < total; i++) {
      const partIn = path.join(dir, `in${i}.mp3`);
      if (total === 1) {
        fs.copyFileSync(prep, partIn);
      } else {
        const start = i * partLen;
        const len = i === total - 1 ? dur - start : partLen;
        await ffRun([
          '-y', '-hide_banner', '-loglevel', 'error',
          '-ss', start.toFixed(3), '-t', len.toFixed(3), '-i', prep,
          '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', partIn,
        ]);
      }
      // 1) Vokalni musiqa fonidan ajratamiz (xato bo'lsa 2 marta urinamiz)
      const vocal = path.join(dir, `vocal${i}.mp3`);
      let vocalsOk = false;
      for (let attempt = 0; attempt < 2 && !vocalsOk; attempt++) {
        try {
          const isoRaw = path.join(dir, `iso${i}.mp3`);
          fs.writeFileSync(isoRaw, await elevenIsolateVoice(fs.readFileSync(partIn)));
          await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', isoRaw, '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', vocal]);
          const d1 = await probeDurSafe(partIn);
          const d2 = await probeDurSafe(vocal);
          if (!d2 || (d1 && Math.abs(d1 - d2) > 2.0)) throw new Error('vocal_align');
          vocalsOk = true;
        } catch (e) {
          console.error(`Vokal ajratish xato (${i}, urinish ${attempt + 1}):`, e.message);
          // Limit, ruxsat yoki mualliflik huquqi xatosi — qayta urinish foydasiz
          if (e.code === 'quota' || e.code === 'auth' || e.code === 'copyright') throw e;
        }
      }
      if (!vocalsOk) throw Object.assign(new Error('vocal_fail'), { code: 'vocal' });
      prog(((i + 0.2) / total) * 0.95, 'Vokal ajratilmoqda...');
      // 2) Yangi ovozni faqat vokalga qo'llaymiz
      console.log(`Cover: vokal ajratildi (${i + 1}/${total})`);
      const newVoiceRaw = path.join(dir, `newv${i}.mp3`);
      prog(((i + 0.35) / total) * 0.95, 'Xonanda ovozi almashtirilmoqda...');
      fs.writeFileSync(newVoiceRaw, await elevenVoiceChanger(fs.readFileSync(vocal), voiceId));
      console.log(`Cover: ovoz almashtirildi (${i + 1}/${total})`);
      prog(((i + 0.55) / total) * 0.95, 'Yangi ovoz tayyorlanmoqda...');
      const voicePart = path.join(dir, `voice${i}.mp3`);
      await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', newVoiceRaw, '-vn', '-map_metadata', '-1', '-ar', '44100', '-ac', '1', '-b:a', '128k', voicePart]);
      voiceParts.push(voicePart);
      // Faqat ovoz kerak bo'lsa, musiqa tayyorlash (og'ir va sekin) o'tkazib yuboriladi
      if (!needMix) { prog(((i + 1) / total) * 0.95, 'Tayyorlanmoqda...'); continue; }
      prog(((i + 0.6) / total) * 0.95, 'Musiqa ajratilmoqda...');
      // 3) Musiqa bilan variant: asl qo'shiqdan vokalni spektral niqoblash bilan olib tashlab,
      //    yangi ovoz bilan qo'shamiz. (Fazada ayirish ishonchli emas — asl ovoz qolib ketadi.)
      const mixPart = path.join(dir, `mix${i}.mp3`);
      try {
        const instFile = path.join(dir, `inst${i}.mp3`);
        let instOk = false;
        try {
          const wavO = path.join(dir, `orig${i}.wav`);
          const wavV = path.join(dir, `voc${i}.wav`);
          const wavI = path.join(dir, `inst${i}.wav`);
          await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', partIn, '-vn', '-ar', '32000', '-ac', '2', '-c:a', 'pcm_s16le', wavO]);
          await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', vocal, '-vn', '-ar', '32000', '-ac', '2', '-c:a', 'pcm_s16le', wavV]);
          await pyRun([path.join(__dirname, 'vocalcut.py'), wavO, wavV, wavI]);
          await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', wavI, '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', instFile]);
          instOk = true;
        } catch (e) {
          console.error(`Vokalni musiqa fonidan olib tashlash xato (${i}):`, e.message);
        }
        if (!instOk) {
          await ffRun([
            '-y', '-hide_banner', '-loglevel', 'error',
            '-i', partIn, '-i', vocal,
            '-filter_complex', '[1:a]volume=-1[inv];[0:a][inv]amix=inputs=2:normalize=0:duration=first[out]',
            '-map', '[out]', '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', instFile,
          ]);
        }
        await ffRun([
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', newVoiceRaw, '-i', instFile,
          '-filter_complex', '[0:a][1:a]amix=inputs=2:normalize=0:duration=longest[out]',
          '-map', '[out]', '-vn', '-ar', '44100', '-ac', '2', '-b:a', '128k', mixPart,
        ]);
      } catch (e) {
        console.error(`Musiqa bilan qo'shish xato (${i}):`, e.message);
        await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', newVoiceRaw, '-vn', '-ar', '44100', '-ac', '2', '-b:a', '128k', mixPart]);
      }
      mixParts.push(mixPart);
      console.log(`Cover: musiqa bilan variant tayyor (${i + 1}/${total})`);
      prog(((i + 0.9) / total) * 0.95, 'Musiqa bilan birlashtirilmoqda...');
    }
    prog(0.97, 'MP3 tayyorlanmoqda...');
    const joinParts = async (files, outName) => {
      if (files.length === 1) return fs.readFileSync(files[0]);
      const listFile = path.join(dir, `list-${outName}.txt`);
      fs.writeFileSync(listFile, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
      const joined = path.join(dir, outName);
      await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-vn', '-c:a', 'copy', joined]);
      return fs.readFileSync(joined);
    };
    const voiceBuf = await joinParts(voiceParts, 'voice-final.mp3');
    const mixBuf = needMix ? await joinParts(mixParts, 'mix-final.mp3') : null;
    return { voiceBuf, mixBuf };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function showCoverMenu(chatId) {
  const uid = Number(chatId);
  const voice = coverVoiceFor(chatId);
  const free = coverIsFree(uid);
  const cred = coverCredits.get(uid) || 0;
  const trialLeft = coverTrialLeft(uid);
  const acc = accountBalance(uid);
  const head =
    `🎵 Ovoz almashtirish\n\n` +
    `Qo'shiqni MP3 fayl qilib yuboring — qo'shiqdagi xonanda ovozi siz tanlagan ovozga almashtiriladi. 🎶\n` +
    `Ohang, notalar va cho'zilishlar o'zgarmaydi.\n\n` +
    `🎙 Tanlangan ovoz: ${voice.name}\n` +
    `Ovozni o'zgartirish: «${BTN_SETTINGS}» → «${BTN_MY_VOICES}»\n` +
    `💵 Narx: ${fmtSom(coverPrice)} so'm (1 qo'shiq uchun)\n` +
    `🎁 Bepul sinov: ${free ? '♾ cheksiz (admin)' : `${trialLeft} / ${COVER_FREE_TRIALS} ta qoldi`}\n` +
    `📎 Talablar: MP3 yoki audio fayl, ${COVER_MAX_MB} MB gacha, 10 daqiqagacha.\n\n`;
  mode.set(chatId, 'cover');
  ttsAt.delete(chatId);
  if (free) {
    await bot.sendMessage(chatId, head + `🎁 Sizga bepul. Qo'shiq MP3 faylini yuboring. 🎶`, kb([[{ text: BTN_BACK }]]));
    return;
  }
  if (trialLeft > 0) {
    await bot.sendMessage(
      chatId,
      head + `🎁 Sizda ${trialLeft} ta bepul sinov bor. Qo'shiq MP3 faylini yuboring. 🎶`,
      kb([[{ text: BTN_BACK }]])
    );
    return;
  }
  if (cred > 0) {
    await bot.sendMessage(
      chatId,
      head + `✅ Sizda ${cred} ta to'langan almashtirish bor. Qo'shiq MP3 faylini yuboring. 🎶`,
      kb([[{ text: BTN_BACK }]])
    );
    return;
  }
  const canAcc = acc >= coverPrice;
  const rows = [];
  if (canAcc) rows.push([{ text: '💳 Hisobimdan sotib olish', callback_data: 'cvbuy:0' }]);
  rows.push([{ text: BTN_DEPOSIT, callback_data: 'depstart:0' }]);
  rows.push([{ text: '⬅️ Ortga', callback_data: 'backmain:0' }]);
  await bot.sendMessage(
    chatId,
    head +
      `💳 Hisob raqamidagi pul: ${fmtSom(acc)} so'm\n\n` +
      (canAcc
        ? `ℹ️ «💳 Hisobimdan sotib olish» tugmasini bosing.`
        : `⚠️ Hisobingizda pul yetarli emas. «${BTN_DEPOSIT}» tugmasini bosing.`),
    { reply_markup: { inline_keyboard: rows } }
  );
}

async function processCoverChoice(chatId, p, choice, refund) {
  const uid = Number(chatId);
  coverBusy.add(uid);
  mode.set(chatId, 'main');
  const voice = p.voice;
  const wait = await bot
    .sendMessage(chatId, '⏳ Qo\'shiq qayta ishlanmoqda: vokal ajratilmoqda va ovoz almashtirilmoqda. Bu bir necha daqiqa vaqt olishi mumkin...')
    .catch(() => null);
  try {
    const { voiceBuf, mixBuf } = await coverConvert(uid, p.buf, voice, choice);
    const safeVoice = String(voice.name || 'ovoz').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'ovoz';
    const title = `Ovoz almashtirilgan qo'shiq (${voice.name})`.slice(0, 64);
    if (wait) await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
    const sendOne = (buf, fname, caption) =>
      bot.sendAudio(
        chatId,
        buf,
        { title, caption, parse_mode: 'HTML', reply_markup: mainKeyboardFor(chatId).reply_markup },
        { filename: fname, contentType: 'audio/mpeg' }
      );
    if (choice === 1 || choice === 3) {
      await sendOne(
        voiceBuf,
        `qoshiq-${safeVoice}-ovoz.mp3`,
        withPromo(`🎤 Qo'shiq «${escHtml(voice.name)}» ovozida qayta kuylatildi (faqat ovoz)`, "qo'shiq")
      );
    }
    if (choice === 2 || choice === 3) {
      await sendOne(
        mixBuf,
        `qoshiq-${safeVoice}-musiqa-bilan.mp3`,
        withPromo(`🎶 Qo'shiq «${escHtml(voice.name)}» ovozida qayta kuylatildi (musiqa bilan)`, "qo'shiq")
      );
    }
    addUsage(chatId, 'voice_cover', voice.name);
    const left = coverTrialLeft(uid);
    const extra = !coverIsFree(uid) && left > 0 ? `\n🎁 Bepul sinov: yana ${left} ta qoldi.` : '';
    await bot
      .sendMessage(
        chatId,
        `✅ Tayyor! Qo'shiq «${voice.name}» ovozida qayta kuylatildi.${extra}\nYana kerak bo'lsa «${BTN_COVER}» tugmasini bosing.`
      )
      .catch(() => {});
  } catch (e) {
    console.error('Ovoz almashtirish xato:', e.message);
    if (refund && refund.type === 'credit') {
      coverCredits.set(uid, (coverCredits.get(uid) || 0) + 1);
      scheduleSave();
    } else if (refund && refund.type === 'trial') {
      const used = coverTrials.get(uid) || 0;
      if (used > 1) coverTrials.set(uid, used - 1);
      else coverTrials.delete(uid);
      scheduleSave();
    }
    const txt = `❌ ${coverErrorText(e)}` + (refund ? (refund.type === 'trial' ? '\n\n🎁 Bepul sinovingiz saqlanib qoldi. Qayta urinib ko\'ring.' : '\n\n💵 To\'lovingiz saqlanib qoldi. Qayta urinib ko\'ring.') : '');
    if (wait) {
      await bot.editMessageText(txt, { chat_id: chatId, message_id: wait.message_id }).catch(() => {});
    } else {
      await bot.sendMessage(chatId, txt, mainKeyboardFor(chatId)).catch(() => {});
    }
  } finally {
    coverBusy.delete(uid);
  }
}

async function showCoverMenuOld(chatId) {
  const uid = Number(chatId);
  const voice = coverVoiceFor(chatId);
  const free = coverIsFree(uid);
  const cred = coverCredits.get(uid) || 0;
  const head =
    `🎵 Ovoz almashtirish\n\n` +
    `Qo'shiqni MP3 fayl qilib yuboring — qo'shiqdagi xonanda ovozi siz tanlagan ovozga almashtiriladi. 🎶\n` +
    `Ohang, notalar va cho'zilishlar o'zgarmaydi.\n\n` +
    `🎙 Tanlangan ovoz: ${voice.name}\n` +
    `Ovozni o'zgartirish: «${BTN_SETTINGS}» → «${BTN_MY_VOICES}»\n` +
    `💵 Narx: ${fmtSom(coverPrice)} so'm (1 qo'shiq uchun)\n` +
    `📎 Talablar: MP3 yoki audio fayl, ${COVER_MAX_MB} MB gacha, 10 daqiqagacha.\n\n`;
  if (free) {
    mode.set(chatId, 'cover');
    ttsAt.delete(chatId);
    await bot.sendMessage(chatId, head + `🎁 Sizga bepul. Qo'shiq MP3 faylini yuboring.`, kb([[{ text: BTN_BACK }]]));
    return;
  }
  if (cred > 0) {
    mode.set(chatId, 'cover');
    ttsAt.delete(chatId);
    await bot.sendMessage(
      chatId,
      head + `✅ Sizda ${cred} ta to'langan almashtirish bor. Qo'shiq MP3 faylini yuboring.`,
      kb([[{ text: BTN_BACK }]])
    );
    return;
  }
  const avail = availableBalance(uid);
  const canBal = avail >= coverPrice;
  const rows = [];
  if (paymentCard) rows.push([{ text: '✅ Sotib olaman', callback_data: 'cvbuy:0' }]);
  if (canBal) rows.push([{ text: '💵 Balansdan sotib olish', callback_data: 'cvbal:0' }]);
  rows.push([{ text: rows.length ? '❌ Bekor qilish' : '❌ Yopish', callback_data: 'cvcancel:0' }]);
  const extra = paymentCard
    ? `Karta orqali: «✅ Sotib olaman» tugmasini bosing.\n` +
      (canBal ? `Referal balansdan: «💵 Balansdan sotib olish» tugmasini bosing.\n` : '')
    : canBal
      ? `To'lov kartasi hali qo'shilmagan, lekin referal balansingiz yetarli. «💵 Balansdan sotib olish» tugmasini bosing.\n`
      : `⚠️ To'lov kartasi hali qo'shilmagan. Referal balansingiz ham yetarli emas.\n`;
  await bot.sendMessage(
    chatId,
    head + `💵 Referal balansingiz: ${fmtSom(avail)} so'm\n\n` + extra,
    { reply_markup: { inline_keyboard: rows } }
  );
}

async function handleCoverMedia(msg, chatId) {
  const a =
    msg.audio ||
    (msg.document && /^audio\//i.test(msg.document.mime_type || '') ? msg.document : null) ||
    msg.voice ||
    null;
  if (!a) return false;
  const uid = Number(chatId);
  const curMode = mode.get(chatId) || 'main';
  const free = coverIsFree(uid);
  const cred = coverCredits.get(uid) || 0;
  const trialLeft = coverTrialLeft(uid);
  if (!(curMode === 'cover' || free || cred > 0)) {
    await bot
      .sendMessage(
        chatId,
        `🎵 Qo'shiqni o'z ovozingizda qayta kuylatish uchun avval «${BTN_COVER}» tugmasini bosing.`,
        mainKeyboardFor(chatId)
      )
      .catch(() => {});
    return true;
  }
  if (!(await checkSubscribed(chatId))) {
    await sendSubscriptionPrompt(chatId);
    return true;
  }
  if (coverBusy.has(uid)) {
    await bot.sendMessage(chatId, '⏳ Oldingi qo\'shiq hali ishlanmoqda. U tugagach, keyingisini yuboring.').catch(() => {});
    return true;
  }
  const dur = Number(a.duration) || 0;
  if (dur && dur > COVER_MAX_SEC) {
    await bot.sendMessage(chatId, `❌ ${coverErrorText({ code: 'long' })}`).catch(() => {});
    return true;
  }
  if (dur && dur < 3) {
    await bot.sendMessage(chatId, `❌ ${coverErrorText({ code: 'short' })}`).catch(() => {});
    return true;
  }
  if (a.file_size && a.file_size > COVER_MAX_MB * 1024 * 1024) {
    await bot.sendMessage(chatId, `❌ Audio fayl juda katta. ${COVER_MAX_MB} MB dan kichik MP3 yuboring.`).catch(() => {});
    return true;
  }
  if (!free && cred <= 0 && trialLeft <= 0) {
    await bot
      .sendMessage(
        chatId,
        `⚠️ Bepul sinovlaringiz tugadi (${COVER_FREE_TRIALS}/${COVER_FREE_TRIALS}).\n💵 Narx: ${fmtSom(coverPrice)} so'm.`,
        mainKeyboardFor(chatId)
      )
      .catch(() => {});
    await showCoverMenu(chatId);
    return true;
  }
  const wait = await bot.sendMessage(chatId, '⏳ Qo\'shiq yuklanmoqda...').catch(() => null);
  let buf;
  try {
    buf = await downloadTelegramFile(bot, a.file_id);
    if (buf.length > COVER_MAX_MB * 1024 * 1024) throw new Error('Fayl hajmi juda katta');
  } catch (e) {
    console.error('Ovoz almashtirish yuklash xato:', e.message);
    if (wait) {
      await bot
        .editMessageText(`❌ ${coverErrorText(e)}`, { chat_id: chatId, message_id: wait.message_id })
        .catch(() => {});
    }
    return true;
  }
  if (wait) await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
  const voice = coverVoiceFor(chatId);
  coverPending.set(uid, { buf, voice, at: Date.now() });
  mode.set(chatId, 'main');
  const leftTxt = free
    ? ''
    : trialLeft > 0
      ? `\n🎁 Bepul sinovingiz: yana ${trialLeft} ta`
      : cred > 0
        ? `\n✅ To'langan almashtirishlaringiz: ${cred} ta`
        : '';
  await bot.sendMessage(
    chatId,
    `🎵 Qo'shiq qabul qilindi!${leftTxt}\n\n` +
      `Qaysi natmani olasiz?\n\n` +
      `🎤 Faqat ovoz — musiqa olib tashlanadi\n` +
      `🎶 Musiqa bilan — ohang saqlanadi\n` +
      `🎼 Ikkisi ham — ikkala fayl`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎤 Faqat ovoz', callback_data: 'cvout:1' }, { text: '🎶 Musiqa bilan', callback_data: 'cvout:2' }],
          [{ text: '🎼 Ikkisi ham', callback_data: 'cvout:3' }],
          [{ text: '⬅️ Ortga', callback_data: 'cvback:0' }],
        ],
      },
    }
  );
  return true;
}

async function handleCoverMediaOld(msg, chatId) {
  const a =
    msg.audio ||
    (msg.document && /^audio\//i.test(msg.document.mime_type || '') ? msg.document : null) ||
    msg.voice ||
    null;
  if (!a) return false;
  const uid = Number(chatId);
  const curMode = mode.get(chatId) || 'main';
  const free = coverIsFree(uid);
  const cred = coverCredits.get(uid) || 0;
  if (!(curMode === 'cover' || free || cred > 0)) {
    await bot
      .sendMessage(
        chatId,
        `🎵 Qo'shiqni o'z ovozingizda qayta kuylatish uchun avval «${BTN_COVER}» tugmasini bosing.`,
        mainKeyboardFor(chatId)
      )
      .catch(() => {});
    return true;
  }
  if (!(await checkSubscribed(chatId))) {
    await sendSubscriptionPrompt(chatId);
    return true;
  }
  if (coverBusy.has(uid)) {
    await bot.sendMessage(chatId, '⏳ Oldingi qo\'shiq hali ishlanmoqda. U tugagach, keyingisini yuboring.').catch(() => {});
    return true;
  }
  const dur = Number(a.duration) || 0;
  if (dur && dur > COVER_MAX_SEC) {
    await bot.sendMessage(chatId, `❌ ${coverErrorText({ code: 'long' })}`).catch(() => {});
    return true;
  }
  if (dur && dur < 3) {
    await bot.sendMessage(chatId, `❌ ${coverErrorText({ code: 'short' })}`).catch(() => {});
    return true;
  }
  if (a.file_size && a.file_size > COVER_MAX_MB * 1024 * 1024) {
    await bot.sendMessage(chatId, `❌ Audio fayl juda katta. ${COVER_MAX_MB} MB dan kichik MP3 yuboring.`).catch(() => {});
    return true;
  }
  let consumed = false;
  if (!free) {
    if (cred <= 0) {
      await bot
        .sendMessage(chatId, `⚠️ Avval to'lov qiling. Narx: ${fmtSom(coverPrice)} so'm. «${BTN_COVER}» tugmasini bosing.`, mainKeyboardFor(chatId))
        .catch(() => {});
      return true;
    }
    if (cred <= 1) coverCredits.delete(uid);
    else coverCredits.set(uid, cred - 1);
    consumed = true;
    scheduleSave();
  }
  coverBusy.add(uid);
  mode.set(chatId, 'main');
  const voice = coverVoiceFor(chatId);
  const wait = await bot
    .sendMessage(chatId, '⏳ Qo\'shiq qayta ishlanmoqda: xonanda ovozi almashtirilmoqda. Bu bir necha daqiqa vaqt olishi mumkin...')
    .catch(() => null);
  try {
    const buf = await downloadTelegramFile(bot, a.file_id);
    if (buf.length > COVER_MAX_MB * 1024 * 1024) throw new Error('Fayl hajmi juda katta');
    const out = await convertCoverAudio(buf, voice.id);
    const safeVoice = String(voice.name || 'ovoz').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'ovoz';
    const fname = `qoshiq-${safeVoice}.mp3`;
    const caption = withPromo(`🎵 Qo'shiq «${escHtml(voice.name)}» ovozida qayta kuylatildi`, 'qo\'shiq');
    consumed = false;
    if (wait) await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
    await bot.sendAudio(
      chatId,
      out,
      {
        title: `Ovoz almashtirilgan qo'shiq (${voice.name})`.slice(0, 64),
        caption,
        parse_mode: 'HTML',
        reply_markup: mainKeyboardFor(chatId).reply_markup,
      },
      { filename: fname, contentType: 'audio/mpeg' }
    );
    addUsage(chatId, 'voice_cover', voice.name);
    await bot
      .sendMessage(chatId, `✅ Tayyor! Qo'shiq «${voice.name}» ovozida qayta kuylatildi.\nYana kerak bo'lsa «${BTN_COVER}» tugmasini bosing.`)
      .catch(() => {});
  } catch (e) {
    console.error('Ovoz almashtirish xato:', e.message);
    if (consumed) {
      coverCredits.set(uid, (coverCredits.get(uid) || 0) + 1);
      scheduleSave();
    }
    const txt = `❌ ${coverErrorText(e)}` + (consumed ? '\n\nTo\'lovingiz saqlanib qoldi. Qayta urinib ko\'ring.' : '');
    if (wait) {
      await bot.editMessageText(txt, { chat_id: chatId, message_id: wait.message_id }).catch(() => {});
    } else {
      await bot.sendMessage(chatId, txt, mainKeyboardFor(chatId)).catch(() => {});
    }
  } finally {
    coverBusy.delete(uid);
  }
  return true;
}

// ---------- Bo'limlarni ko'rsatish ----------
function showSettingsMenu(chatId) {
  mode.set(chatId, 'menu');
  return bot.sendMessage(chatId, '⚙️ Ovoz sozlamalari\n\nKerakli bo\'limni tanlang:', settingsKeyboardFor(chatId));
}

function speedMenu(chatId) {
  const s = getSettings(chatId);
  return bot.sendMessage(chatId, 'Ovoz tezligini tanlang:', optionsKeyboard(SPEEDS, s.speed));
}

function characterMenu(chatId) {
  const s = getSettings(chatId);
  return bot.sendMessage(chatId, 'Harakterni tanlang:', optionsKeyboard(CHARACTERS, s.character));
}

// ---------- Instagram video yuklash ----------
const IG_REGEX = /https?:\/\/(?:www\.|m\.)?(?:instagram\.com|instagr\.am)\/(?:[A-Za-z0-9_.]+\/)?(?:p|reel|reels|tv|share)\/[^\s]+/i;

function igCodeFromUrl(u) {
  if (/\/share\//i.test(u)) return null;
  const m = u.match(/(?:instagram\.com|instagr\.am)\/(?:[A-Za-z0-9_.]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
}

function writeCookieFile(cookie, file) {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const part of cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (!name) continue;
    lines.push(['.instagram.com', 'TRUE', '/', 'TRUE', '0', name, rest.join('=')].join('\t'));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function runYtDlp(url, outDir, cookie) {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '-f', 'b[ext=mp4]/b',
    '--max-filesize', '49M',
    '-o', path.join(outDir, 'video.%(ext)s'),
  ];
  if (cookie) {
    const cookieFile = path.join(outDir, 'cookies.txt');
    writeCookieFile(cookie, cookieFile);
    args.push('--cookies', cookieFile);
  }
  args.push(url);
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP,
      args,
      { timeout: 120000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || stdout || err.message || '').trim().slice(-300)));
          return;
        }
        resolve();
      }
    );
  });
}

const IG_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function cleanIgUrl(u) {
  return u.replace(/\\+\//g, '/').replace(/\\+"/g, '"').replace(/\\u0026/gi, '&');
}

// Sahifa HTML idan barcha video va rasm havolalarini ajratib oladi
function extractIgMedia(html) {
  const text = cleanIgUrl(html);
  const videos = [];
  const images = [];
  let m;
  const vre = /"video_versions":\[\{[^{}]*?"url":"(https:[^"]+)"/g;
  while ((m = vre.exec(text))) {
    const u = cleanIgUrl(m[1]);
    if (!videos.includes(u)) videos.push(u);
  }
  const ire = /"image_versions2":\{"candidates":\[\{[^{}]*?"url":"(https:[^"]+)"/g;
  while ((m = ire.exec(text))) {
    const u = cleanIgUrl(m[1]);
    if (!images.includes(u)) images.push(u);
  }
  return { videos, images };
}

// Ochiq post sahifasidan video/rasm havolalarini oladi (~1-2 s)
async function fetchIgMedia(code) {
  const home = await fetch('https://www.instagram.com/', {
    headers: {
      'User-Agent': IG_UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  await home.text();
  const setCookies = home.headers.getSetCookie ? home.headers.getSetCookie() : [];
  const cookie = setCookies.map((c) => c.split(';')[0]).join('; ');

  const headers = {
    'User-Agent': IG_UA,
    Accept: 'text/html,application/xhtml+xml',
    'Accept-Language': 'en-US,en;q=0.9',
    Cookie: cookie,
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Site': 'none',
    'Upgrade-Insecure-Requests': '1',
  };

  const res = await fetch(`https://www.instagram.com/p/${code}/`, { headers });
  if (!res.ok) throw new Error(`Instagram sahifa ${res.status}`);
  const media = extractIgMedia(await res.text());

  // Asosiy sahifada video bo'lmasa, embed sahifasidan urinamiz
  if (!media.videos.length) {
    try {
      const er = await fetch(`https://www.instagram.com/p/${code}/embed/captioned/`, { headers });
      if (er.ok) {
        const et = cleanIgUrl(await er.text());
        const vm = et.match(/"video_url":"(https:[^"]+)"/);
        if (vm) media.videos.push(cleanIgUrl(vm[1]));
      }
    } catch (e) {
      console.error('Embed urinish xato:', e.message);
    }
  }
  return { media, cookie };
}

// InterAPI orqali yuklash (kalitsiz demo: soatiga 30 so'rov; INTERAPI_KEY bo'lsa to'g'ridan-to'g'ri)
async function fetchIgInterApi(url) {
  const key = (process.env.INTERAPI_KEY || '').trim();
  const endpoint = key
    ? `https://api.interapi.dev/api/v1/instagram?url=${encodeURIComponent(url)}`
    : `https://interapi.dev/api/playground?path=${encodeURIComponent('/api/v1/instagram')}&query=${encodeURIComponent('url=' + encodeURIComponent(url))}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45000);
  try {
    const res = await fetch(endpoint, {
      headers: key ? { Accept: 'application/json', 'X-API-Key': key } : { Accept: 'application/json' },
      signal: ctrl.signal,
    });
    const text = await res.text();
    let j = null;
    try {
      j = JSON.parse(text);
    } catch (e) {
      throw new Error(`InterAPI javobi noto'g'ri (${res.status})`);
    }
    if (!j || j.status !== 'success') {
      throw new Error(j && (j.detail || j.message) ? String(j.detail || j.message) : `InterAPI ${res.status}`);
    }
    const videos = [];
    const images = [];
    for (const m of Array.isArray(j.media) ? j.media : []) {
      if (!m || typeof m.url !== 'string') continue;
      if (m.type === 'video' && !videos.includes(m.url)) videos.push(m.url);
      else if (m.type === 'photo' && !images.includes(m.url)) images.push(m.url);
    }
    if (!videos.length) {
      for (const u of [j.video_hd_url, j.video_url]) {
        if (typeof u === 'string' && u && !videos.includes(u)) videos.push(u);
      }
    }
    return { videos, images };
  } finally {
    clearTimeout(timer);
  }
}

// share havolasini (/share/...) haqiqiy post havolasiga aylantiradi
async function resolveShareUrl(url) {
  const r = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': IG_UA } });
  let code = igCodeFromUrl(r.url || '');
  if (code) return code;
  const html = await r.text().catch(() => '');
  const m = html.match(/https?:\/\/(?:www\.)?instagram\.com\/(?:p|reel|reels|tv)\/[A-Za-z0-9_-]+/i);
  if (m) return igCodeFromUrl(m[0]);
  return null;
}

async function sendIgByUrl(chatId, vurl) {
  const vres = await fetch(vurl, { headers: { 'User-Agent': IG_UA } });
  if (!vres.ok) throw new Error(`Yuklash ${vres.status}`);
  const buf = Buffer.from(await vres.arrayBuffer());
  if (buf.length > 50 * 1024 * 1024) throw new Error('Video hajmi 50 MB dan katta');
  if (buf.length < 1000) throw new Error('Fayl juda kichik');
  return buf;
}

async function downloadInstagram(chatId, url) {
  const wait = await bot.sendMessage(chatId, '⏳ Video yuklanmoqda...');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-'));
  try {
    let code = igCodeFromUrl(url);
    let media = null;
    let cookie = '';

    // 1-usul: InterAPI (server IP bloklarini chetlab o'tadi, share havolani ham tushunadi)
    try {
      media = await fetchIgInterApi(url);
      console.log(`IG InterAPI: ${media.videos.length} video, ${media.images.length} rasm`);
    } catch (e) {
      console.error('InterAPI ishlamadi:', e.message);
    }

    // 2-usul: ochiq sahifa HTML (eski tez usul)
    if (!media || (!media.videos.length && !media.images.length)) {
      if (!code) {
        code = await resolveShareUrl(url).catch((e) => {
          console.error('Share havola ochilmadi:', e.message);
          return null;
        });
      }
      if (code) {
        try {
          ({ media, cookie } = await fetchIgMedia(code));
          console.log(`IG ${code}: ${media.videos.length} video, ${media.images.length} rasm`);
        } catch (e) {
          console.error('Tez usul ishlamadi, yt-dlp bilan urinamiz:', e.message);
        }
      }
    }

    let sent = false;
    if (media && media.videos.length) {
      await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
      const list = media.videos.slice(0, 10);
      let okCount = 0;
      for (let i = 0; i < list.length; i++) {
        try {
          const buf = await sendIgByUrl(chatId, list[i]);
          const filename = list.length > 1 ? `video-${i + 1}.mp4` : 'video.mp4';
          const opts = { caption: withPromo('', 'video'), parse_mode: 'HTML' };
          if (i === list.length - 1) opts.reply_markup = mainKeyboardFor(chatId).reply_markup;
          await bot.sendVideo(chatId, buf, opts, { filename });
          sent = true;
          okCount++;
        } catch (e) {
          console.error('Video yuborish xato:', e.message);
        }
      }
      if (sent) {
        addUsage(chatId, 'instagram', `${url} — ${okCount} ta video`);
        return;
      }
    }

    if (media && media.images.length) {
      await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
      const list = media.images.slice(0, 10);
      let okCount = 0;
      for (const iurl of list) {
        try {
          const buf = await sendIgByUrl(chatId, iurl);
          await bot.sendPhoto(chatId, buf, { caption: withPromo('', 'rasm'), parse_mode: 'HTML' });
          sent = true;
          okCount++;
        } catch (e) {
          console.error('Rasm yuborish xato:', e.message);
        }
      }
      if (sent) {
        addUsage(chatId, 'instagram', `${url} — ${okCount} ta rasm`);
        return;
      }
    }

    // Zaxira usul: yt-dlp (kuki bilan)
    let fullPath = null;
    let file = 'video.mp4';
    await runYtDlp(url, outDir, cookie);
    const files = fs.readdirSync(outDir).filter((f) => !f.endsWith('.part') && f.startsWith('video.'));
    file = files[0];
    if (!file) throw new Error('Fayl topilmadi');
    fullPath = path.join(outDir, file);
    const stat = fs.statSync(fullPath);
    if (stat.size > 50 * 1024 * 1024) {
      throw new Error('Video hajmi 50 MB dan katta');
    }

    await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
    const isVideo = /\.(mp4|mov|webm|mkv)$/i.test(file);
    const igOpts = {
      caption: withPromo('', isVideo ? 'video' : 'fayl'),
      parse_mode: 'HTML',
      reply_markup: mainKeyboardFor(chatId).reply_markup,
    };
    if (isVideo) {
      await bot.sendVideo(chatId, fs.createReadStream(fullPath), igOpts, { filename: file });
    } else {
      await bot.sendDocument(chatId, fs.createReadStream(fullPath), igOpts, { filename: file });
    }
    addUsage(chatId, 'instagram', `${url} — 1 ta ${isVideo ? 'video' : 'fayl'}`);
  } catch (e) {
    console.error('Instagram xato:', e.message);
    const reason = /max-filesize|larger than|50 MB/i.test(e.message)
      ? 'Video hajmi juda katta (50 MB dan oshadi).'
      : /limit|429|band|unavailable/i.test(e.message)
        ? 'Instagram hozir vaqtincha cheklab turibdi. 1 soatdan keyin qayta urinib ko\'ring.'
        : 'Videoni yuklab bo\'lmadi. Link ochiq (public) ekanini tekshiring yoki keyinroq qayta urinib ko\'ring.';
    await bot.editMessageText(reason, {
      chat_id: chatId,
      message_id: wait.message_id,
    }).catch(() => {});
  } finally {
    fs.rm(outDir, { recursive: true, force: true }, () => {});
  }
}

// ---------- YouTube video va Shorts yuklash ----------
const YT_REGEX = /https?:\/\/(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?[^\s]*?v=|shorts\/|live\/|embed\/)|youtu\.be\/)[A-Za-z0-9_-]{11}/i;
const YT_QUALITIES = [144, 240, 360, 480, 720, 1080];
const ytVideos = new Map(); // video id -> { id, url, title, uploader, thumb }

function ytVideoIdFromText(text) {
  const m = String(text || '').match(YT_REGEX);
  if (!m) return null;
  const idm = m[0].match(/([A-Za-z0-9_-]{11})(?:[?&#/\s]|$)/);
  return idm ? idm[1] : null;
}

function safeFileName(name, maxLen = 70) {
  const s = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (s || 'video').slice(0, maxLen).trim();
}

// Video nomi, muallifi va muqova rasmini oladi (oEmbed API orqali, tez ishlaydi)
async function getYtMeta(id) {
  const known = ytVideos.get(id);
  if (known) return known;
  const meta = {
    id,
    url: `https://www.youtube.com/watch?v=${id}`,
    title: 'YouTube video',
    uploader: '',
    thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
  };
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(meta.url)}&format=json`,
      { headers: { 'User-Agent': WEB_UA }, signal: AbortSignal.timeout(8000) }
    );
    if (res.ok) {
      const j = await res.json();
      if (j && j.title) meta.title = String(j.title);
      if (j && j.author_name) meta.uploader = String(j.author_name);
      if (j && j.thumbnail_url) meta.thumb = String(j.thumbnail_url);
    }
  } catch (e) {
    console.error('YouTube ma\'lumot xato:', e.message);
  }
  ytVideos.set(id, meta);
  if (ytVideos.size > 300) ytVideos.delete(ytVideos.keys().next().value);
  return meta;
}

function ytPreviewKeyboard(id) {
  return {
    inline_keyboard: [
      [{ text: '🎬 Video', callback_data: `yv:${id}` }],
      [{ text: '🎵 Video musiqasi', callback_data: `ya:${id}` }],
    ],
  };
}

// Link yuborilganda: video muqovasi va 2 ta tugma chiqaradi
async function showYtPreview(chatId, id) {
  const wait = await bot.sendMessage(chatId, '⏳ Video aniqlanmoqda...');
  try {
    const meta = await getYtMeta(id);
    let thumbBuf = null;
    for (const u of [meta.thumb, `https://i.ytimg.com/vi/${id}/hqdefault.jpg`]) {
      if (!u) continue;
      try {
        const r = await fetch(u, { headers: { 'User-Agent': WEB_UA }, signal: AbortSignal.timeout(10000) });
        if (r.ok) {
          const b = Buffer.from(await r.arrayBuffer());
          if (b.length > 1000) { thumbBuf = b; break; }
        }
      } catch {}
    }
    await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
    const caption = `🎬 ${meta.title}${meta.uploader ? `\n👤 ${meta.uploader}` : ''}\n\nNima qilamiz?`.slice(0, 1000);
    if (thumbBuf) {
      const ok = await bot
        .sendPhoto(chatId, thumbBuf, { caption, reply_markup: ytPreviewKeyboard(id) })
        .then(() => true)
        .catch((e) => {
          console.error('Muqova yuborish xato:', e.message);
          return false;
        });
      if (ok) return;
    }
    await bot.sendMessage(chatId, caption, { reply_markup: ytPreviewKeyboard(id) });
  } catch (e) {
    console.error('YouTube aniqlash xato:', e.message);
    await bot.editMessageText('❌ Videoni aniqlab bo\'lmadi. Linkni tekshirib qayta yuboring.', {
      chat_id: chatId,
      message_id: wait.message_id,
    }).catch(() => {});
  }
}

// «🎬 Video» bosilganda: eng pastdan eng balandgacha sifat tugmalari
async function showYtQuality(chatId, msg, id) {
  const meta = await getYtMeta(id);
  const rows = [];
  for (let i = 0; i < YT_QUALITIES.length; i += 2) {
    rows.push(
      YT_QUALITIES.slice(i, i + 2).map((h) => ({ text: `${h}p`, callback_data: `yq:${id}:${h}` }))
    );
  }
  rows.push([{ text: '🎵 Video musiqasi', callback_data: `ya:${id}` }]);
  const caption = `🎬 ${meta.title}\n\nVideo sifatini tanlang:`.slice(0, 1000);
  try {
    await bot.editMessageCaption(caption, {
      chat_id: chatId,
      message_id: msg.message_id,
      reply_markup: { inline_keyboard: rows },
    });
  } catch {
    try {
      await bot.editMessageText(caption, {
        chat_id: chatId,
        message_id: msg.message_id,
        reply_markup: { inline_keyboard: rows },
      });
    } catch {
      await bot.sendMessage(chatId, caption, { reply_markup: { inline_keyboard: rows } });
    }
  }
}

function runYtDlpVideo(url, destPattern, proxy, height, timeoutMs) {
  const fmt = `bestvideo[height<=${height}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${height}]+bestaudio/best[height<=${height}][ext=mp4]/best[height<=${height}]/best`;
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--js-runtimes', 'node',
    '--force-ipv4',
    '--socket-timeout', '15',
    '--retries', '3',
    '--fragment-retries', '5',
    '--concurrent-fragments', '4',
    ...ytCookieArgs(),
    '-f', fmt,
    '--merge-output-format', 'mp4',
    ...(proxy ? ['--proxy', proxy] : []),
    '-o', destPattern,
    url,
  ];
  let child;
  const promise = new Promise((resolve) => {
    child = execFile(YTDLP, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, err: `${stderr || ''} ${stdout || ''} ${err.message || ''}`.trim().slice(-400) });
      } else {
        resolve({ ok: true });
      }
    });
  });
  promise.child = child;
  return promise;
}

function findVideoFile(dir) {
  try {
    // Faqat tayyor (birlashtirilgan) videoni olamiz: video.mp4 / video.webm kabi.
    // video.f394.mp4 kabi oraliq bo'laklar yaroqsiz (ularda ovoz yo'q).
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^video\.(mp4|mkv|webm|mov)$/i.test(f));
    if (!files.length) return null;
    return path.join(dir, files.find((f) => /\.mp4$/i.test(f)) || files[0]);
  } catch {
    return null;
  }
}

const TG_UPLOAD_LIMIT = 50 * 1024 * 1024;
const SPLIT_TARGET_BYTES = 42 * 1024 * 1024; // har bir qism ~42 MB (50 MB dan xavfsiz past)

function probeDuration(file) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
      { timeout: 30000 },
      (err, stdout) => {
        const d = parseFloat(String(stdout || '').trim());
        resolve(!err && Number.isFinite(d) && d > 0 ? d : 0);
      }
    );
  });
}

function cutMediaPart(src, dest, start, dur, audioOnly = false) {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    if (start > 0) args.push('-ss', start.toFixed(3));
    args.push('-i', src, '-t', dur.toFixed(3));
    if (audioOnly) args.push('-vn');
    else args.push('-map', '0');
    args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero', dest);
    execFile('ffmpeg', args, { timeout: 300000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || '').trim().slice(-300)));
      else resolve(dest);
    });
  });
}

// 50 MB dan katta faylni ~42 MB li qismlarga bo'lib, birma-bir qaytaradi.
// Har bir qism yuborilgandan keyin o'chiriladi, shuning uchun disk tejaladi.
async function* iterateMediaParts(src, partsDir, baseName, ext, audioOnly = false) {
  const stat = fs.statSync(src);
  if (stat.size <= TG_UPLOAD_LIMIT) {
    yield { file: src, index: 1 };
    return;
  }
  const duration = await probeDuration(src);
  if (!duration) throw new Error('Fayl davomiyligi aniqlanmadi');
  const bytesPerSec = stat.size / duration;
  const targetDur = Math.max(3, Math.floor((SPLIT_TARGET_BYTES / bytesPerSec) * 0.92));
  let start = 0;
  let index = 1;
  while (start < duration - 0.5) {
    let dur = Math.min(targetDur, duration - start);
    let partFile = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const dest = path.join(partsDir, `${baseName}-${index}.${ext}`);
      await cutMediaPart(src, dest, start, dur, audioOnly);
      if (fs.existsSync(dest) && fs.statSync(dest).size <= TG_UPLOAD_LIMIT) {
        partFile = dest;
        break;
      }
      fs.rmSync(dest, { force: true });
      dur = Math.floor(dur * 0.7);
      if (dur < 2) break;
    }
    if (!partFile) throw new Error('Qism hajmi 50 MB dan oshdi');
    start += dur;
    yield { file: partFile, index: index++ };
  }
}

async function sendVideoInParts(chatId, file, meta, height, status) {
  const name = safeFileName(meta.title, 60);
  const ext = (path.extname(file).slice(1) || 'mp4').toLowerCase();
  const partsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytparts-'));
  let sent = 0;
  try {
    if (status) {
      await bot
        .editMessageText('✂️ Video 50 MB dan katta. Qismlarga bo\'lib yuboraman...', {
          chat_id: chatId,
          message_id: status.message_id,
        })
        .catch(() => {});
    }
    for await (const part of iterateMediaParts(file, partsDir, 'qism', ext)) {
      sent++;
      if (sent === 1 && status) await bot.deleteMessage(chatId, status.message_id).catch(() => {});
      const caption = withPromo(`🎬 ${escHtml(meta.title)}\n📺 ${height}p · ${sent}-qism`, 'video');
      const filename = `${name} - ${height}p - ${sent}-qism.${ext}`;
      try {
        await bot.sendVideo(
          chatId,
          fs.createReadStream(part.file),
          { caption, parse_mode: 'HTML', supports_streaming: true },
          { filename }
        );
      } catch (e) {
        console.error('Video qism yuborish xato:', e.message);
        await bot.sendDocument(chatId, fs.createReadStream(part.file), { caption, parse_mode: 'HTML' }, { filename });
      }
      if (part.file !== file) fs.rmSync(part.file, { force: true });
    }
    await bot
      .sendMessage(chatId, `✅ Video ${sent} ta qismda yuborildi.`, {
        reply_markup: mainKeyboardFor(chatId).reply_markup,
      })
      .catch(() => {});
  } finally {
    fs.rmSync(partsDir, { recursive: true, force: true });
  }
  return sent;
}

async function sendAudioInParts(chatId, file, meta, ext, status) {
  const name = safeFileName(meta.title, 60);
  const safeExt = ext || 'mp3';
  const partsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytaparts-'));
  let sent = 0;
  try {
    if (status) await bot.deleteMessage(chatId, status.message_id).catch(() => {});
    for await (const part of iterateMediaParts(file, partsDir, 'qism', safeExt, true)) {
      sent++;
      const caption = withPromo(`🎵 ${escHtml(meta.title)}\n📦 ${sent}-qism`, 'musiqa');
      const filename = `${name} - ${sent}-qism.${safeExt}`;
      try {
        await bot.sendAudio(
          chatId,
          fs.createReadStream(part.file),
          {
            title: `${meta.title} (${sent}-qism)`.slice(0, 64),
            performer: (meta.uploader || '').slice(0, 64),
            caption,
            parse_mode: 'HTML',
          },
          { filename, contentType: safeExt === 'mp3' ? 'audio/mpeg' : 'audio/mp4' }
        );
      } catch (e) {
        console.error('Musiqa qism yuborish xato:', e.message);
        await bot.sendDocument(chatId, fs.createReadStream(part.file), { caption, parse_mode: 'HTML' }, { filename });
      }
      if (part.file !== file) fs.rmSync(part.file, { force: true });
    }
    await bot
      .sendMessage(chatId, `✅ Musiqa ${sent} ta qismda yuborildi.`, {
        reply_markup: mainKeyboardFor(chatId).reply_markup,
      })
      .catch(() => {});
  } finally {
    fs.rmSync(partsDir, { recursive: true, force: true });
  }
  return sent;
}

// Videoni proxylar orqali yt-dlp bilan tanlangan sifatda yuklaydi (hajm chegarasi yo'q)
async function downloadYtVideoFile(videoUrl, height, outDir) {
  loadProxyCache();
  const directDir = path.join(outDir, 'direct');
  fs.mkdirSync(directDir, { recursive: true });
  const cookies = hasYtCookies();
  if (cookies || !proxyPool.directBlocked) {
    const res = await runYtDlpVideo(videoUrl, path.join(directDir, 'video.%(ext)s'), null, height, 20 * 60 * 1000);
    const f = res.ok ? findVideoFile(directDir) : null;
    if (f) {
      console.log('YouTube video yuklandi: to\'g\'ridan-to\'g\'ri', `${height}p${cookies ? ', cookies bilan' : ''}`);
      return f;
    }
    if (!cookies && /not a bot|Sign in to confirm/i.test(res.err || '')) {
      proxyPool.directBlocked = true;
      console.log('YouTube to\'g\'ridan-to\'g\'ri bloklangan, proxy ishlatamiz');
    } else {
      console.error('YouTube to\'g\'ridan-to\'g\'ri yuklab bo\'lmadi:', String(res.err || '').replace(/\s+/g, ' ').slice(-200));
    }
    fs.rmSync(directDir, { recursive: true, force: true });
  }

  const deadline = Date.now() + 45 * 60 * 1000;
  let tries = 0;
  while (Date.now() < deadline && tries < 5) {
    const proxies = await ensureFreshProxies(1, 8000);
    if (!proxies.length) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    const proxy = proxies[0];
    const dir = path.join(outDir, `p${Date.now()}_${tries}`);
    fs.mkdirSync(dir, { recursive: true });
    const timeout = Math.min(12 * 60 * 1000, Math.max(30000, deadline - Date.now()));
    const res = await runYtDlpVideo(videoUrl, path.join(dir, 'video.%(ext)s'), proxy, height, timeout);
    const f = res.ok ? findVideoFile(dir) : null;
    if (f) {
      console.log('YouTube video yuklandi:', `${height}p, proxy: ${proxy}`);
      return f;
    }
    console.error('Video proxy ishlamadi:', proxy, String(res.err || '').replace(/\s+/g, ' ').slice(-160));
    markProxyFailed(proxy);
    fs.rmSync(dir, { recursive: true, force: true });
    tries++;
  }
  throw new Error('YouTube video yuklab bo\'lmadi');
}

async function downloadYtVideo(chatId, id, height) {
  const key = `ytv:${chatId}:${id}:${height}`;
  if (activeDownloads.has(key)) return;
  activeDownloads.add(key);
  const status = await bot
    .sendMessage(chatId, `⏳ ${height}p video yuklanmoqda... Katta video bir necha daqiqa olishi mumkin.`)
    .catch(() => null);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytv-'));
  try {
    const meta = await getYtMeta(id);
    const file = await downloadYtVideoFile(meta.url, height, outDir);
    const stat = fs.statSync(file);
    const name = safeFileName(meta.title, 60);
    if (stat.size > TG_UPLOAD_LIMIT) {
      console.log('YouTube video katta:', `${height}p,`, `${(stat.size / 1048576).toFixed(1)} MB`);
      const parts = await sendVideoInParts(chatId, file, meta, height, status);
      addUsage(chatId, 'youtube', `${meta.title}\n${meta.url} — ${height}p (${parts} qism)`);
      return;
    }
    if (status) await bot.deleteMessage(chatId, status.message_id).catch(() => {});
    await bot.sendVideo(
      chatId,
      fs.createReadStream(file),
      {
        caption: withPromo(`🎬 ${escHtml(meta.title)}\n📺 ${height}p`, 'video'),
        parse_mode: 'HTML',
        supports_streaming: true,
        reply_markup: mainKeyboardFor(chatId).reply_markup,
      },
      { filename: `${name} - ${height}p.mp4` }
    );
    addUsage(chatId, 'youtube', `${meta.title}\n${meta.url} — ${height}p`);
  } catch (e) {
    console.error('YouTube video xato:', e.message);
    const reason = /davomiyligi|qism hajmi/i.test(e.message || '')
      ? 'Videoni qismlarga bo\'lib bo\'lmadi. Boshqa sifatni tanlab ko\'ring.'
      : 'Videoni yuklab bo\'lmadi. Boshqa sifatni tanlab ko\'ring yoki keyinroq urinib ko\'ring.';
    if (status) {
      await bot
        .editMessageText(`❌ ${reason}`, { chat_id: chatId, message_id: status.message_id })
        .catch(() => bot.sendMessage(chatId, `❌ ${reason}`).catch(() => {}));
    } else {
      await bot.sendMessage(chatId, `❌ ${reason}`).catch(() => {});
    }
  } finally {
    fs.rm(outDir, { recursive: true, force: true }, () => {});
    activeDownloads.delete(key);
  }
}

function convertToMp3(src, dest) {
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      ['-y', '-i', src, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', dest],
      { timeout: 180000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message || '').trim().slice(-300)));
        else resolve(dest);
      }
    );
  });
}

// «🎵 Video musiqasi» bosilganda: videodan musiqani ajratib, video nomi bilan yuboradi
async function downloadYtAudio(chatId, metaOrId) {
  const meta = typeof metaOrId === 'string' ? await getYtMeta(metaOrId) : metaOrId;
  const id = meta.id;
  const key = `yta:${chatId}:${id}`;
  if (activeDownloads.has(key)) return;
  activeDownloads.add(key);
  const status = await bot
    .sendMessage(chatId, `⏳ ${meta.title} musiqasi ajratib olinmoqda...`.slice(0, 200))
    .catch(() => null);
  let outDir = null;
  let bigDir = null;
  try {
    const item = {
      id,
      url: meta.url,
      title: meta.title,
      uploader: meta.uploader || '',
      duration: meta.duration || 0,
      source: 'youtube',
    };
    let fullPath = cachePathFor(item) || (await ensureAudio(item, true, true));
    if (fullPath.includes('musbig-')) bigDir = path.dirname(fullPath);
    let ext = path.extname(fullPath).slice(1).toLowerCase();
    if (ext !== 'mp3' && ext !== 'm4a') {
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yta-'));
      const conv = path.join(outDir, 'audio.mp3');
      try {
        await convertToMp3(fullPath, conv);
        fullPath = conv;
        ext = 'mp3';
      } catch (e) {
        console.error('MP3 ga o\'girish xato:', e.message);
      }
    }
    const stat = fs.statSync(fullPath);
    if (stat.size > TG_UPLOAD_LIMIT) {
      console.log('YouTube musiqa katta:', `${(stat.size / 1048576).toFixed(1)} MB, qismlarga bo'lamiz`);
      const parts = await sendAudioInParts(chatId, fullPath, meta, ext, status);
      addUsage(
        chatId,
        'youtube_music',
        `${meta.title}${meta.uploader ? ' — ' + meta.uploader : ''}\n${meta.url} (${parts} qism)`
      );
      return;
    }
    if (status) await bot.deleteMessage(chatId, status.message_id).catch(() => {});
    const name = safeFileName(meta.title, 60);
    if (ext === 'mp3' || ext === 'm4a') {
      await bot.sendAudio(
        chatId,
        fs.createReadStream(fullPath),
        {
          title: meta.title.slice(0, 64),
          performer: (meta.uploader || '').slice(0, 64),
          duration: Math.round(meta.duration || 0),
          caption: withPromo('', 'musiqa'),
          parse_mode: 'HTML',
          reply_markup: mainKeyboardFor(chatId).reply_markup,
        },
        { filename: `${name}.${ext}`, contentType: ext === 'mp3' ? 'audio/mpeg' : 'audio/mp4' }
      );
    } else {
      await bot.sendDocument(
        chatId,
        fs.createReadStream(fullPath),
        { caption: withPromo('', 'musiqa'), parse_mode: 'HTML', reply_markup: mainKeyboardFor(chatId).reply_markup },
        { filename: `${name}.${ext || 'mp3'}` }
      );
    }
    addUsage(chatId, 'youtube_music', `${meta.title}${meta.uploader ? ' — ' + meta.uploader : ''}\n${meta.url}`);
  } catch (e) {
    console.error('YouTube musiqa xato:', e.message);
    const reason = /davomiyligi|qism hajmi/i.test(e.message || '')
      ? 'Musiqani qismlarga bo\'lib bo\'lmadi. Keyinroq qayta urinib ko\'ring.'
      : 'Musiqani ajratib bo\'lmadi. Keyinroq qayta urinib ko\'ring.';
    if (status) {
      await bot
        .editMessageText(`❌ ${reason}`, { chat_id: chatId, message_id: status.message_id })
        .catch(() => bot.sendMessage(chatId, `❌ ${reason}`).catch(() => {}));
    } else {
      await bot.sendMessage(chatId, `❌ ${reason}`).catch(() => {});
    }
  } finally {
    if (outDir) fs.rm(outDir, { recursive: true, force: true }, () => {});
    if (bigDir) fs.rm(bigDir, { recursive: true, force: true }, () => {});
    activeDownloads.delete(key);
  }
}

// ---------- Musiqa qidirish (SoundCloud) ----------
const MUSIC_PAGE_SIZE = 10;
const MAX_SEARCHES = 100;
const searches = new Map(); // id -> { chatId, query, items }
let searchSeq = 0;

function formatDuration(sec) {
  sec = Math.round(Number(sec) || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? h + ':' : ''}${mm}:${String(s).padStart(2, '0')}`;
}

const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const STOP_WORDS = new Set([
  'official', 'music', 'video', 'audio', 'lyrics', 'lyric', 'remix', 'version', 'mood', 'clip',
  'hd', '4k', 'ft', 'feat', 'featuring', 'the', 'a', 'an', 'and', 'of', 'in', 'on', 'to', 'for',
  'by', 'x', 'with', 'vs', 'premiere', 'visualizer', 'karaoke', 'live',
]);

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[’'`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function textTokens(s) {
  return normText(s).split(' ').filter((w) => w && !STOP_WORDS.has(w));
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

// Natija nomi so'rov so'zlariga qanchalik mos kelishini baholaydi
function titleScore(item, wantTokens) {
  const hay = ' ' + normText(`${item.title || ''} ${item.uploader || ''}`) + ' ';
  let score = 0;
  for (const t of wantTokens) {
    if (!t) continue;
    if (hay.includes(' ' + t + ' ')) score += 2;
    else if (hay.includes(t)) score += 1;
  }
  return score;
}

// "Doxxim - Nafs (Official Music Video)" -> "Doxxim - Nafs"
function cleanSongQuery(title) {
  let t = String(title || '').replace(/[\(\[\{][^\)\]\}]*[\)\]\}]/g, ' ');
  t = t.replace(/\b(official|music|video|audio|lyrics?|remix|mood|version|hd|4k|visualizer|premiere|karaoke)\b/gi, ' ');
  t = t.replace(/[|/\\–—]+/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

// ---------- YouTube qidiruv ----------
function parseDurationText(t) {
  const p = String(t || '').split(':').map(Number);
  if (!p.length || p.some((n) => !Number.isFinite(n))) return 0;
  return p.reduce((a, n) => a * 60 + n, 0);
}

// Tez qidiruv: YouTube ichki (Innertube) API orqali, yt-dlp ishga tushirilmaydi (~1 s)
async function searchYouTubeFast(query) {
  const res = await fetch(
    'https://www.youtube.com/youtubei/v1/search?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8&prettyPrint=false',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': WEB_UA },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion: '2.20240101.00.00', hl: 'en', gl: 'US' } },
        query,
      }),
      signal: AbortSignal.timeout(8000),
    }
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const items = [];
  const seen = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    const v = o.videoRenderer;
    if (v && v.videoId && v.title) {
      const title = (v.title.runs || []).map((r) => r.text).join('') || v.title.simpleText || '';
      if (title && !seen.has(v.videoId)) {
        seen.add(v.videoId);
        items.push({
          id: v.videoId,
          title,
          duration: parseDurationText(v.lengthText && v.lengthText.simpleText),
          url: `https://www.youtube.com/watch?v=${v.videoId}`,
          uploader: (v.ownerText && v.ownerText.runs && v.ownerText.runs[0] && v.ownerText.runs[0].text) || '',
          source: 'youtube',
        });
      }
    }
    for (const k in o) walk(o[k]);
  };
  walk(data);
  return items;
}

function searchYouTubeYtDlp(query, limit = 30) {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP,
      ['--flat-playlist', '--dump-json', '--no-warnings', `ytsearch${limit}:${query}`],
      { timeout: 20000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          reject(new Error((stderr || err.message || '').trim().slice(-300)));
          return;
        }
        const items = [];
        for (const line of String(stdout || '').split('\n')) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            if (j.id && j.title) {
              items.push({
                id: j.id,
                title: j.title,
                duration: j.duration || 0,
                url: `https://www.youtube.com/watch?v=${j.id}`,
                uploader: j.channel || j.uploader || '',
                source: 'youtube',
              });
            }
          } catch {}
        }
        resolve(items);
      }
    );
  });
}

async function searchYouTube(query, limit = 30) {
  try {
    const fast = await searchYouTubeFast(query);
    if (fast.length) return fast.slice(0, limit);
  } catch (e) {
    console.error('Tez qidiruv ishlamadi:', e.message);
  }
  return searchYouTubeYtDlp(query, limit);
}

// ---------- Proxy puli (YouTube bloklagan IP uchun) ----------
const PROXY_CACHE_FILE = path.join(__dirname, 'proxy-cache.json');
const PROXY_TEST_VIDEO = 'alTm2bKSPtQ';
const PROXY_CACHE_TTL = 5 * 60 * 1000; // 5 daqiqa
const PROXY_FRESH_MS = 60 * 1000; // 60 soniyadan yangi proxy ishonchli hisoblanadi

const proxyPool = {
  working: [], // { proxy, ts, ms } - tezlik bo'yicha saralangan
  loaded: false,
  candidates: [],
  cursor: 0,
  lastListsFetch: 0,
  directBlocked: true, // YouTube server IP'ini bloklagan
};

function loadProxyCache() {
  if (proxyPool.loaded) return;
  proxyPool.loaded = true;
  try {
    const arr = JSON.parse(fs.readFileSync(PROXY_CACHE_FILE, 'utf8'));
    const now = Date.now();
    if (Array.isArray(arr)) {
      proxyPool.working = arr
        .filter((x) => x && typeof x.proxy === 'string' && now - (x.ts || 0) < PROXY_CACHE_TTL)
        .map((x) => ({ proxy: x.proxy, ts: x.ts || 0, ms: x.ms || 9999 }))
        .sort((a, b) => a.ms - b.ms);
    }
  } catch {}
}

function saveProxyCache() {
  try {
    const now = Date.now();
    fs.writeFileSync(
      PROXY_CACHE_FILE,
      JSON.stringify(proxyPool.working.map((w) => ({ proxy: w.proxy, ts: w.ts || now, ms: w.ms || 0 })))
    );
  } catch {}
}

// Ro'yxatni bir vaqtda ko'pi bilan `limit` ta ish bilan qayta ishlaydi
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

// Ishlaydigan proxyni tekshiradi, javob vaqtini (ms) qaytaradi, ishlamasa 0
function testProxy(proxy) {
  return new Promise((resolve) => {
    const out = path.join(os.tmpdir(), `pxt-${process.pid}-${Math.random().toString(36).slice(2)}.html`);
    const start = Date.now();
    execFile(
      'curl',
      ['-s', '--proxy', proxy, '--max-time', '5', '-A', WEB_UA, '-o', out, `https://www.youtube.com/watch?v=${PROXY_TEST_VIDEO}`],
      { timeout: 7000 },
      () => {
        let ok = false;
        try {
          const txt = fs.readFileSync(out, 'utf8');
          ok = txt.includes('adaptiveFormats') && txt.includes('"playabilityStatus":{"status":"OK"');
        } catch {}
        fs.rm(out, { force: true }, () => {});
        resolve(ok ? Date.now() - start : 0);
      }
    );
  });
}

// Proxy haqiqatan YouTube audio faylini yuklab bera olishini tekshiradi (kichik bo'lak yuklab ko'radi), ms qaytaradi
function testProxyDownload(proxy) {
  return new Promise((resolve) => {
    const binFile = path.join(os.tmpdir(), `pxb-${process.pid}-${Math.random().toString(36).slice(2)}.bin`);
    const args = [
      '--no-playlist',
      '--no-warnings',
      '-f', '140/bestaudio[ext=m4a]/bestaudio',
      '-g',
      '--socket-timeout', '6',
      '--retries', '1',
      '--proxy', proxy,
      `https://www.youtube.com/watch?v=${PROXY_TEST_VIDEO}`,
    ];
    execFile(YTDLP, args, { timeout: 14000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const u = String(stdout || '')
        .split('\n')
        .map((s) => s.trim())
        .find((s) => /^https?:\/\//.test(s));
      if (!u) {
        fs.rm(binFile, { force: true }, () => {});
        resolve(0);
        return;
      }
      const start = Date.now();
      execFile(
        'curl',
        ['-s', '--proxy', proxy, '--max-time', '10', '-r', '0-262143', '-o', binFile, '-w', '%{http_code} %{size_download}', u],
        { timeout: 12000 },
        (e2, out2) => {
          let ok = false;
          try {
            const [code, size] = String(out2 || '').trim().split(/\s+/).map(Number);
            ok = (code === 206 || code === 200) && size > 200000;
          } catch {}
          fs.rm(binFile, { force: true }, () => {});
          resolve(ok ? Date.now() - start : 0);
        }
      );
    });
  });
}

async function fetchProxyCandidates() {
  const lists = [
    'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text&timeout=3000',
    'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
    'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
    'https://www.proxy-list.download/api/v1/get?type=http',
    'https://proxylist.geonode.com/api/proxy-list?limit=100&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps',
    'https://proxylist.geonode.com/api/proxy-list?limit=100&page=2&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps',
    'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
    'https://openproxylist.xyz/http.txt',
    'https://api.proxyscrape.com/v2/?request=getproxies&protocol=http&timeout=5000&country=all&simplified=true',
  ];
  const cand = new Set();
  const addHostPort = (s) => {
    const t = String(s || '').trim();
    if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(t)) cand.add('http://' + t);
    else if (/^https?:\/\/\d{1,3}(\.\d{1,3}){3}:\d+$/.test(t)) cand.add(t);
  };
  await Promise.all(
    lists.map(async (u) => {
      try {
        const r = await fetch(u, { signal: AbortSignal.timeout(10000) });
        const t = await r.text();
        if (t.trim().startsWith('[') || t.trim().startsWith('{')) {
          try {
            const j = JSON.parse(t);
            const rows = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : [];
            for (const row of rows) {
              const px = row.proxy || (row.ip && row.port ? `${row.ip}:${row.port}` : null);
              if (px) addHostPort(px);
            }
            return;
          } catch {}
        }
        for (const rawLine of t.split(/\r?\n/)) {
          addHostPort(rawLine);
          const first = rawLine.split('|')[0];
          if (first !== rawLine) addHostPort(first);
        }
      } catch {}
    })
  );
  const arr = [...cand];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Fonda doim ishlaydi: eski proxylarni tekshiradi, yangilarini topadi va tezligi bo'yicha saralaydi
async function proxyKeeperLoop() {
  for (;;) {
    try {
      const now = Date.now();
      if (!proxyPool.candidates.length || now - proxyPool.lastListsFetch > 10 * 60 * 1000 || proxyPool.cursor >= proxyPool.candidates.length) {
        const list = await fetchProxyCandidates();
        if (list.length) {
          proxyPool.candidates = list;
          proxyPool.cursor = 0;
        }
        proxyPool.lastListsFetch = now;
      }
      // Avval eski ishlaydigan proxylarni qayta tekshiramiz, keyin yangi nomzodlarni
      const queue = proxyPool.working.filter((w) => now - w.ts > 30000).map((w) => w.proxy);
      const inQueue = new Set(queue);
      while (queue.length < 6 && proxyPool.cursor < proxyPool.candidates.length) {
        const c = proxyPool.candidates[proxyPool.cursor++];
        if (inQueue.has(c)) continue;
        if (proxyPool.working.some((w) => w.proxy === c && now - w.ts <= 15000)) continue;
        inQueue.add(c);
        queue.push(c);
      }
      if (!queue.length) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      // Ishlab turgan proxylarni to'g'ridan-to'g'ri yuklab ko'rish bilan tekshiramiz,
      // yangi nomzodlarni avval sahifa orqali, keyin yuklab ko'rish orqali tekshiramiz
      const workingNow = new Set(proxyPool.working.map((w) => w.proxy));
      const pageCands = queue.filter((px) => !workingNow.has(px));
      const knownOnes = queue.filter((px) => workingNow.has(px));
      const [pageRes, knownRes] = await Promise.all([
        mapLimit(pageCands, 3, async (px) => ({ px, ms: await testProxy(px) })),
        mapLimit(knownOnes, 1, async (px) => ({ px, ms: await testProxyDownload(px) })),
      ]);
      const okMap = new Map();
      for (const r of pageRes) if (r.ms > 0) okMap.set(r.px, r.ms);
      // Sahifa testidan o'tgan nomzodlarni haqiqiy yuklash bilan tasdiqlaymiz
      const candOk = [...okMap.keys()];
      const candDl = await mapLimit(candOk, 1, async (px) => ({ px, ms: await testProxyDownload(px) }));
      okMap.clear();
      for (const r of knownRes) if (r.ms > 0) okMap.set(r.px, r.ms);
      for (const r of candDl) if (r.ms > 0) okMap.set(r.px, r.ms);
      const testedNow = Date.now();
      const kept = proxyPool.working
        .filter((w) => {
          if (!inQueue.has(w.proxy)) return true;
          return okMap.has(w.proxy);
        })
        .map((w) => (okMap.has(w.proxy) ? { proxy: w.proxy, ts: testedNow, ms: okMap.get(w.proxy) } : w));
      for (const [px, ms] of okMap) {
        if (!kept.some((w) => w.proxy === px)) kept.push({ proxy: px, ts: testedNow, ms });
      }
      kept.sort((a, b) => a.ms - b.ms);
      const before = JSON.stringify(proxyPool.working.map((w) => w.proxy));
      proxyPool.working = kept.slice(0, 12);
      const after = JSON.stringify(proxyPool.working.map((w) => w.proxy));
      if (okMap.size > 0 || before !== after) saveProxyCache();
      if (okMap.size > 0) {
        console.log('Proxy yangilandi:', proxyPool.working.length, 'ta ishlaydi, eng tez:', proxyPool.working[0].ms + 'ms');
      }
      if (okMap.size === 0 && before !== after) {
        console.log('Proxy tekshiruvdan o\'tmadi, qoldi:', proxyPool.working.length);
      }
    } catch (e) {
      console.error('Proxy keeper xato:', e.message);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

// Yangi proxylarni qaytaradi; hozir bo'lmasa, fon qidiruvi topgunicha kutadi
async function ensureFreshProxies(min = 1, waitMs = 12000) {
  loadProxyCache();
  const fresh = () => proxyPool.working.filter((w) => Date.now() - w.ts < PROXY_FRESH_MS).map((w) => w.proxy);
  if (fresh().length >= min) return fresh();
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    await new Promise((r) => setTimeout(r, 300));
    if (fresh().length >= min) return fresh();
  }
  return fresh();
}

function markProxyFailed(proxy) {
  proxyPool.working = proxyPool.working.filter((w) => w.proxy !== proxy);
  saveProxyCache();
}

function runYtDlpDownload(url, destPattern, proxy, timeoutMs) {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--js-runtimes', 'node',
    '--force-ipv4',
    '--socket-timeout', '15',
    '--retries', '3',
    ...ytCookieArgs(),
    '-f', 'bestaudio[ext=m4a]/bestaudio/best',
    ...(proxy ? ['--proxy', proxy] : []),
    '-o', destPattern,
    url,
  ];
  let child;
  const promise = new Promise((resolve) => {
    child = execFile(YTDLP, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, err: `${stderr || ''} ${stdout || ''} ${err.message || ''}`.trim().slice(-400) });
      } else {
        resolve({ ok: true });
      }
    });
  });
  promise.child = child;
  return promise;
}

function findAudioFile(dir) {
  try {
    const files = fs.readdirSync(dir).filter((f) => !f.endsWith('.part') && f.startsWith('audio.'));
    return files[0] ? path.join(dir, files[0]) : null;
  } catch {
    return null;
  }
}

// Tez usul: yt-dlp'ni bir nechta YouTube mijozi bilan parallel ishga tushirib,
// qaysi biri audio faylni birinchi yuklasa — o'shani olamiz (odatda 3-7 soniya).
const YT_FAST_CLIENTS = ['default', 'android_vr', 'ios', 'tv', 'web_safari', 'mweb'];
let ytWorkingClients = null; // startup tekshiruvidan keyin ishlagan mijozlar

function runYtDlpWithClient(url, destPattern, client, timeoutMs) {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--js-runtimes', 'node',
    '--force-ipv4',
    '--socket-timeout', '7',
    '--retries', '0',
    ...ytCookieArgs(),
    ...(client && client !== 'default' ? ['--extractor-args', `youtube:player_client=${client}`] : []),
    '-f', 'bestaudio/best',
    '-o', destPattern,
    url,
  ];
  let child;
  const promise = new Promise((resolve) => {
    child = execFile(YTDLP, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const errText = `${String(stderr || '').trim()} ${err.code === 'ENOENT' ? 'ENOENT' : ''} ${!stderr ? String(err.message || '') : ''}`.trim();
        resolve({ ok: false, err: errText.slice(-300) });
      } else resolve({ ok: true });
    });
  });
  promise.child = child;
  return promise;
}

async function downloadYouTubeFast(videoUrl, outDir, timeoutMs = 9500) {
  const clients = ytWorkingClients && ytWorkingClients.length ? ytWorkingClients : YT_FAST_CLIENTS;
  const attempts = clients.map((c, i) => {
    const dir = path.join(outDir, `c${i}`);
    fs.mkdirSync(dir, { recursive: true });
    const p = runYtDlpWithClient(videoUrl, path.join(dir, 'audio.%(ext)s'), c, timeoutMs);
    p.catch(() => {});
    return { c, p, dir };
  });
  let winner;
  try {
    winner = await Promise.any(
      attempts.map((a) =>
        a.p.then((res) => {
          const f = res.ok ? findAudioFile(a.dir) : null;
          if (!f) throw new Error(`${a.c}: ${String(res.err || 'fail').replace(/\s+/g, ' ').slice(-120)}`);
          return { ...a, file: f };
        })
      )
    );
  } catch (e) {
    const errs = (e && e.errors ? e.errors : []).map((x) => x && x.message).join(' | ');
    console.error('Tez yuklash ishlamadi:', errs.slice(0, 300));
    throw new Error('yuklab bo\'lmadi');
  }
  for (const a of attempts) {
    if (a !== winner) {
      try { a.p.child && a.p.child.kill('SIGKILL'); } catch {}
    }
  }
  console.log('YouTube tez yuklandi:', winner.c);
  return winner.file;
}

// Tezkor usul: YouTube Innertube player API orqali audio havolasini to'g'ridan-to'g'ri olamiz.
// VISIONOS (Apple Vision Pro) mijozi imzolangan to'g'ridan-to'g'ri audio havola beradi —
// na n-challenge, na JS kerak. ANDROID_VR — zaxira mijoz.
const YT_DIRECT_CLIENTS = [
  {
    name: 'VISIONOS',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    headerName: '101',
    headerVersion: '1.02',
    client: {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.5.23O471',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'ANDROID_VR',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    headerName: '28',
    headerVersion: '1.65.10',
    client: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.65.10',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      androidSdkVersion: 32,
      osName: 'Android',
      osVersion: '12L',
      hl: 'en',
      gl: 'US',
    },
  },
];

let ytDirectVisitor = null; // VISIONOS uchun visitorData (YouTube beradi)

async function fetchYtVisitor(prof, timeoutMs) {
  const r = await fetch('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': prof.ua,
      'x-youtube-client-name': prof.headerName,
      'x-youtube-client-version': prof.headerVersion,
      'x-goog-api-format-version': '2',
    },
    body: JSON.stringify({ context: { client: { ...prof.client } } }),
    signal: AbortSignal.timeout(Math.min(3000, timeoutMs)),
  });
  if (!r.ok) return null;
  const j = await r.json();
  return (j && j.responseContext && j.responseContext.visitorData) || null;
}

async function downloadYouTubeDirect(videoId, outDir, timeoutMs = 9000) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) throw new Error('video id xato');
  const started = Date.now();
  fs.mkdirSync(outDir, { recursive: true });
  const errors = [];
  for (const prof of YT_DIRECT_CLIENTS) {
    if (Date.now() - started > timeoutMs - 1200) break;
    let visitor = ytDirectVisitor;
    if (!visitor) {
      visitor = await fetchYtVisitor(prof, Math.max(1000, timeoutMs - (Date.now() - started))).catch(() => null);
      if (visitor) ytDirectVisitor = visitor;
    }
    let pick = null;
    for (let attempt = 0; attempt < 2 && !pick; attempt++) {
      const remain = Math.max(1500, timeoutMs - (Date.now() - started));
      let r;
      try {
        r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': prof.ua,
            'x-youtube-client-name': prof.headerName,
            'x-youtube-client-version': prof.headerVersion,
            'x-goog-api-format-version': '2',
            origin: 'https://youtube.com',
            ...(visitor ? { 'x-goog-visitor-id': visitor } : {}),
          },
          body: JSON.stringify({
            context: { client: { ...prof.client, ...(visitor ? { visitorData: visitor } : {}) } },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
            playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
          }),
          signal: AbortSignal.timeout(Math.min(4500, remain)),
        });
      } catch (e) {
        errors.push(`${prof.name}: ${e.message}`);
        break;
      }
      if (!r.ok) {
        errors.push(`${prof.name}: player ${r.status}`);
        break;
      }
      const j = await r.json();
      const st = j && j.playabilityStatus && j.playabilityStatus.status;
      const all = [...((j.streamingData && j.streamingData.formats) || []), ...((j.streamingData && j.streamingData.adaptiveFormats) || [])];
      const audio = all
        .filter((f) => f && f.url && /^audio\//.test(f.mimeType || '') && !/[?&]n=/.test(f.url))
        .sort((a, b) => {
          const am = /mp4a/i.test(a.mimeType || '') ? 1 : 0;
          const bm = /mp4a/i.test(b.mimeType || '') ? 1 : 0;
          if (am !== bm) return bm - am;
          return (b.bitrate || 0) - (a.bitrate || 0);
        });
      if (st && st !== 'OK') {
        errors.push(`${prof.name}: ${st}`);
        // Bot tekshiruvi bo'lsa, YouTube bergan yangi visitor bilan yana bir marta so'raymiz
        const nextVisitor = j && j.responseContext && j.responseContext.visitorData;
        if (/LOGIN_REQUIRED|UNPLAYABLE|ERROR/.test(st) && nextVisitor && nextVisitor !== visitor) {
          visitor = nextVisitor;
          ytDirectVisitor = nextVisitor;
          continue;
        }
        break;
      }
      if (!audio.length) {
        errors.push(`${prof.name}: audio format yo'q`);
        break;
      }
      pick = audio[0];
    }
    if (!pick) continue;
    try {
      const remain = Math.max(1500, timeoutMs - (Date.now() - started));
      const rr = await fetch(pick.url, { headers: { range: 'bytes=0-' }, signal: AbortSignal.timeout(remain) });
      if (!rr.ok) throw new Error(`stream ${rr.status}`);
      const buf = Buffer.from(await rr.arrayBuffer());
      if (buf.length < 1000) throw new Error('stream bo\'sh');
      const ext = /mp4/i.test(pick.mimeType || '') ? 'm4a' : 'webm';
      const file = path.join(outDir, `audio.${ext}`);
      fs.writeFileSync(file, buf);
      console.log('YouTube API yukladi:', videoId, prof.name, buf.length, `${Date.now() - started}ms`);
      return file;
    } catch (e) {
      errors.push(`${prof.name}: ${e.message}`);
    }
  }
  throw new Error(errors.join(' | ').slice(0, 250) || 'yuklab bo\'lmadi');
}

// Cookie bilan YouTube WEB player API: ba'zi qo'shiqlar (musiqa videolar) cookiesiz
// "Sign in to confirm you're not a bot" deb bloklanadi. Cookie + SAPISIDHASH bilan
// WEB mijozi ruxsat beradi va HLS havolasini qaytaradi.
const YT_WEB_CLIENT = { clientName: 'WEB', clientVersion: '2.20241202.07.00', hl: 'en', gl: 'US' };
const YT_SAFARI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

function ytCookieJar() {
  if (!hasYtCookies()) return null;
  try {
    const txt = fs.readFileSync(YT_COOKIES_FILE, 'utf8');
    const jar = {};
    for (const line of txt.split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const p = line.split('\t');
      if (p.length >= 7) jar[p[5]] = p[6];
    }
    return jar.SAPISID ? jar : null;
  } catch {
    return null;
  }
}

function ytWebAuthHeaders(jar) {
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const ts = Math.floor(Date.now() / 1000);
  const sha1 = createHash('sha1').update(`${ts} ${jar.SAPISID} https://www.youtube.com`).digest('hex');
  return {
    'content-type': 'application/json',
    cookie,
    authorization: `SAPISIDHASH ${ts}_${sha1}`,
    'x-origin': 'https://www.youtube.com',
    'user-agent': YT_SAFARI_UA,
  };
}

function remuxToM4a(tsFile, outFile, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', tsFile, '-vn', '-c:a', 'copy', '-movflags', '+faststart', outFile],
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error('ffmpeg: ' + String(stderr || err.message || '').trim().slice(-200)));
        else resolve(outFile);
      }
    );
  });
}

async function downloadYouTubeAuthHls(videoId, outDir, timeoutMs = 10000) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) throw new Error('video id xato');
  const jar = ytCookieJar();
  if (!jar) throw new Error('cookies yo\'q');
  const started = Date.now();
  const remain = () => Math.max(1500, timeoutMs - (Date.now() - started));
  const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: ytWebAuthHeaders(jar),
    body: JSON.stringify({
      context: { client: YT_WEB_CLIENT },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
    signal: AbortSignal.timeout(Math.min(4500, remain())),
  });
  if (!r.ok) throw new Error(`auth player ${r.status}`);
  const j = await r.json();
  const st = j && j.playabilityStatus && j.playabilityStatus.status;
  if (st && st !== 'OK') throw new Error(`auth player ${st}`);
  const manifest = j.streamingData && j.streamingData.hlsManifestUrl;
  if (!manifest) throw new Error('hls yo\'q');
  const ua = { 'user-agent': YT_SAFARI_UA };
  const mr = await fetch(manifest, { headers: ua, signal: AbortSignal.timeout(Math.min(4000, remain())) });
  if (!mr.ok) throw new Error(`hls manifest ${mr.status}`);
  const mt = await mr.text();
  const lines = mt.split(/\r?\n/);
  let pick = null;
  let fallback = null;
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const u = (lines[i + 1] || '').trim();
    if (!/^https?:/.test(u)) continue;
    if (!fallback) fallback = u;
    if (/itag\/93\//.test(u)) { pick = u; break; } // audio 140 (128 kbps)
  }
  pick = pick || fallback;
  if (!pick) throw new Error('hls variant yo\'q');
  const vr = await fetch(pick, { headers: ua, signal: AbortSignal.timeout(Math.min(4000, remain())) });
  if (!vr.ok) throw new Error(`hls variant ${vr.status}`);
  const vt = await vr.text();
  const segUrls = vt.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:/.test(s));
  if (!segUrls.length) throw new Error('hls segment yo\'q');
  const base = pick.replace(/\/[^/]*$/, '/');
  const bufs = await Promise.all(
    segUrls.map(async (s) => {
      const u = s.startsWith('http') ? s : base + s;
      const sr = await fetch(u, { headers: ua, redirect: 'follow', signal: AbortSignal.timeout(remain()) });
      if (!sr.ok) throw new Error(`seg ${sr.status}`);
      return Buffer.from(await sr.arrayBuffer());
    })
  );
  const all = Buffer.concat(bufs);
  if (all.length < 5000) throw new Error('hls bo\'sh');
  fs.mkdirSync(outDir, { recursive: true });
  const tsFile = path.join(outDir, 'audio.ts');
  fs.writeFileSync(tsFile, all);
  if (Date.now() - started > timeoutMs) throw new Error('hls timeout');
  const outFile = path.join(outDir, 'audio.m4a');
  await remuxToM4a(tsFile, outFile, remain());
  fs.rmSync(tsFile, { force: true });
  console.log('YouTube auth HLS yukladi:', videoId, all.length, `${Date.now() - started}ms`);
  return outFile;
}

// Cookie bilan yt-dlp: tv_downgraded (login bilan ishlaydigan TV mijoz) audio yuklaydi.
// Render'ning sekin protsessorida JS challenge bir necha o'n soniya olishi mumkin.
async function downloadYouTubeAuthYtdlp(videoId, outDir, timeoutMs = 150000) {
  fs.mkdirSync(outDir, { recursive: true });
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--js-runtimes', 'node',
    '--force-ipv4',
    '--socket-timeout', '15',
    '--retries', '0',
    ...ytCookieArgs(),
    '--extractor-args', 'youtube:player_client=tv_downgraded;player_skip=webpage',
    '-f', '140/18/bestaudio/best',
    '-o', path.join(outDir, 'audio.%(ext)s'),
    `https://www.youtube.com/watch?v=${videoId}`,
  ];
  const started = Date.now();
  await new Promise((resolve, reject) => {
    execFile(YTDLP, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || '').trim().replace(/\s+/g, ' ').slice(-200)));
      else resolve();
    });
  });
  const f = findAudioFile(outDir);
  if (!f) throw new Error('audio fayl yo\'q');
  console.log('YouTube auth yt-dlp yukladi:', videoId, `${Date.now() - started}ms`);
  return f;
}

// SoundCloud'dan xuddi shu qo'shiqni topib yuklash (proxysiz, tez ishlaydi)
async function downloadFromSoundCloud(title, outDir) {
  const scItems = await searchSoundCloud(cleanSongQuery(title) || title, 5).catch(() => []);
  const want = textTokens(title);
  const best = scItems
    .map((x) => ({ x, s: titleScore(x, want) }))
    .sort((a, b) => b.s - a.s)[0];
  if (!best || best.s <= 0) throw new Error('SoundCloud topilmadi');
  fs.mkdirSync(outDir, { recursive: true });
  const res = await runYtDlpDownload(best.x.url, path.join(outDir, 'audio.%(ext)s'), null, 25000);
  const f = res.ok ? findAudioFile(outDir) : null;
  if (!f) throw new Error('SoundCloud yuklanmadi');
  return f;
}

// Berilgan havolani (masalan SoundCloud) to'g'ridan-to'g'ri yt-dlp bilan yuklaydi
async function downloadFromUrlDirect(url, outDir, timeoutMs = 9000) {
  fs.mkdirSync(outDir, { recursive: true });
  const res = await runYtDlpDownload(url, path.join(outDir, 'audio.%(ext)s'), null, timeoutMs);
  const f = res.ok ? findAudioFile(outDir) : null;
  if (!f) throw new Error('yuklab bo\'lmadi');
  return f;
}

// Zaxira usul: proxylar orqali yt-dlp bilan yuklash
async function downloadViaProxies(videoUrl, outDir, allowLong = false) {
  if (proxyPool.directBlocked === undefined) proxyPool.directBlocked = true;
  const directDir = path.join(outDir, 'direct');
  fs.mkdirSync(directDir, { recursive: true });

  const cookies = hasYtCookies();
  if (cookies || !proxyPool.directBlocked) {
    const directTimeout = cookies ? (allowLong ? 20 * 60 * 1000 : 120000) : allowLong ? 20 * 60 * 1000 : 25000;
    const res = await runYtDlpDownload(videoUrl, path.join(directDir, 'audio.%(ext)s'), null, directTimeout);
    const f = res.ok ? findAudioFile(directDir) : null;
    if (f) {
      if (cookies) console.log('YouTube audio yuklandi: to\'g\'ridan-to\'g\'ri, cookies bilan');
      return f;
    }
    if (!cookies && /not a bot|Sign in to confirm/i.test(res.err || '')) {
      proxyPool.directBlocked = true;
      console.log('YouTube to\'g\'ridan-to\'g\'ri bloklangan, proxy ishlatamiz');
    }
    fs.rmSync(directDir, { recursive: true, force: true });
  }

  // Katta audio (uzun video musiqasi) uchun proxylarni birma-bir uzoq vaqt sinaymiz
  if (allowLong) {
    const longDeadline = Date.now() + 45 * 60 * 1000;
    let tries = 0;
    while (Date.now() < longDeadline && tries < 5) {
      const proxies = await ensureFreshProxies(1, 6000);
      if (!proxies.length) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      const proxy = proxies[0];
      const dir = path.join(outDir, `pl${Date.now()}_${tries}`);
      fs.mkdirSync(dir, { recursive: true });
      const timeout = Math.min(12 * 60 * 1000, Math.max(30000, longDeadline - Date.now()));
      const res = await runYtDlpDownload(videoUrl, path.join(dir, 'audio.%(ext)s'), proxy, timeout);
      const f = res.ok ? findAudioFile(dir) : null;
      if (f) return f;
      console.error('Audio proxy ishlamadi:', proxy, String(res.err || '').replace(/\s+/g, ' ').slice(-160));
      markProxyFailed(proxy);
      fs.rmSync(dir, { recursive: true, force: true });
      tries++;
    }
    throw new Error('YouTube yuklab bo\'lmadi');
  }

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
      const proxies = (await ensureFreshProxies(1, 5000)).slice(0, 6);
      if (!proxies.length) continue;
      const attempts = [];
      proxies.forEach((proxy, i) => {
        const dir = path.join(outDir, `p${Date.now()}_${i}`);
        fs.mkdirSync(dir, { recursive: true });
        const p = runYtDlpDownload(videoUrl, path.join(dir, 'audio.%(ext)s'), proxy, 15000);
        p.catch(() => {});
        attempts.push({ proxy, p, dir });
      });
      let winner;
      try {
        winner = await Promise.any(
          attempts.map((a) =>
            a.p.then((res) => {
              const f = res.ok ? findAudioFile(a.dir) : null;
              if (!f) throw Object.assign(new Error('fail'), { err: res.err });
              return { ...a, file: f };
            })
          )
        );
      } catch {}
      if (winner) {
        for (const a of attempts) {
          if (a !== winner) {
            try { a.p.child && a.p.child.kill('SIGKILL'); } catch {}
          }
        }
        console.log('YouTube yuklandi, proxy:', winner.proxy);
        return winner.file;
      }
      const results = await Promise.allSettled(attempts.map((a) => a.p));
      results.forEach((r, i) => {
        const reason = r.status === 'fulfilled' ? r.value.err : r.reason && r.reason.message;
        console.error('Proxy ishlamadi:', attempts[i].proxy, String(reason || '').replace(/\s+/g, ' ').slice(-160));
        markProxyFailed(attempts[i].proxy);
      });
  }
  throw new Error('YouTube yuklab bo\'lmadi');
}

// YouTube qidiruvidan qo'shiq nomlarini oladi (faqat nom ma'lumoti, yuklash uchun emas)
function youtubeTitles(query) {
  return new Promise((resolve) => {
    execFile(
      YTDLP,
      ['--flat-playlist', '--dump-json', '--no-warnings', `ytsearch8:${query}`],
      { timeout: 30000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => {
        if (err && !stdout) { resolve([]); return; }
        const out = [];
        for (const line of String(stdout || '').split('\n')) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            if (j.title) out.push({ title: j.title, duration: j.duration || 0 });
          } catch {}
        }
        resolve(out);
      }
    );
  });
}

// Qo'shiq matni (bir nechta so'z) bo'yicha qo'shiq nomi va ijrochisini topadi
async function lyricsSongHits(query) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12000);
    const res = await fetch('https://songsear.ch/q/' + encodeURIComponent(query), {
      headers: { 'User-Agent': WEB_UA },
      signal: ac.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const html = await res.text();
    // Faqat aniq mos kelgan natijalarni olamiz (fuzzy mosliklar noto'g'ri qo'shiq chiqaradi)
    if (/Nothing could be found with that exact search/i.test(html)) return [];
    const out = [];
    const re = /<div class="result[^"]*">[\s\S]*?<h2[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>[\s\S]*?<h3>[\s\S]*?<b>([\s\S]*?)<\/b>/g;
    let m;
    while ((m = re.exec(html)) && out.length < 5) {
      const title = decodeEntities(m[1].replace(/<[^>]+>/g, '')).trim();
      const artist = decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim();
      if (title && artist) out.push({ title, artist });
    }
    return out;
  } catch {
    return [];
  }
}

function searchSoundCloud(query, limit = 30) {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP,
      ['--flat-playlist', '--dump-json', '--no-warnings', `scsearch${limit}:${query}`],
      { timeout: 15000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          reject(new Error((stderr || err.message || '').trim().slice(-300)));
          return;
        }
        const items = [];
        for (const line of String(stdout || '').split('\n')) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            if (j.id && j.title && j.webpage_url) {
              items.push({
                title: j.title,
                duration: j.duration || 0,
                url: j.webpage_url,
                uploader: j.uploader || '',
              });
            }
          } catch {}
        }
        resolve(items);
      }
    );
  });
}

function musicPage(id, page) {
  const s = searches.get(id);
  if (!s) return null;
  const totalPages = Math.max(1, Math.ceil(s.items.length / MUSIC_PAGE_SIZE));
  page = Math.max(0, Math.min(page, totalPages - 1));
  s.page = page;
  const start = page * MUSIC_PAGE_SIZE;
  const slice = s.items.slice(start, start + MUSIC_PAGE_SIZE);
  const lines = slice.map((it, k) => `${start + k + 1}. ${it.source === 'soundcloud' ? '☁️ ' : ''}${it.title} — ${formatDuration(it.duration)}`);
  const text = `🔍 ${s.query}\n` + lines.join('\n');
  const rows = [];
  for (let i = 0; i < slice.length; i += 5) {
    rows.push(
      slice.slice(i, i + 5).map((it, j) => ({
        text: String(start + i + j + 1),
        callback_data: `ms:${id}:${start + i + j}`,
      }))
    );
  }
  rows.push([
    { text: '⬅️', callback_data: `mp:${id}:${page - 1}` },
    { text: '❌', callback_data: `mx:${id}` },
    { text: '➡️', callback_data: `mp:${id}:${page + 1}` },
  ]);
  return { text, reply_markup: { inline_keyboard: rows }, totalPages };
}

async function collectMusic(query) {
  const words = query.split(/\s+/).filter(Boolean);
  const wantTokens = textTokens(query);
  const directPromise = searchYouTube(query, 30).catch((e) => {
    console.error('YouTube qidiruv xato:', e.message);
    return [];
  });
  // 4 va undan ko'p so'z bo'lsa, qo'shiq matni (lyrics) sifatida ham izlaymiz
  const lyricsPromise = words.length >= 4 ? lyricsSongHits(query) : Promise.resolve([]);
  // SoundCloud ham parallel izlanadi: YouTube yuklab bo'lmasa, ☁️ belgili natijalar ishlaydi
  const scPromise = Promise.race([
    searchSoundCloud(cleanSongQuery(query) || query, 10).catch(() => []),
    new Promise((r) => setTimeout(() => r([]), 4500)),
  ]);
  const [direct, lyricHits, scRaw] = await Promise.all([directPromise, lyricsPromise, scPromise]);

  const items = direct.slice();
  for (const x of scRaw || []) {
    if (!x || !x.url) continue;
    items.push({
      id: 'sc' + createHash('md5').update(x.url).digest('hex'),
      title: x.title,
      duration: x.duration || 0,
      url: x.url,
      uploader: x.uploader || '',
      source: 'soundcloud',
    });
  }

  // Qo'shiq matni orqali topilgan nomlarni YouTube'dan izlaymiz
  if (lyricHits.length) {
    const queries = lyricHits.slice(0, 3).map((h) => `${h.artist} ${h.title}`);
    const found = await Promise.all(queries.map((q) => searchYouTube(q, 5).catch(() => [])));
    for (let i = 0; i < found.length; i++) {
      const cTokens = textTokens(queries[i]);
      for (const it of found[i]) {
        items.push({ ...it, _match: titleScore(it, cTokens) });
      }
    }
  }

  // Natija kam bo'lsa, qisqaroq so'rov bilan urinamiz
  if (items.length < 3 && words.length > 2) {
    const short = words.slice(0, 2).join(' ');
    const alt = await searchYouTube(short, 10).catch(() => []);
    items.push(...alt);
  }

  // Dublikatlarni olib tashlaymiz (video id bo'yicha)
  const seen = new Set();
  const merged = [];
  for (const it of items) {
    if (!it.id || seen.has(it.id)) continue;
    seen.add(it.id);
    merged.push(it);
  }

  // So'rovga mos keladiganlarini yuqoriga chiqaramiz
  const scored = merged.map((it, i) => {
    let score = titleScore(it, wantTokens) * 10 + (it._match || 0) * 14;
    const tNorm = normText(it.title);
    if (tNorm.includes(normText(query)) && normText(query).length > 2) score += 15;
    score -= i * 0.01;
    return { it, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.map((x) => x.it).slice(0, MAX_RESULTS);
}

const MAX_RESULTS = 30;

async function musicSearch(chatId, query) {
  const wait = await bot.sendMessage(chatId, `🔍 ${query} qidirilmoqda...`);
  try {
    const items = await collectMusic(query);
    if (!items.length) {
      await bot.editMessageText('Hech narsa topilmadi. Boshqa nom bilan yozib ko\'ring.', {
        chat_id: chatId,
        message_id: wait.message_id,
      }).catch(() => {});
      return;
    }
    const id = String(++searchSeq);
    searches.set(id, { chatId, query, items });
    if (searches.size > MAX_SEARCHES) {
      searches.delete(searches.keys().next().value);
    }
    addUsage(chatId, 'music_search', query);
    const p = musicPage(id, 0);
    await bot.editMessageText(p.text, {
      chat_id: chatId,
      message_id: wait.message_id,
      reply_markup: p.reply_markup,
    }).catch(() => {});
    // Ro'yxat chiqishi bilan eng yuqoridagi qo'shiqlarni fonda oldindan yuklab qo'yamiz
    prefetchItems(items.slice(0, 2));
  } catch (e) {
    console.error('Musiqa qidiruv xato:', e.message);
    await bot.editMessageText('Qidiruvda xatolik yuz berdi. Keyinroq qayta urinib ko\'ring.', {
      chat_id: chatId,
      message_id: wait.message_id,
    }).catch(() => {});
  }
}

const AUDIO_CACHE_DIR = path.join(__dirname, 'music-cache');
const AUDIO_CACHE_MAX_FILES = 400;

function cachePathFor(item) {
  if (!item || !item.id || !/^[A-Za-z0-9_-]{6,}$/.test(item.id)) return null;
  for (const ext of ['m4a', 'mp3', 'webm', 'opus', 'ogg']) {
    const p = path.join(AUDIO_CACHE_DIR, `${item.id}.${ext}`);
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

function saveToCache(item, src) {
  if (!item || !item.id || !/^[A-Za-z0-9_-]{6,}$/.test(item.id)) return;
  try {
    fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
    const ext = path.extname(src).slice(1).toLowerCase() || 'm4a';
    const dest = path.join(AUDIO_CACHE_DIR, `${item.id}.${ext}`);
    if (!fs.existsSync(dest)) fs.copyFileSync(src, dest);
    const files = fs.readdirSync(AUDIO_CACHE_DIR).map((f) => {
      const fp = path.join(AUDIO_CACHE_DIR, f);
      try { return { fp, t: fs.statSync(fp).mtimeMs }; } catch { return null; }
    }).filter(Boolean);
    if (files.length > AUDIO_CACHE_MAX_FILES) {
      files.sort((a, b) => a.t - b.t);
      for (const f of files.slice(0, files.length - AUDIO_CACHE_MAX_FILES)) fs.rm(f.fp, { force: true }, () => {});
    }
  } catch {}
}

const audioInflight = new Map();

// Audio faylni qaytaradi: keshda bo'lsa darhol, bo'lmasa yuklaydi (bir xil qo'shiq ikki marta yuklanmaydi)
async function ensureAudio(item, exact = false, allowLong = false) {
  const cached = cachePathFor(item);
  if (cached) return cached;
  const key = item.id && /^[A-Za-z0-9_-]{6,}$/.test(item.id) ? item.id : item.url;
  if (audioInflight.has(key)) return audioInflight.get(key);
  const p = (async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mus-'));
    try {
      const isSc = item.source === 'soundcloud' || /soundcloud\.com/i.test(item.url || '');
      const isYt = !isSc && (Boolean(item.id) || /youtube\.com|youtu\.be/i.test(item.url || ''));
      if (!isYt && !isSc) throw new Error('yuklab bo\'lmadi');
      // Usullar bir vaqtda boshlanadi, qaysi biri birinchi tayyorlasa — o'sha olinadi:
      // 1) yt-dlp to'g'ridan-to'g'ri, bir nechta YouTube mijozi bilan (3-9 s),
      // 2) SoundCloud (proxysiz), 3) proxylar orqali YouTube (kechiksa)
      const vid = isYt ? item.id || (String(item.url || '').match(/(?:v=|youtu\.be\/|shorts\/)([A-Za-z0-9_-]{11})/) || [])[1] : '';
      const directUsable = !(Array.isArray(ytWorkingClients) && ytWorkingClients.length === 0);
      const hasCookies = hasYtCookies();
      const fastRunners = isSc
        ? [downloadFromUrlDirect(item.url, path.join(outDir, 'scd'), 9000)]
        : vid
        ? [
            downloadYouTubeDirect(vid, path.join(outDir, 'api')),
            ...(directUsable && !hasCookies ? [downloadYouTubeFast(item.url, path.join(outDir, 'fast'))] : []),
            // Aniq videoning musiqasi kerak bo'lsa, boshqa qo'shiqqa o'xshash natijani olmaymiz
            ...(exact ? [] : [downloadFromSoundCloud(item.title, path.join(outDir, 'sc'))]),
            (async () => {
              await new Promise((r) => setTimeout(r, allowLong ? 9000 : 2500));
              return downloadViaProxies(item.url, path.join(outDir, 'px'), allowLong);
            })(),
          ]
        : exact
          ? []
          : [downloadFromSoundCloud(item.title, path.join(outDir, 'sc'))];
      if (!fastRunners.length) throw new Error('yuklab bo\'lmadi');
      for (const r of fastRunners) r.catch(() => {});
      let fullPath;
      const fastWaitMs = !exact && vid && hasCookies ? 1500 : allowLong ? 0 : 10000;
      try {
        // Tez usullar (to'g'ridan-to'g'ri API, SoundCloud) odatda 1-2 soniyada tugaydi.
        // Ular ishlamasa, cookie bilan yt-dlp ishonchli yuklaydi (sekinroq bo'lishi mumkin).
        const wait = fastWaitMs
          ? Promise.race([
              Promise.any(fastRunners),
              new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), fastWaitMs)),
            ])
          : Promise.any(fastRunners);
        fullPath = await wait;
      } catch (e) {
        const errs = (e && e.errors ? e.errors : []).map((x) => x && x.message).join(' | ');
        console.error('Tez usullar ishlamadi:', (errs || (e && e.message) || '').slice(0, 300));
        if (!vid || !hasCookies) throw new Error('yuklab bo\'lmadi');
        fullPath = await downloadYouTubeAuthYtdlp(vid, path.join(outDir, 'ayt'), allowLong ? 900000 : 150000);
      }
      const stat = fs.statSync(fullPath);
      console.log('Musiqa yuklandi:', item.id, path.basename(path.dirname(fullPath)));
      if (stat.size > TG_UPLOAD_LIMIT) {
        // Juda katta audio keshga saqlanmaydi: vaqtinchalik papkaga ko'chirib qaytaramiz
        const bigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'musbig-'));
        const bigPath = path.join(bigDir, `audio${path.extname(fullPath) || '.m4a'}`);
        try {
          fs.renameSync(fullPath, bigPath);
        } catch {
          fs.copyFileSync(fullPath, bigPath);
        }
        return bigPath;
      }
      saveToCache(item, fullPath);
      return cachePathFor(item) || fullPath;
    } finally {
      fs.rm(outDir, { recursive: true, force: true }, () => {});
    }
  })();
  audioInflight.set(key, p);
  try {
    return await p;
  } finally {
    audioInflight.delete(key);
  }
}

function prefetchItems(items) {
  // Faqat eng yuqoridagi 1 ta qo'shiqni oldindan yuklaymiz (API limitini tejash uchun)
  (async () => {
    for (const it of (items || []).slice(0, 1)) {
      if (!it || !it.id) continue;
      if (cachePathFor(it)) continue;
      try {
        await ensureAudio(it);
      } catch (e) {
        console.error('Oldindan yuklash xato:', it.id, e.message);
      }
    }
  })();
}

const activeDownloads = new Set();

async function downloadMusic(chatId, item) {
  const dlKey = `${chatId}:${item.url}`;
  if (activeDownloads.has(dlKey)) return;
  activeDownloads.add(dlKey);
  const cached = cachePathFor(item);
  console.log('Musiqa so\'raldi:', item.id, cached ? '(keshdan)' : '', item.title.slice(0, 40));
  const status = await bot.sendMessage(chatId, `⏳ ${item.title} yuklanmoqda...`).catch(() => null);
  try {
    const fullPath = cached || (await ensureAudio(item));
    console.log('Musiqa tayyor:', item.id);
    const file = path.basename(fullPath);
    const stat = fs.statSync(fullPath);
    if (stat.size > 50 * 1024 * 1024) throw new Error('Musiqa hajmi 50 MB dan katta');
    const ext = path.extname(file).slice(1).toLowerCase();
    if (status) await bot.deleteMessage(chatId, status.message_id).catch(() => {});
    // Buffer sifatida yuboramiz: Telegram fayl hajmini boshidan biladi va qabul qilish tezroq bo'ladi
    const buf = fs.readFileSync(fullPath);
    const tSend = Date.now();
    if (ext === 'mp3' || ext === 'm4a') {
      await bot.sendAudio(
        chatId,
        buf,
        {
          title: item.title.slice(0, 64),
          performer: (item.uploader || '').slice(0, 64),
          duration: Math.round(item.duration || 0),
          caption: withPromo('', 'musiqa'),
          parse_mode: 'HTML',
          reply_markup: mainKeyboardFor(chatId).reply_markup,
        },
        { filename: file, contentType: ext === 'mp3' ? 'audio/mpeg' : 'audio/mp4' }
      );
    } else {
      await bot.sendDocument(chatId, buf, { caption: withPromo('', 'musiqa'), parse_mode: 'HTML', reply_markup: mainKeyboardFor(chatId).reply_markup }, { filename: file });
    }
    console.log('Audio yuborildi:', item.id, `${Date.now() - tSend}ms`);
    addUsage(
      chatId,
      'music_download',
      `${item.title}${item.uploader ? ' — ' + item.uploader : ''}${item.url ? '\n' + item.url : ''}`
    );
  } catch (e) {
    console.error('Musiqa yuklash xato:', e.message);
    const reason = /50 MB|max-filesize|larger than/i.test(e.message)
      ? 'Musiqa hajmi juda katta (50 MB dan oshadi).'
      : 'Musiqani yuklab bo\'lmadi. Boshqa natijani tanlab ko\'ring.';
    if (status) {
      await bot.editMessageText(`❌ ${reason}`, { chat_id: chatId, message_id: status.message_id }).catch(() => {});
    } else {
      await bot.sendMessage(chatId, `❌ ${reason}`).catch(() => {});
    }
  } finally {
    activeDownloads.delete(dlKey);
  }
}

// ---------- Admin tizimi ----------
const SUPER_ADMIN = 9066253698;
const DATA_FILE = path.join(__dirname, 'data.json');
const BTN_ADMIN = '🛠 Admin';
const BTN_USERS = '👥 Foydalanuvchilar';
const BTN_STATS = '📊 Statistika';
const BTN_USAGE = '📈 Xizmatlar statistikasi';
const BTN_LIMITS = '📊 Limitlar';
// Admin panel tugmalari matni (eski klaviaturadan bosilganda ham musiqa qidiruviga ketmasligi uchun)
const ADMIN_BUTTONS = [];
function isAdminButtonText(t) {
  return ADMIN_BUTTONS.includes(String(t || '').trim());
}
const BTN_PERMS = '🛡 Admin ruxsatlari';
const BTN_MSG = '✉️ Xabar yozish';
const BTN_BCAST = '📢 Barchaga e\'lon';
const BTN_MAND = '📌 Majburiy obunalar';
const BTN_PAYSET = '💳 To\'lov sozlamalari';
// Eski klaviaturadagi to'lov tugmalari (yangisiga o'tkazish uchun)
const OLD_PAY_BUTTONS = ['💳 To\'lov kartasi', '💴 Paket narxlari'];
const BTN_ADDCH = '➕ Majburiy obunalarni qo\'shish';
const BTN_DELCH = '🗑 Majburiy obunalarni o\'chirish';
const USERS_PAGE = 10;

const PERMS = [
  { id: 'users', label: '👥 Foydalanuvchilar bilan ishlash' },
  { id: 'stats', label: '📊 Statistika' },
  { id: 'permissions', label: '🛡 Admin ruxsatlarini boshqarish' },
  { id: 'message', label: '✉️ Foydalanuvchiga xabar yozish' },
  { id: 'broadcast', label: '📢 Barchaga e\'lon yuborish' },
  { id: 'mandatory', label: '📌 Majburiy obunalarni boshqarish' },
  { id: 'payment', label: '💳 To\'lov sozlamalari' },
  { id: 'voicecover', label: '🎵 Ovoz almashtirish bepul' },
  { id: 'accountops', label: '🏦 Hisob raqam bilan ishlash' },
  { id: 'limits', label: '📊 Limitlar (Render va ElevenLabs)' },
];
const ALL_PERMS = Object.fromEntries(PERMS.map((p) => [p.id, true]));

const users = new Map(); // id -> { id, first_name, username, firstSeen, lastSeen }
const blockedUsers = new Set();
const admins = new Map(); // id -> { perms: { users: true, ... } }
// Admindan xabar tizimi: adminlarga yuborilgan xabarlar (masalan, yangi ruxsat berilganda)
const adminNotices = new Map(); // uid -> [{ t, kind, title, text, read }]
const ADMIN_NOTICES_MAX = 50;
const exemptUsers = new Set();
const channels = []; // { ref, link, title }
const subscribedOnce = new Set();
const pendingChannels = new Map(); // chatId -> { ref, link }
let paymentCard = ''; // To'lov uchun karta raqami (admin panelda kiritiladi)
const adminMsgTarget = new Map(); // chatId -> target user id
const leftUsers = new Set(); // botni bloklagan yoki tark etgan foydalanuvchilar
const events = []; // { t, id, type: 'in' | 'out', reason }
const history = new Map(); // id -> [{ t, text, s: { speed, gender, character } }]
const HISTORY_MAX = 200;
const EVENTS_MAX = 3000;
const TEXTS_PAGE = 8;

// Referal tizimi: do'st -> { by: taklif qilgan id, t: qo'shilgan vaqt, ua: birinchi foydalanish vaqti }
const REF_REWARD = 2000;
const WD_MIN = 20000;
const referrals = new Map();
// Yechib olish so'rovlari: { t, uid, amount, method: 'card'|'phone', target, status }
const withdrawals = [];
const wdPending = new Map(); // chatId -> yechib olish summasi

// Xizmatlar foydalanish jurnali: id -> [{ t, f (xizmat id), d (tafsilot: link, nom, matn) }]
// Yangi xizmat qo'shilsa, uning kodi shu yerga yozilmasa ham jurnalga tushadi va statistikada ko'rinadi.
const usage = new Map();
const USAGE_MAX = 300;
const USAGE_FEATURES = {
  tts: { label: '🎤 Matndan ovozga' },
  pdf: { label: '📄 Rasmdan PDF ga' },
  instagram: { label: '📸 Instagram video' },
  music_search: { label: '🔍 Musiqa qidirish' },
  music_download: { label: '🎵 Musiqa yuklash' },
  youtube: { label: '▶️ YouTube video' },
  youtube_music: { label: '🎵 YouTube video musiqasi' },
  voice_cover: { label: '🎵 Ovoz almashtirish' },
  stems: { label: '🎼 Musiqa va ovozni ajratish' },
};

// Statistika tizimi qo'shilishidan oldingi foydalanuvchilar va ularning matnlari
// (Render loglaridan va eski bot.log dan tiklandi)
const LEGACY_USERS = {
  9066253698: {
    id: 9066253698,
    first_name: 'makhsudov',
    username: 'makhsudovlvl',
    firstSeen: Date.parse('2026-12-17T11:36:00Z'),
    lastSeen: Date.parse('2026-12-19T04:22:46Z'),
  },
  1782196353: {
    id: 1782196353,
    first_name: 'GAMEZONE',
    username: 'GameZoneNamangan',
    firstSeen: Date.parse('2026-12-19T01:35:55Z'),
    lastSeen: Date.parse('2026-12-19T01:40:07Z'),
  },
  5975925545: {
    id: 5975925545,
    first_name: 'ㅤ 𝑨𝒍𝒊 ',
    username: 'Toxirjonov_Javohir',
    firstSeen: Date.parse('2026-12-19T04:17:56Z'),
    lastSeen: Date.parse('2026-12-19T04:17:56Z'),
  },
};
const LEGACY_EVENTS = [
  { t: Date.parse('2026-12-17T11:36:00Z'), id: 9066253698, type: 'in', reason: 'yangi' },
  { t: Date.parse('2026-12-19T01:35:55Z'), id: 1782196353, type: 'in', reason: 'yangi' },
  { t: Date.parse('2026-12-19T04:17:56Z'), id: 5975925545, type: 'in', reason: 'yangi' },
];
const LEGACY_HISTORY = {
  9066253698: [
    {
      t: Date.parse('2026-12-17T15:57:18Z'),
      text: 'Bilasan shu paytgacha qiz bolani uyida utirish bulsa qushilm',
      s: { speed: 'normal', gender: 'female', character: 'kind' },
    },
    {
      t: Date.parse('2026-12-19T04:22:46Z'),
      text: 'instadan vd yukledi musiqa nomi musiqachi ismi bilan musiqal',
      s: { speed: 'normal', gender: 'female', character: 'normal' },
    },
  ],
};

// ---------- Bulutli saqlash (GitHub private repo) ----------
// Render bepul tarifida disk o'chib ketadi. Shuning uchun ma'lumotlar Maxfiy GitHub repoga
// saqlanadi va bot ishga tushganda u yerdan tiklanadi.
const GH_DATA_TOKEN = process.env.DATA_GH_TOKEN || '';
const GH_DATA_REPO = process.env.DATA_GH_REPO || 'dachaalihon93-pixel/uz-voice-music-bot-data';
const GH_DATA_PATH = process.env.DATA_GH_PATH || 'data.json';
let ghSha = null;
let ghBusy = false;
let ghDirty = false;
let ghTimer = null;
let ghRetryTimer = null;

function mergeUser(id, v) {
  id = Number(id);
  if (!id || !v) return;
  const cur = users.get(id);
  const first = Number(v.firstSeen) || Date.now();
  const last = Number(v.lastSeen) || first;
  if (!cur) {
    users.set(id, { ...v, id, firstSeen: first, lastSeen: last });
    return;
  }
  cur.firstSeen = Math.min(cur.firstSeen || first, first);
  if (last >= (cur.lastSeen || 0)) {
    cur.lastSeen = last;
    if (v.first_name) cur.first_name = v.first_name;
    if (v.username !== undefined) cur.username = v.username;
  }
}

function addEvent(ev) {
  if (!ev || !ev.id || !ev.t || !ev.type) return;
  const key = `${ev.t}|${ev.id}|${ev.type}`;
  if (events.some((e) => `${e.t}|${e.id}|${e.type}` === key)) return;
  events.push({ t: Number(ev.t), id: Number(ev.id), type: ev.type, reason: ev.reason || '' });
  events.sort((a, b) => a.t - b.t);
  if (events.length > EVENTS_MAX) events.splice(0, events.length - EVENTS_MAX);
}

function addHistory(id, entry) {
  id = Number(id);
  if (!id || !entry || !entry.text) return;
  const arr = history.get(id) || [];
  const key = `${entry.t}|${entry.text}`;
  if (!arr.some((x) => `${x.t}|${x.text}` === key)) {
    arr.push({ t: Number(entry.t) || Date.now(), text: String(entry.text), s: entry.s || null });
    arr.sort((a, b) => a.t - b.t);
    if (arr.length > HISTORY_MAX) arr.splice(0, arr.length - HISTORY_MAX);
    history.set(id, arr);
  }
}

function usageLabel(f) {
  const x = USAGE_FEATURES[f];
  return x ? x.label : String(f || 'Boshqa');
}

function cleanUsageDetail(d) {
  return String(d == null ? '' : d).replace(/\r/g, '').trim().slice(0, 300);
}

// Har qanday xizmat ishlatilganda chaqiriladi: addUsage(foydalanuvchi, xizmatKodi, tafsilot)
function addUsage(id, f, d) {
  id = Number(id);
  f = String(f || '').trim();
  if (!id || !f) return;
  if (f === 'music_search' && isAdminButtonText(d)) return;
  if (!USAGE_FEATURES[f]) USAGE_FEATURES[f] = { label: f };
  const arr = usage.get(id) || [];
  arr.push({ t: Date.now(), f, d: cleanUsageDetail(d) });
  arr.sort((a, b) => a.t - b.t);
  if (arr.length > USAGE_MAX) arr.splice(0, arr.length - USAGE_MAX);
  usage.set(id, arr);
  activateReferral(id);
  scheduleSave();
}

function mergeUsage(id, e) {
  id = Number(id);
  if (!id || !e || !e.f || !e.t) return;
  if (e.f === 'music_search' && isAdminButtonText(e.d)) return;
  if (!USAGE_FEATURES[e.f]) USAGE_FEATURES[e.f] = { label: e.f };
  const arr = usage.get(id) || [];
  const key = `${e.t}|${e.f}|${cleanUsageDetail(e.d)}`;
  if (!arr.some((x) => `${x.t}|${x.f}|${cleanUsageDetail(x.d)}` === key)) {
    arr.push({ t: Number(e.t), f: String(e.f), d: cleanUsageDetail(e.d) });
    arr.sort((a, b) => a.t - b.t);
    if (arr.length > USAGE_MAX) arr.splice(0, arr.length - USAGE_MAX);
    usage.set(id, arr);
  }
}

function applyData(d) {
  if (!d || typeof d !== 'object') return;
  for (const [k, v] of Object.entries(d.users || {})) mergeUser(k, v);
  for (const id of d.blocked || []) blockedUsers.add(Number(id));
  for (const [k, v] of Object.entries(d.admins || {})) {
    const id = Number(k);
    const cur = admins.get(id);
    const perms = v && v.perms ? { ...v.perms } : {};
    admins.set(id, { perms: { ...(cur ? cur.perms : {}), ...perms } });
  }
  for (const [k, arr] of Object.entries(d.adminNotices || {})) {
    const id = Number(k);
    if (!id || !Array.isArray(arr)) continue;
    const list = arr
      .filter((n) => n && n.t)
      .map((n) => ({
        t: Number(n.t),
        kind: String(n.kind || 'info'),
        title: String(n.title || 'Admindan xabar'),
        text: String(n.text || ''),
        read: !!n.read,
      }))
      .slice(-ADMIN_NOTICES_MAX);
    if (list.length) adminNotices.set(id, list);
  }
  for (const id of d.exempt || []) exemptUsers.add(Number(id));
  for (const c of d.channels || []) {
    if (c && c.ref && !channels.some((x) => x.ref.toLowerCase() === c.ref.toLowerCase())) channels.push(c);
  }
  // Instagram majburiy obunasi olib tashlandi: eski ma'lumotlarda qolgan Instagram yozuvlarini tozalaymiz
  for (let i = channels.length - 1; i >= 0; i--) {
    if (String(channels[i].ref || '').toLowerCase().startsWith('instagram:')) channels.splice(i, 1);
  }
  for (const id of d.subscribedOnce || []) subscribedOnce.add(Number(id));
  for (const id of d.left || []) leftUsers.add(Number(id));
  if (typeof d.paymentCard === 'string') paymentCard = d.paymentCard;
  if (Number(d.coverPrice) >= 100 && Number(d.coverPrice) <= 100000000) coverPrice = Math.floor(Number(d.coverPrice));
  for (const [k, v] of Object.entries(d.coverCredits || {})) {
    const id = Number(k);
    const n = Number(v);
    if (id && Number.isFinite(n) && n > 0) coverCredits.set(id, Math.min(1000, Math.floor(n)));
  }
  for (const p of d.coverPurchases || []) {
    if (!p || !p.uid || !p.t) continue;
    const t = Number(p.t);
    const uid = Number(p.uid);
    if (coverPurchases.some((x) => x.t === t && Number(x.uid) === uid)) continue;
    coverPurchases.push({
      t,
      uid,
      price: Number(p.price) || coverPrice,
      status: p.status || 'pending',
      method: p.method === 'balance' ? 'balance' : p.method === 'account' ? 'account' : 'card',
    });
  }
  if (coverPurchases.length > 5000) coverPurchases.splice(0, coverPurchases.length - 5000);
  for (const [k, v] of Object.entries(d.coverTrials || {})) {
    const id = Number(k);
    const n = Number(v);
    if (id && Number.isFinite(n) && n > 0) coverTrials.set(id, Math.min(100000, Math.floor(n)));
  }
  for (const [k, v] of Object.entries(d.accountNos || {})) {
    const id = Number(k);
    const no = String(v || '').replace(/\D/g, '');
    if (id && no.length >= 6 && no.length <= 16) accountNos.set(id, no);
  }
  for (const w of d.accountDeposits || []) mergeAccountDeposit(w);
  for (const w of d.accountTransfers || []) mergeAccountTransfer(w);
  for (const w of d.accountWithdrawals || []) mergeAccountWithdrawal(w);
  for (const id of d.accountBlocked || []) {
    const idn = Number(id);
    if (idn) accountBlocked.add(idn);
  }
  if (Array.isArray(d.ttsPacks)) {
    const arr = d.ttsPacks
      .filter((p) => p && Number(p.chars) > 0 && Number(p.price) > 0)
      .map((p) => ({ chars: Math.floor(Number(p.chars)), price: Math.floor(Number(p.price)) }));
    if (arr.length) ttsPacks = arr;
  } else if (d.ttsPack && Number(d.ttsPack.chars) > 0 && Number(d.ttsPack.price) > 0) {
    ttsPacks = [{ chars: Math.floor(Number(d.ttsPack.chars)), price: Math.floor(Number(d.ttsPack.price)) }];
  }
  for (const e of d.events || []) addEvent(e);
  for (const [k, arr] of Object.entries(d.texts || {})) {
    for (const h of arr || []) addHistory(k, h);
  }
  for (const [k, arr] of Object.entries(d.usage || {})) {
    for (const e of arr || []) mergeUsage(k, e);
  }
  for (const [k, v] of Object.entries(d.referrals || {})) mergeReferral(k, v);
  for (const w of d.withdrawals || []) mergeWithdrawal(w);
  for (const [k, arr] of Object.entries(d.voices || {})) {
    const id = Number(k);
    if (!id || !Array.isArray(arr)) continue;
    const list = arr
      .filter((v) => v && v.id)
      .map((v) => ({
        id: String(v.id),
        name: cleanVoiceName(v.name) || 'Ovoz',
        t: Number(v.t) || Date.now(),
        sample: v.sample && /^voice-samples\/[A-Za-z0-9_.-]+$/.test(String(v.sample)) ? String(v.sample) : null,
      }));
    if (list.length) clonedVoices.set(id, list);
  }
  for (const [k, v] of Object.entries(d.cloneSel || {})) {
    const id = Number(k);
    if (id && v) cloneSel.set(id, String(v));
  }
  for (const [k, v] of Object.entries(d.ttsExtra || {})) {
    const id = Number(k);
    const n = Number(v);
    if (id && Number.isFinite(n) && n > 0) ttsExtraChars.set(id, Math.min(10000000, Math.floor(n)));
  }
  for (const p of d.ttsPurchases || []) {
    if (!p || !p.uid || !p.t) continue;
    const t = Number(p.t);
    const uid = Number(p.uid);
    if (ttsPurchases.some((x) => x.t === t && Number(x.uid) === uid)) continue;
    ttsPurchases.push({
      t,
      uid,
      chars: Number(p.chars) || 1000,
      price: Number(p.price) || 12000,
      status: p.status || 'pending',
      method: p.method === 'balance' ? 'balance' : p.method === 'account' ? 'account' : 'card',
    });
  }
  if (ttsPurchases.length > 5000) ttsPurchases.splice(0, ttsPurchases.length - 5000);
}

function applyLegacy() {
  for (const [id, u] of Object.entries(LEGACY_USERS)) mergeUser(id, u);
  for (const e of LEGACY_EVENTS) addEvent(e);
  for (const [id, arr] of Object.entries(LEGACY_HISTORY)) for (const h of arr) addHistory(id, h);
}

function fixAdmins() {
  // Bosh admin hech qachon bloklanmaydi va adminlar ro'yxatidan chiqmaydi
  blockedUsers.delete(SUPER_ADMIN);
  admins.delete(SUPER_ADMIN);
  // Eski adminlarda 'stats' ruxsati bo'lmasa, uni foydalanuvchilar ruxsatidan olamiz
  for (const a of admins.values()) {
    if (a.perms && a.perms.stats === undefined) a.perms.stats = a.perms.users !== false;
  }
}

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) applyData(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  } catch (e) {
    console.error('data.json o\'qilmadi:', e.message);
  }
  applyLegacy();
  fixAdmins();
}

function dataObject() {
  return {
    users: Object.fromEntries(users),
    blocked: [...blockedUsers],
    admins: Object.fromEntries(admins),
    adminNotices: Object.fromEntries(adminNotices),
    exempt: [...exemptUsers],
    channels,
    subscribedOnce: [...subscribedOnce],
    left: [...leftUsers],
    paymentCard,
    ttsPacks,
    events,
    texts: Object.fromEntries(history),
    usage: Object.fromEntries(usage),
    referrals: Object.fromEntries(referrals),
    withdrawals,
    voices: Object.fromEntries(clonedVoices),
    cloneSel: Object.fromEntries(cloneSel),
    ttsExtra: Object.fromEntries(ttsExtraChars),
    ttsPurchases,
    coverPrice,
    coverCredits: Object.fromEntries(coverCredits),
    coverPurchases,
    coverTrials: Object.fromEntries(coverTrials),
    accountNos: Object.fromEntries(accountNos),
    accountDeposits,
    accountTransfers,
    accountWithdrawals,
    accountBlocked: [...accountBlocked],
  };
}

function saveLocal() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(dataObject(), null, 1));
  } catch (e) {
    console.error('data.json yozilmadi:', e.message);
  }
}

function saveData() {
  saveLocal();
  scheduleGhPush();
}

async function ghPull() {
  if (!GH_DATA_TOKEN) return null;
  const res = await fetch(`https://api.github.com/repos/${GH_DATA_REPO}/contents/${GH_DATA_PATH}`, {
    headers: {
      Authorization: `Bearer ${GH_DATA_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'uz-voice-bot',
    },
  });
  if (res.status === 404) {
    ghSha = null;
    return null;
  }
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  const j = await res.json();
  ghSha = j.sha || null;
  return JSON.parse(Buffer.from(j.content || '', 'base64').toString('utf8'));
}

async function ghPush() {
  if (!GH_DATA_TOKEN || !fs.existsSync(DATA_FILE)) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const payload = {
      message: `Bot ma'lumotlari ${new Date().toISOString().slice(0, 19)}Z`,
      content: fs.readFileSync(DATA_FILE).toString('base64'),
    };
    if (ghSha) payload.sha = ghSha;
    const res = await fetch(`https://api.github.com/repos/${GH_DATA_REPO}/contents/${GH_DATA_PATH}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${GH_DATA_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'uz-voice-bot',
      },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const j = await res.json();
      if (j && j.content && j.content.sha) ghSha = j.content.sha;
      return;
    }
    const txt = await res.text().catch(() => '');
    if ((res.status === 409 || res.status === 422) && attempt === 0) {
      try { await ghPull(); } catch (e) { /* keyingi urinishda xato qaytadi */ }
      continue;
    }
    throw new Error(`GitHub ${res.status} ${txt.slice(0, 120)}`);
  }
}

function scheduleGhPush(delay = 3000) {
  if (!GH_DATA_TOKEN) return;
  if (ghTimer) clearTimeout(ghTimer);
  ghTimer = setTimeout(() => {
    ghTimer = null;
    ghSync();
  }, delay);
}

async function ghSync() {
  if (ghBusy) {
    ghDirty = true;
    return;
  }
  ghBusy = true;
  try {
    await ghPush();
    ghDirty = false;
  } catch (e) {
    console.error('Bulutga saqlash xato:', e.message);
    ghDirty = true;
    if (!ghRetryTimer) {
      ghRetryTimer = setTimeout(() => {
        ghRetryTimer = null;
        ghSync();
      }, 30000);
    }
  } finally {
    ghBusy = false;
    if (ghDirty && !ghTimer && !ghRetryTimer) scheduleGhPush(1000);
  }
}

async function initCloud() {
  if (!GH_DATA_TOKEN) return;
  try {
    const remote = await ghPull();
    if (remote) {
      applyData(remote);
      fixAdmins();
      console.log('Bulutdan ma\'lumot olindi:', users.size, 'foydalanuvchi');
    }
  } catch (e) {
    console.error('Bulutdan yuklash xato:', e.message);
  }
  saveData();
}

loadData();
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveData();
  }, 1000);
}

async function notifyAdminsNewUser(u) {
  if (!u) return;
  const who = u.username ? `@${u.username}` : u.first_name || 'Nomsiz';
  const text =
    `🆕 Yangi foydalanuvchi: ${who}\n` +
    `🆔 ID: ${u.id}\n` +
    `🕒 Vaqt: ${fmtUz(Date.now())}`;
  const adminIds = new Set([SUPER_ADMIN, ...admins.keys()]);
  for (const aid of adminIds) {
    if (Number(aid) === Number(u.id)) continue;
    try {
      await bot.sendMessage(aid, text);
    } catch (e) {
      console.error('Yangi foydalanuvchi xabari xato:', aid, e.message);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

function registerUser(u) {
  if (!u || !u.id || u.is_bot) return;
  const id = Number(u.id);
  const cur = users.get(id);
  const now = Date.now();
  if (!cur) {
    users.set(id, {
      id,
      first_name: u.first_name || '',
      username: u.username || '',
      firstSeen: now,
      lastSeen: now,
    });
    addEvent({ t: now, id, type: 'in', reason: 'yangi' });
    scheduleSave();
    notifyAdminsNewUser(users.get(id)).catch(() => {});
    return;
  }
  cur.lastSeen = now;
  let changed = false;
  if (leftUsers.has(id)) {
    leftUsers.delete(id);
    addEvent({ t: now, id, type: 'in', reason: 'qaytdi' });
    changed = true;
  }
  const fn = u.first_name || '';
  const un = u.username || '';
  if (fn !== cur.first_name || un !== (cur.username || '')) {
    cur.first_name = fn;
    cur.username = un;
    changed = true;
  }
  if (changed) scheduleSave();
}

async function notifyAdminsUserLeft(u, reason) {
  if (!u) return;
  const who = u.username ? `@${u.username}` : u.first_name || 'Nomsiz';
  const title = reason === 'blocked' ? '🚫 Foydalanuvchi botni blokladi' : '🚪 Foydalanuvchi botni tark etdi';
  const text =
    `${title}: ${who}\n` +
    `🆔 ID: ${u.id}\n` +
    `🕒 Vaqt: ${fmtUz(Date.now())}`;
  const adminIds = new Set([SUPER_ADMIN, ...admins.keys()]);
  for (const aid of adminIds) {
    if (Number(aid) === Number(u.id)) continue;
    try {
      await bot.sendMessage(aid, text);
    } catch (e) {
      console.error('Tark etdi xabari xato:', aid, e.message);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

function markLeft(id, reason) {
  id = Number(id);
  if (!users.has(id) || leftUsers.has(id)) return;
  leftUsers.add(id);
  addEvent({ t: Date.now(), id, type: 'out', reason: reason || '' });
  scheduleSave();
  if (!blockedUsers.has(id)) notifyAdminsUserLeft(users.get(id), reason).catch(() => {});
}

// ---------- Referal tizimi ----------
function mergeReferral(k, v) {
  const fid = Number(k);
  if (!fid || !v || !v.by) return;
  const by = Number(v.by);
  if (!by || by === fid) return;
  const cur = referrals.get(fid);
  const t = Number(v.t) || Date.now();
  const ua = v.ua ? Number(v.ua) : null;
  if (!cur) {
    referrals.set(fid, { by, t, ua });
    return;
  }
  if (!cur.ua && ua) cur.ua = ua;
  if (t < (cur.t || Infinity)) cur.t = t;
}

// Do'st referal havolasi orqali birinchi marta /start bosganda chaqiriladi.
// Eski foydalanuvchilar va o'zini o'zi taklif qilish hisoblanmaydi.
function recordReferral(friendId, referrerId) {
  friendId = Number(friendId);
  referrerId = Number(referrerId);
  if (!friendId || !referrerId || friendId === referrerId) return false;
  if (referrals.has(friendId)) return false;
  if (!users.has(friendId) || !users.has(referrerId)) return false;
  if (blockedUsers.has(friendId) || leftUsers.has(friendId)) return false;
  const u = users.get(friendId);
  if (Date.now() - (u.firstSeen || 0) > 10 * 60 * 1000) return false;
  referrals.set(friendId, { by: referrerId, t: Date.now(), ua: null });
  scheduleSave();
  console.log('Referal yozildi:', friendId, '<-', referrerId);
  return true;
}

// Do'st botning biror xizmatidan birinchi marta foydalanganda chaqiriladi.
function activateReferral(id) {
  id = Number(id);
  const r = referrals.get(id);
  if (!r || r.ua) return;
  if (leftUsers.has(id) || blockedUsers.has(id)) return;
  r.ua = Date.now();
  scheduleSave();
  console.log('Referal faollashdi:', id, '->', r.by);
  const by = Number(r.by);
  if (users.has(by) && !leftUsers.has(by) && !blockedUsers.has(by)) {
    bot
      .sendMessage(
        by,
        `🎉 Siz taklif qilgan do'st botdan foydalandi!\n\nHisobingizga ${fmtSom(REF_REWARD)} so'm qo'shildi. Hisobni «${BTN_ACCOUNT}» tugmasidan ko'ring.`
      )
      .catch(() => {});
  }
}

// Botni tashlab ketgan (o'chirib tashlagan) do'stlar hisobga olinmaydi.
function referralStats(uid) {
  uid = Number(uid);
  let active = 0;
  let inactive = 0;
  let gone = 0;
  for (const [fid, r] of referrals) {
    if (Number(r.by) !== uid || fid === uid) continue;
    if (leftUsers.has(fid) || blockedUsers.has(fid)) {
      gone++;
      continue;
    }
    if (r.ua) active++;
    else inactive++;
  }
  return { active, inactive, gone, total: active + inactive, balance: active * REF_REWARD };
}

function fmtSom(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function mergeAccountDeposit(w) {
  if (!w || !w.uid || !w.t || !w.amount) return;
  const key = `${Number(w.t)}|${Number(w.uid)}|${Number(w.amount)}`;
  const ex = accountDeposits.find((x) => `${Number(x.t)}|${Number(x.uid)}|${Number(x.amount)}` === key);
  if (ex) {
    if (w.wd) ex.wd = true;
    if (w.status && ex.status === 'pending') ex.status = w.status;
    return;
  }
  accountDeposits.push({
    t: Number(w.t),
    uid: Number(w.uid),
    account: String(w.account || '').replace(/\D/g, ''),
    amount: Number(w.amount),
    status: w.status || 'pending',
    method: w.method === 'admin' ? 'admin' : 'card',
    ...(w.by ? { by: Number(w.by) } : {}),
    ...(w.wd ? { wd: true } : {}),
  });
  accountDeposits.sort((a, b) => a.t - b.t);
  if (accountDeposits.length > 5000) accountDeposits.splice(0, accountDeposits.length - 5000);
}

function mergeAccountTransfer(w) {
  if (!w || !w.uid || !w.t || !w.amount) return;
  const key = `${Number(w.t)}|${Number(w.uid)}|${Number(w.amount)}`;
  const ex = accountTransfers.find((x) => `${Number(x.t)}|${Number(x.uid)}|${Number(x.amount)}` === key);
  if (ex) {
    if (w.wd) ex.wd = true;
    return;
  }
  accountTransfers.push({ t: Number(w.t), uid: Number(w.uid), amount: Number(w.amount), ...(w.wd ? { wd: true } : {}) });
  accountTransfers.sort((a, b) => a.t - b.t);
  if (accountTransfers.length > 5000) accountTransfers.splice(0, accountTransfers.length - 5000);
}

function mergeAccountWithdrawal(w) {
  if (!w || !w.uid || !w.t || !w.amount) return;
  const key = `${Number(w.t)}|${Number(w.uid)}|${Number(w.amount)}|${Number(w.refT) || 0}`;
  if (accountWithdrawals.some((x) => `${Number(x.t)}|${Number(x.uid)}|${Number(x.amount)}|${Number(x.refT) || 0}` === key)) return;
  accountWithdrawals.push({
    t: Number(w.t),
    uid: Number(w.uid),
    amount: Number(w.amount),
    by: w.by ? Number(w.by) : 0,
    refT: Number(w.refT) || 0,
  });
  accountWithdrawals.sort((a, b) => a.t - b.t);
  if (accountWithdrawals.length > 5000) accountWithdrawals.splice(0, accountWithdrawals.length - 5000);
}

function mergeWithdrawal(w) {
  if (!w || !w.uid || !w.t || !w.amount || !w.method || !w.target) return;
  const key = `${Number(w.t)}|${Number(w.uid)}|${Number(w.amount)}|${w.method}|${w.target}`;
  if (withdrawals.some((x) => `${Number(x.t)}|${Number(x.uid)}|${Number(x.amount)}|${x.method}|${x.target}` === key)) return;
  withdrawals.push({
    t: Number(w.t),
    uid: Number(w.uid),
    amount: Number(w.amount),
    method: String(w.method),
    target: String(w.target),
    status: w.status || 'pending',
  });
  withdrawals.sort((a, b) => a.t - b.t);
  if (withdrawals.length > 5000) withdrawals.splice(0, withdrawals.length - 5000);
}

function withdrawnTotal(uid) {
  uid = Number(uid);
  let n = 0;
  for (const w of withdrawals) {
    if (Number(w.uid) === uid && w.status !== 'rejected') n += Number(w.amount) || 0;
  }
  return n;
}

function balanceSpent(uid) {
  uid = Number(uid);
  let n = 0;
  for (const p of ttsPurchases) {
    if (Number(p.uid) === uid && p.status === 'approved' && p.method === 'balance') n += Number(p.price) || 0;
  }
  for (const p of coverPurchases) {
    if (Number(p.uid) === uid && p.status === 'approved' && p.method === 'balance') n += Number(p.price) || 0;
  }
  return n;
}

function availableBalance(uid) {
  uid = Number(uid);
  let transferred = 0;
  for (const t of accountTransfers) {
    if (Number(t.uid) === uid) transferred += Number(t.amount) || 0;
  }
  return Math.max(0, referralStats(uid).balance - withdrawnTotal(uid) - balanceSpent(uid) - transferred);
}

// Hisob raqami: har bir foydalanuvchida alohida 8 xonali raqam
function accountNoFor(uid) {
  uid = Number(uid);
  let no = accountNos.get(uid);
  if (no) return no;
  const used = new Set(accountNos.values());
  do {
    no = String(Math.floor(10000000 + Math.random() * 90000000));
  } while (used.has(no));
  accountNos.set(uid, no);
  scheduleSave();
  return no;
}

// Hisob raqamidagi pul: tasdiqlangan to'ldirishlar + referaldan o'tkazmalar - xaridlar
function accountBalance(uid) {
  uid = Number(uid);
  let sum = 0;
  for (const d of accountDeposits) {
    if (Number(d.uid) === uid && d.status === 'approved') sum += Number(d.amount) || 0;
  }
  for (const t of accountTransfers) {
    if (Number(t.uid) === uid) sum += Number(t.amount) || 0;
  }
  for (const w of accountWithdrawals) {
    if (Number(w.uid) === uid) sum -= Number(w.amount) || 0;
  }
  for (const p of ttsPurchases) {
    if (Number(p.uid) === uid && p.status === 'approved' && p.method === 'account') sum -= Number(p.price) || 0;
  }
  for (const p of coverPurchases) {
    if (Number(p.uid) === uid && p.status === 'approved' && p.method === 'account') sum -= Number(p.price) || 0;
  }
  return Math.max(0, sum);
}

// Foydalanuvchi botni bloklaganini xato orqali aniqlaymiz (403 Forbidden)
const origBotRequest = bot._request.bind(bot);
bot._request = async (path, options = {}) => {
  try {
    return await origBotRequest(path, options);
  } catch (e) {
    try {
      const msg = String((e && e.message) || '');
      const form = options && options.form;
      const cid = form && form.chat_id != null ? Number(form.chat_id) : null;
      if (cid && /^403\b/.test(msg) && /blocked|deactivated|kicked|chat not found/i.test(msg)) {
        markLeft(cid, 'blocked');
      }
    } catch (err) { /* e'tiborsiz */ }
    throw e;
  }
};

// Foydalanuvchi botni bloklaganini yoki tark etganini my_chat_member orqali aniqlaymiz
bot.on('my_chat_member', async (upd) => {
  try {
    const chat = upd && upd.chat;
    const st = upd && upd.new_chat_member && upd.new_chat_member.status;
    if (!chat || chat.type !== 'private') return;
    const id = Number(chat.id);
    if (st === 'kicked' || st === 'left') {
      markLeft(id, 'blocked');
    } else if (st === 'member' && leftUsers.has(id)) {
      leftUsers.delete(id);
      scheduleSave();
    }
  } catch (e) {
    console.error('my_chat_member xato:', e.message);
  }
});

function userLabel(u) {
  return (u.first_name || 'Nomsiz') + (u.username ? ` (@${u.username})` : '');
}

const isSuper = (id) => Number(id) === SUPER_ADMIN;
const isAdmin = (id) => isSuper(id) || admins.has(Number(id));
function hasPerm(id, perm) {
  if (isSuper(id)) return true;
  const a = admins.get(Number(id));
  return !!(a && a.perms && a.perms[perm]);
}
const isBlocked = (id) => blockedUsers.has(Number(id));
const isExempt = (id) => isSuper(id) || admins.has(Number(id)) || exemptUsers.has(Number(id));

// ---------- Admindan xabar: adminlarga bildirishnoma ----------
const ADMIN_PERMS_SUPER_ONLY = ['voicecover', 'accountops', 'limits'];
const ADMIN_PERM_HINTS = {
  users: "Mini App → 🛠 Admin → 👥 Foydalanuvchilar: foydalanuvchilarni ko'rish, bloklash, admin etib tayinlash va majburiy obunadan xalos qilish.",
  stats: "Mini App → 🛠 Admin → 📊 Statistika va 📈 Xizmatlar: foydalanuvchilar, matnlar va xizmatlar tarixini ko'rish.",
  permissions: "Mini App → 🛠 Admin → 🛡 Admin ruxsatlari: adminlar ruxsatlarini ko'rish va o'zgartirish.",
  message: 'Mini App → 🛠 Admin → ✉️ Xabar yozish: foydalanuvchiga xabar yuborish.',
  broadcast: "Mini App → 🛠 Admin → 📢 Barchaga e'lon: barcha foydalanuvchilarga e'lon yuborish.",
  mandatory: "Mini App → 🛠 Admin → 📌 Majburiy obunalar: kanal qo'shish va o'chirish.",
  payment: "Mini App → 🛠 Admin → 💳 To'lov sozlamalari: to'lov kartasi, TTS paketlari va ovoz almashtirish narxini boshqarish.",
  voicecover: "Ovoz almashtirish sizga bepul (cheksiz).",
  accountops: "Mini App → 🛠 Admin → 🔎 Hisob raqam orqali: hisob raqamini topish, pul o'tkazish, bloklash va yechish.",
  limits: "Mini App → 🛠 Admin → 📊 Limitlar: Render va ElevenLabs limitlarini ko'rish.",
};

function addAdminNotice(uid, kind, title, text) {
  uid = Number(uid);
  if (!uid) return null;
  const arr = adminNotices.get(uid) || [];
  const item = {
    t: Date.now(),
    kind: String(kind || 'info'),
    title: String(title || 'Admindan xabar'),
    text: String(text || ''),
    read: false,
  };
  arr.push(item);
  if (arr.length > ADMIN_NOTICES_MAX) arr.splice(0, arr.length - ADMIN_NOTICES_MAX);
  adminNotices.set(uid, arr);
  scheduleSave();
  return item;
}

async function sendAdminNotice(uid, kind, title, body) {
  addAdminNotice(uid, kind, title, body);
  try {
    await bot.sendMessage(uid, `📨 ${title}\n\n${body}`);
  } catch (e) {
    console.error('Admindan xabar yuborish xato:', uid, e.message);
  }
}

function adminPermLabel(permId) {
  const p = PERMS.find((x) => x.id === permId);
  return p ? p.label : permId;
}

// Ruxsat berilmagan bo'lsa keyinchalik berilganda adminga «Admindan xabar» yuboriladi
async function notifyAdminNewPerm(targetId, permId, byUid) {
  const by = users.get(Number(byUid));
  const hint = ADMIN_PERM_HINTS[permId] || '';
  const body =
    `🛡 Sizga yangi imkoniyat berildi!\n\n` +
    `➕ Yangi ruxsat: ${adminPermLabel(permId)}\n\n` +
    (hint ? hint + '\n\n' : '') +
    `👤 Ruxsat berdi: ${isSuper(byUid) ? '👑 bosh admin' : by ? userLabel(by) : byUid}\n` +
    `🕒 Vaqt: ${fmtUz(Date.now())}\n\n` +
    `Mini App ichidagi «🛠 Admin» bo'limida foydalanishingiz mumkin.`;
  await sendAdminNotice(targetId, 'perm', 'Admindan xabar', body);
}

// Admin etib tayinlanganda barcha ochilgan imkoniyatlar haqida xabar
async function notifyAdminAppointed(targetId, byUid) {
  const by = users.get(Number(byUid));
  const a = admins.get(Number(targetId));
  const granted = PERMS.filter((p) => a && a.perms && a.perms[p.id]).map((p) => `• ${p.label}`);
  const body =
    `👑 Siz admin etib tayinlandingiz!\n\n` +
    `Mini App ichidagi «🛠 Admin» bo'limida sizga berilgan imkoniyatlar:\n` +
    (granted.length ? granted.join('\n') : '• Hozircha ruxsat berilmagan') +
    `\n\n👤 Tayinlagan: ${isSuper(byUid) ? '👑 bosh admin' : by ? userLabel(by) : byUid}\n` +
    `🕒 Vaqt: ${fmtUz(Date.now())}\n\n` +
    `Keyinchalik yangi ruxsat berilsa, bu yerda «Admindan xabar» orqali xabar beramiz.`;
  await sendAdminNotice(targetId, 'appoint', 'Admindan xabar', body);
}

function settingsKeyboardFor(chatId) {
  const rows = [
    [{ text: BTN_SPEED }, { text: BTN_CHARACTER }],
    [{ text: BTN_MY_VOICE }, { text: BTN_MY_VOICES }],
    [{ text: BTN_TTS_PACK }],
    [{ text: BTN_BACK }],
  ];
  return kb(rows);
}

ADMIN_BUTTONS.push(BTN_USERS, BTN_STATS, BTN_USAGE, BTN_LIMITS, BTN_PERMS, BTN_MSG, BTN_BCAST, BTN_MAND, BTN_PAYSET, BTN_ACC_TOOL, ...OLD_PAY_BUTTONS);

function adminKeyboardFor(chatId) {
  const rows = [];
  if (hasPerm(chatId, 'users')) rows.push([{ text: BTN_USERS }]);
  if (hasPerm(chatId, 'stats')) rows.push([{ text: BTN_STATS }]);
  if (hasPerm(chatId, 'stats')) rows.push([{ text: BTN_USAGE }]);
  if (hasPerm(chatId, 'limits')) rows.push([{ text: BTN_LIMITS }]);
  if (hasPerm(chatId, 'permissions')) rows.push([{ text: BTN_PERMS }]);
  const comm = [];
  if (hasPerm(chatId, 'message')) comm.push({ text: BTN_MSG });
  if (hasPerm(chatId, 'broadcast')) comm.push({ text: BTN_BCAST });
  if (comm.length) rows.push(comm);
  if (hasPerm(chatId, 'mandatory')) rows.push([{ text: BTN_MAND }]);
  if (hasPerm(chatId, 'payment')) rows.push([{ text: BTN_PAYSET }]);
  if (hasPerm(chatId, 'accountops')) rows.push([{ text: BTN_ACC_TOOL }]);
  rows.push([{ text: BTN_BACK }]);
  return kb(rows);
}

async function showAdminPanel(chatId, notice) {
  mode.set(chatId, 'admin');
  const text = (notice ? notice + '\n\n' : '') + '🛠 Admin panel\n\nKerakli bo\'limni tanlang:';
  await bot.sendMessage(chatId, text, adminKeyboardFor(chatId));
}

async function showPaySettings(chatId, notice) {
  mode.set(chatId, 'admin');
  const text =
    (notice ? notice + '\n\n' : '') +
    `💳 To'lov sozlamalari\n\n` +
    `💳 To'lov kartasi: ${paymentCard || "yo'q"}\n` +
    `📦 Paketlar:\n${ttsPackLines()}\n` +
    `🎵 Ovoz almashtirish narxi: ${fmtSom(coverPrice)} so'm\n\n` +
    `O'zgartirish uchun quyidagi tugmalardan birini bosing.`;
  await bot.sendMessage(chatId, text, {
    reply_markup: {
      inline_keyboard: [
        [{ text: '💳 Kartani o\'zgartirish', callback_data: 'apaycard:0' }],
        [{ text: '➕ Paket qo\'shish', callback_data: 'apaypack:0' }],
        [{ text: '🗑 Paketni o\'chirish', callback_data: 'apaypdel:-1' }],
        [{ text: '🎵 Ovoz almashtirish narxi', callback_data: 'apaycover:0' }],
      ],
    },
  });
}

// ---------- Limitlar: Render va ElevenLabs statistikasi ----------
const RENDER_API_KEY = process.env.RENDER_API_KEY || '';
const RENDER_SERVICE_ID = process.env.RENDER_SERVICE_ID || 'srv-dci5a7kipgvc73c0ptog';
const RENDER_FREE_HOURS = 750; // Render Free: oyiga 750 instans soat (ish maydoni bo'yicha)
const RENDER_FREE_BW_GB = 5; // Render Hobby: oyiga 5 GB tashqi trafik
const RENDER_FREE_CPU = 0.1; // Free instans: 0.1 CPU
const RENDER_FREE_RAM_MB = 512; // Free instans: 512 MB xotira
let limitsCache = null; // { t, text, rows }

function spNum(n) {
  const x = Math.round(Number(n) || 0);
  return String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

async function limitsJson(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const txt = await res.text();
  let data = null;
  try {
    data = JSON.parse(txt);
  } catch {}
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    err.body = txt;
    throw err;
  }
  return data;
}

function limitsTierName(t) {
  const s = String(t || '').trim();
  if (!s) return '—';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function tashkentMonthStartMs() {
  const d = new Date(Date.now() + 5 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - 5 * 3600 * 1000;
}
function tashkentNextMonthMs() {
  const d = new Date(Date.now() + 5 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 5 * 3600 * 1000;
}

async function elevenSubscriptionInfo() {
  if (!ELEVEN_KEY) return { ok: false, msg: '❌ Kalit sozlanmagan (ELEVENLABS_API_KEY).' };
  try {
    const data = await limitsJson('https://api.elevenlabs.io/v1/user/subscription', { 'xi-api-key': ELEVEN_KEY });
    return { ok: true, data };
  } catch (e) {
    const code = elevenErrorCode(e.body || '', e.status || 0);
    if (code === 'auth') return { ok: false, msg: "❌ ElevenLabs kaliti noto'g'ri yoki user_read ruxsati yo'q." };
    if (code === 'quota') return { ok: false, msg: '❌ ElevenLabs limiti tugagan.' };
    return { ok: false, msg: `❌ ElevenLabs ma'lumotini olib bo'lmadi (${e.message}).` };
  }
}

function elevenLimitsLines(sub) {
  const lines = ['🔊 ElevenLabs:'];
  if (!sub.ok) {
    lines.push(sub.msg);
    return lines;
  }
  const used = Number(sub.data.character_count) || 0;
  const limit = Number(sub.data.character_limit) || 0;
  const left = Math.max(0, limit - used);
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const reset = Number(sub.data.next_character_count_reset_unix) || 0;
  lines.push(
    `💎 Tarif: ${limitsTierName(sub.data.tier)} (oylik)`,
    `📝 Ishlatilgan: ${spNum(used)} / ${spNum(limit)} kredit`,
    `✅ Qolgan: ${spNum(left)} kredit`,
    `📊 Bandlik: ${pct}%`,
    `🔄 Limit yangilanadi: ${reset ? fmtUz(reset * 1000) : '—'}`
  );
  if (sub.data.status && sub.data.status !== 'active') lines.push(`⚠️ Holat: ${sub.data.status}`);
  return lines;
}

function renderMetricLast(series, maxAgeMs) {
  const now = Date.now();
  const vals = [];
  for (const s of series || []) {
    const arr = s.values || [];
    const v = arr[arr.length - 1];
    if (!v) continue;
    const t = Date.parse(v.timestamp);
    if (maxAgeMs && now - t > maxAgeMs) continue;
    const x = Number(v.value);
    if (Number.isFinite(x)) vals.push(x);
  }
  return vals;
}

async function renderLimitsLines() {
  const lines = ['☁️ Render:'];
  if (!RENDER_API_KEY) {
    lines.push('❌ Render kaliti sozlanmagan (RENDER_API_KEY).');
    return lines;
  }
  const rh = { Authorization: `Bearer ${RENDER_API_KEY}`, Accept: 'application/json' };
  const base = 'https://api.render.com/v1';
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let svc;
  try {
    svc = await limitsJson(`${base}/services/${RENDER_SERVICE_ID}`, rh);
  } catch (e) {
    lines.push(`❌ Render ma'lumotini olib bo'lmadi (${e.message}).`);
    return lines;
  }
  const det = svc.serviceDetails || {};
  const plan = det.plan || svc.plan || '—';
  const suspended = svc.suspended && svc.suspended !== 'not_suspended';
  lines.push(
    `📦 Xizmat: ${svc.name || RENDER_SERVICE_ID}`,
    `💎 Tarif: ${plan === 'free' ? 'Free (Hobby)' : limitsTierName(plan)}`,
    suspended ? '🔴 Holat: to\'xtatilgan' : '🟢 Holat: ishlamoqda'
  );
  try {
    const dl = await limitsJson(`${base}/services/${RENDER_SERVICE_ID}/deploys?limit=1`, rh);
    const dep = dl && dl[0] && dl[0].deploy;
    if (dep) {
      const t = Date.parse(dep.finishedAt || dep.updatedAt || dep.createdAt);
      lines.push(`🚀 Oxirgi deploy: ${t ? fmtUz(t) : '—'} — ${dep.status || '—'}`);
    }
  } catch { /* muhim emas */ }
  const now = Date.now();
  const mStart = tashkentMonthStartMs();
  try {
    const qs = new URLSearchParams({
      resource: RENDER_SERVICE_ID,
      startTime: iso(mStart),
      endTime: iso(now),
      resolutionSeconds: '3600',
    });
    const bw = await limitsJson(`${base}/metrics/bandwidth?${qs}`, rh);
    let mb = 0;
    for (const s of bw || []) for (const v of s.values || []) mb += Number(v.value) || 0;
    lines.push(`🌐 Trafik (oy): ${(mb / 1024).toFixed(2)} / ${RENDER_FREE_BW_GB} GB`);
  } catch {
    lines.push("🌐 Trafik: ma'lumot yo'q");
  }
  try {
    const qs = new URLSearchParams({
      resource: RENDER_SERVICE_ID,
      startTime: iso(now - 600000),
      endTime: iso(now),
      resolutionSeconds: '60',
    });
    const cpu = renderMetricLast(await limitsJson(`${base}/metrics/cpu?${qs}`, rh), 15 * 60 * 1000);
    if (cpu.length) {
      const avg = cpu.reduce((a, b) => a + b, 0) / cpu.length;
      lines.push(`⚙️ CPU: ${(avg * 100).toFixed(1)}% (limit ${RENDER_FREE_CPU} CPU)`);
    }
    const mem = renderMetricLast(await limitsJson(`${base}/metrics/memory?${qs}`, rh), 15 * 60 * 1000);
    if (mem.length) {
      lines.push(`🧠 Xotira: ${Math.round(Math.max(...mem) / 1048576)} MB / ${RENDER_FREE_RAM_MB} MB`);
    }
  } catch { /* muhim emas */ }
  try {
    const all = await limitsJson(`${base}/services?limit=50`, rh);
    let hours = 0;
    let cnt = 0;
    for (const item of all || []) {
      const s = item.service || item;
      const sd = s.serviceDetails || {};
      if (s.type !== 'web_service' || sd.plan !== 'free') continue;
      if (s.suspended && s.suspended !== 'not_suspended') continue;
      cnt += 1;
      const from = Math.max(mStart, Date.parse(s.createdAt) || mStart);
      if (now > from) hours += (now - from) / 3600000;
    }
    lines.push(`⏱ Instans soatlar (taxminiy): ~${Math.round(hours)} / ${RENDER_FREE_HOURS} soat`);
    if (cnt > 1) lines.push(`ℹ️ Free xizmatlar soni: ${cnt} ta (soatlar bo'linadi)`);
    lines.push(`📅 Oylik limit yangilanadi: ${fmtUz(tashkentNextMonthMs())}`);
  } catch { /* muhim emas */ }
  return lines;
}

async function limitsContent(force) {
  if (!force && limitsCache && Date.now() - limitsCache.t < 60 * 1000) {
    return { text: limitsCache.text, rows: limitsCache.rows };
  }
  const [sub, rLines] = await Promise.all([elevenSubscriptionInfo(), renderLimitsLines()]);
  const eLines = elevenLimitsLines(sub);
  const text =
    `📊 Limitlar\n🕒 Yangilangan: ${fmtUz(Date.now())}\n\n` + eLines.join('\n') + '\n\n' + rLines.join('\n');
  const rows = [
    [{ text: '🔄 Yangilash', callback_data: 'lim:0' }],
    [{ text: BTN_BACK, callback_data: 'limb' }],
  ];
  limitsCache = { t: Date.now(), text, rows };
  return { text, rows };
}

async function showLimitsPanel(chatId, notice) {
  mode.set(chatId, 'admin');
  const c = await limitsContent();
  await bot.sendMessage(chatId, (notice ? notice + '\n\n' : '') + c.text, {
    reply_markup: { inline_keyboard: c.rows },
  });
}

// ---------- Admin: hisob raqam orqali foydalanuvchini topish va boshqarish ----------
function accAdminUidByNo(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return null;
  for (const [uid, no] of accountNos) {
    if (String(no) === digits) return Number(uid);
  }
  return null;
}

async function askAccAdminLookup(chatId, notice) {
  mode.set(chatId, 'admin_accno');
  accAdminTarget.delete(Number(chatId));
  await bot.sendMessage(
    chatId,
    (notice ? notice + '\n\n' : '') +
      `🔎 Hisob raqam orqali\n\n` +
      `💳 Foydalanuvchining hisob raqamini yuboring.\n` +
      `✍️ Raqamni yozib yuboring. Namuna: 12345678`,
    kb([[{ text: BTN_BACK }]])
  );
}

function accAdminProfileContent(uid, notice) {
  uid = Number(uid);
  const u = users.get(uid);
  const no = accountNos.get(uid) || '';
  const bal = accountBalance(uid);
  const blocked = accountBlocked.has(uid);
  let last = null;
  for (const d of accountDeposits) {
    if (Number(d.uid) === uid && d.status === 'approved' && !d.wd) {
      const t = Number(d.t) || 0;
      if (!last || t > last.t) last = { t, amount: Number(d.amount) || 0 };
    }
  }
  for (const tr of accountTransfers) {
    if (Number(tr.uid) === uid && !tr.wd) {
      const t = Number(tr.t) || 0;
      if (!last || t > last.t) last = { t, amount: Number(tr.amount) || 0 };
    }
  }
  const text =
    (notice ? notice + '\n\n' : '') +
    `👤 Foydalanuvchi profili\n\n` +
    `🆔 ID: ${uid}\n` +
    `👤 Ism: ${u ? u.first_name || 'Nomsiz' : 'Nomsiz'}\n` +
    (u && u.username ? `🔗 Username: @${u.username}\n` : '') +
    `💳 Hisob raqami: ${no}\n` +
    `💵 Hisob raqamidagi pul: ${fmtSom(bal)} so'm\n` +
    `🚦 Holati: ${blocked ? '🚫 vaqtincha bloklangan' : '✅ faol'}\n` +
    `🎁 Referal hisobi: ${fmtSom(availableBalance(uid))} so'm\n` +
    (last ? `📥 Oxirgi tushirilgan pul: ${fmtSom(last.amount)} so'm (${fmtUz(last.t)})\n` : '') +
    (blocked ? `\n⚠️ Blok ochilmaguncha pul o'tkazish va yechish ishlamaydi.` : '');
  const rows = [
    [{ text: "💸 Hisob raqamga pul o'tkazish", callback_data: `accadm_add:${uid}` }],
    [{ text: blocked ? '✅ Blokdan chiqarish' : '🚫 Hisob raqamni vaqtincha bloklash', callback_data: `accadm_blk:${uid}` }],
    [{ text: "📤 Hisob raqamdan pul yechish", callback_data: `accadm_wd:${uid}` }],
    [{ text: '⬅️ Ortga', callback_data: 'accadm_ask:0' }],
  ];
  return { text, rows };
}

async function showAccAdminProfile(chatId, uid, notice) {
  mode.set(chatId, 'admin');
  const c = accAdminProfileContent(uid, notice);
  await bot.sendMessage(chatId, c.text, { reply_markup: { inline_keyboard: c.rows } });
}

function sortedUsers() {
  return [...users.values()].sort((a, b) => a.firstSeen - b.firstSeen);
}

function selectedUser(page, idx) {
  return sortedUsers()[Number(page) * USERS_PAGE + Number(idx)] || null;
}

function usersListContent(page, prefix = 'aus') {
  const all = sortedUsers();
  const totalPages = Math.max(1, Math.ceil(all.length / USERS_PAGE));
  page = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
  const slice = all.slice(page * USERS_PAGE, page * USERS_PAGE + USERS_PAGE);
  let text = `👥 Foydalanuvchilar\n\nJami: ${all.length} ta\nBloklangan: ${blockedUsers.size} ta\nAdminlar: ${admins.size} ta\n`;
  if (!all.length) {
    text += '\nHozircha foydalanuvchilar yo\'q.';
    return { text, rows: [], page };
  }
  text += '\n';
  slice.forEach((u, i) => {
    const n = page * USERS_PAGE + i + 1;
    const tags = [];
    if (isSuper(u.id)) tags.push('bosh admin');
    else if (admins.has(u.id)) tags.push('admin');
    if (blockedUsers.has(u.id)) tags.push('bloklangan');
    text += `${n}. ${userLabel(u)} — ID: ${u.id}${tags.length ? ' [' + tags.join(', ') + ']' : ''}\n`;
  });
  const rows = [];
  let row = [];
  slice.forEach((_, i) => {
    row.push({ text: String(page * USERS_PAGE + i + 1), callback_data: `${prefix}:${page}:${i}` });
    if (row.length === 5) {
      rows.push(row);
      row = [];
    }
  });
  if (row.length) rows.push(row);
  if (totalPages > 1) {
    rows.push([
      { text: '⬅️', callback_data: `aul:${prefix}:${page - 1}` },
      { text: `${page + 1}/${totalPages}`, callback_data: 'anoop' },
      { text: '➡️', callback_data: `aul:${prefix}:${page + 1}` },
    ]);
  }
  return { text, rows, page };
}

async function sendUsersList(chatId, page, hint, prefix = 'aus') {
  const c = usersListContent(page, prefix);
  const text = hint ? `${hint}\n\n${c.text}` : c.text;
  await bot.sendMessage(chatId, text, c.rows.length ? { reply_markup: { inline_keyboard: c.rows } } : {});
}

function userCardContent(page, idx, notice) {
  const u = selectedUser(page, idx);
  if (!u) return null;
  const adminFlag = admins.has(u.id);
  const superFlag = isSuper(u.id);
  const n = Number(page) * USERS_PAGE + Number(idx) + 1;
  let text =
    `👤 Foydalanuvchi #${n}\n\n` +
    `Ism: ${u.first_name || 'Nomsiz'}\n` +
    (u.username ? `Username: @${u.username}\n` : '') +
    `ID: ${u.id}\n` +
    `Holati: ${blockedUsers.has(u.id) ? '🚫 bloklangan' : '✅ faol'}\n` +
    `Admin: ${superFlag ? '👑 bosh admin' : adminFlag ? '🛡 admin' : 'yo\'q'}\n` +
    `Majburiy obuna: ${isExempt(u.id) ? '🕊 xalos qilingan' : '📌 talab qilinadi'}`;
  if (notice) text = `${notice}\n\n${text}`;
  const rows = [];
  if (!superFlag) {
    rows.push([{ text: blockedUsers.has(u.id) ? '✅ Blokdan chiqarish' : '🚫 Bloklash', callback_data: `aub:${page}:${idx}` }]);
    rows.push([{ text: adminFlag ? '👑 Adminlikdan bo\'shatish' : '👑 Admin etib tayinlash', callback_data: `aua:${page}:${idx}` }]);
    if (!adminFlag) rows.push([{ text: exemptUsers.has(u.id) ? '📌 Majburiy obunalarni tiklash' : '🕊 Majburiy obunalardan xalos qilish', callback_data: `aue:${page}:${idx}` }]);
    rows.push([{ text: BTN_MSG, callback_data: `aum:${page}:${idx}` }]);
  }
  if (adminFlag) rows.push([{ text: BTN_PERMS, callback_data: `aur:${page}:${idx}` }]);
  rows.push([{ text: BTN_BACK, callback_data: `aul:aus:${page}` }]);
  return { text, rows };
}

function fmtUz(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts) + 5 * 60 * 60 * 1000); // O'zbekiston vaqti (UTC+5)
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function eventLine(e) {
  const u = users.get(Number(e.id));
  const who = u ? userLabel(u) : `ID: ${e.id}`;
  let mark = e.type === 'in' ? '➕ kirdi' : '➖ chiqdi';
  if (e.type === 'in' && e.reason === 'qaytdi') mark = '🔄 qaytdi';
  else if (e.type === 'in' && e.reason === 'yangi') mark = '🆕 yangi';
  else if (e.type === 'out' && e.reason === 'admin') mark = '🚫 bloklandi';
  else if (e.type === 'out' && e.reason === 'blocked') mark = '🚪 botni blokladi';
  return `${fmtUz(e.t)} — ${mark}: ${who} (ID: ${e.id})`;
}

function totalTextsCount() {
  let n = 0;
  for (const arr of history.values()) n += arr.length;
  return n;
}

function totalUsageCount() {
  let n = 0;
  for (const arr of usage.values()) n += arr.length;
  return n;
}

function usageTotals() {
  const counts = new Map(); // f -> { n, users: Set }
  for (const [id, arr] of usage) {
    for (const e of arr) {
      let c = counts.get(e.f);
      if (!c) {
        c = { n: 0, users: new Set() };
        counts.set(e.f, c);
      }
      c.n++;
      c.users.add(Number(id));
    }
  }
  return [...counts.entries()]
    .map(([f, c]) => ({ f, n: c.n, users: c.users.size }))
    .sort((a, b) => b.n - a.n);
}

function recentUsage(limit = 12) {
  const all = [];
  for (const [id, arr] of usage) {
    for (const e of arr) all.push({ id: Number(id), t: e.t, f: e.f, d: e.d });
  }
  all.sort((a, b) => b.t - a.t);
  return all.slice(0, limit);
}

function usageWho(id) {
  const u = users.get(Number(id));
  if (!u) return `ID: ${id}`;
  return u.username ? `@${u.username}` : u.first_name || 'Nomsiz';
}

function recentUsageLine(e) {
  const d = String(e.d || '').replace(/\s+/g, ' ').trim();
  return `${fmtUz(e.t)} — ${usageLabel(e.f)}: ${usageWho(e.id)}${d ? ' — ' + (d.length > 60 ? d.slice(0, 60) + '…' : d) : ''}`;
}

function statsSummaryLines() {
  const todayStart = Date.now() - 24 * 60 * 60 * 1000;
  const inToday = events.filter((e) => e.type === 'in' && e.t >= todayStart).length;
  const outToday = events.filter((e) => e.type === 'out' && e.t >= todayStart).length;
  const totalIn = events.filter((e) => e.type === 'in').length;
  const totalOut = events.filter((e) => e.type === 'out').length;
  let text =
    `👥 Jami foydalanuvchilar: ${users.size} ta\n` +
    `🆕 Kirdi (24 soat): ${inToday} ta · (jami: ${totalIn} ta)\n` +
    `🚪 Chiqdi (24 soat): ${outToday} ta · (jami: ${totalOut} ta)\n` +
    `🚫 Bloklangan: ${blockedUsers.size} ta\n` +
    `🎤 Yozilgan matnlar: ${totalTextsCount()} ta\n`;
  const totals = usageTotals();
  if (totals.length) {
    text += `📈 Xizmatlardan foydalanish: ${totalUsageCount()} ta\n`;
    for (const x of totals) text += `   • ${usageLabel(x.f)}: ${x.n} ta\n`;
  }
  return text;
}

function statsListContent(page) {
  const all = sortedUsers();
  const totalPages = Math.max(1, Math.ceil(all.length / USERS_PAGE));
  page = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
  const slice = all.slice(page * USERS_PAGE, page * USERS_PAGE + USERS_PAGE);
  let text = `📊 Statistika\n\n${statsSummaryLines()}\n🕒 So'nggi kirdi/chiqdi:\n`;
  const recent = events.slice(-12).reverse();
  text += recent.length ? recent.map(eventLine).join('\n') : 'Hozircha yozuvlar yo\'q.';
  if (!all.length) {
    text += '\n\nFoydalanuvchilar hali yo\'q.';
    return { text, rows: [[{ text: BTN_BACK, callback_data: 'astb' }]], page };
  }
  text += `\n\n👥 Foydalanuvchilar ro'yxati (${all.length} ta):\n`;
  slice.forEach((u, i) => {
    const n = page * USERS_PAGE + i + 1;
    const cnt = (history.get(u.id) || []).length;
    const tags = [];
    if (isSuper(u.id)) tags.push('bosh admin');
    else if (admins.has(u.id)) tags.push('admin');
    if (blockedUsers.has(u.id)) tags.push('bloklangan');
    if (leftUsers.has(u.id)) tags.push('chiqqan');
    text += `${n}. ${userLabel(u)} — ID: ${u.id} · matnlar: ${cnt}${tags.length ? ' [' + tags.join(', ') + ']' : ''}\n`;
  });
  text += '\nMatnlar va ovozlarni ko\'rish uchun raqamni bosing:';
  const rows = [];
  let row = [];
  slice.forEach((_, i) => {
    row.push({ text: String(page * USERS_PAGE + i + 1), callback_data: `astu:${page}:${i}` });
    if (row.length === 5) {
      rows.push(row);
      row = [];
    }
  });
  if (row.length) rows.push(row);
  if (totalPages > 1) {
    rows.push([
      { text: '⬅️', callback_data: `ast:${page - 1}` },
      { text: `${page + 1}/${totalPages}`, callback_data: 'anoop' },
      { text: '➡️', callback_data: `ast:${page + 1}` },
    ]);
  }
  rows.push([{ text: BTN_BACK, callback_data: 'astb' }]);
  return { text, rows, page };
}

function statsUserTextsContent(page, idx, tpage) {
  const u = selectedUser(page, idx);
  if (!u) return null;
  const all = (history.get(u.id) || []).slice().reverse();
  const totalPages = Math.max(1, Math.ceil(all.length / USERS_PAGE));
  tpage = Math.max(0, Math.min(Number(tpage) || 0, totalPages - 1));
  const slice = all.slice(tpage * USERS_PAGE, tpage * USERS_PAGE + USERS_PAGE);
  const totalVoices = history.get(u.id) || [];
  let text =
    `👤 ${userLabel(u)}\n` +
    `ID: ${u.id}\n` +
    `Kirdi: ${fmtUz(u.firstSeen)}\n` +
    `Oxirgi faollik: ${fmtUz(u.lastSeen)}\n` +
    `Holati: ${blockedUsers.has(u.id) ? '🚫 bloklangan' : leftUsers.has(u.id) ? '🚪 chiqqan' : '✅ faol'}\n` +
    `🎤 Yozgan matnlari: ${totalVoices.length} ta\n\n`;
  if (!all.length) {
    text += 'Bu foydalanuvchi hali matn yozmagan.\n';
  } else {
    text += 'Matn va uning ovozini olish uchun raqamni bosing:\n';
    slice.forEach((h, i) => {
      const n = tpage * USERS_PAGE + i + 1;
      const t = String(h.text || '').replace(/\s+/g, ' ').trim();
      text += `${n}. ${fmtUz(h.t)} — ${t.length > 60 ? t.slice(0, 60) + '…' : t}\n`;
    });
  }
  const rows = [];
  let row = [];
  slice.forEach((h, i) => {
    const gi = tpage * USERS_PAGE + i;
    row.push({ text: String(gi + 1), callback_data: `asv:${u.id}:${tpage}:${gi}` });
    if (row.length === 5) {
      rows.push(row);
      row = [];
    }
  });
  if (row.length) rows.push(row);
  if (totalPages > 1) {
    rows.push([
      { text: '⬅️', callback_data: `astu:${page}:${idx}:${tpage - 1}` },
      { text: `${tpage + 1}/${totalPages}`, callback_data: 'anoop' },
      { text: '➡️', callback_data: `astu:${page}:${idx}:${tpage + 1}` },
    ]);
  }
  rows.push([{ text: '📈 Xizmatlar tarixi', callback_data: `afsu:${page}:${idx}:0` }]);
  rows.push([{ text: BTN_BACK, callback_data: `ast:${page}` }]);
  return { text, rows };
}

async function sendStatsList(chatId, page, hint) {
  const c = statsListContent(page);
  const text = hint ? `${hint}\n\n${c.text}` : c.text;
  await bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: c.rows } });
}

// ---------- Xizmatlar statistikasi (barcha xizmatlar bo'yicha) ----------
function usageStatsContent(page) {
  const all = sortedUsers();
  const totalPages = Math.max(1, Math.ceil(all.length / USERS_PAGE));
  page = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
  const slice = all.slice(page * USERS_PAGE, page * USERS_PAGE + USERS_PAGE);
  const totals = usageTotals();
  let text =
    `📈 Xizmatlar statistikasi\n\n` +
    `Jami foydalanish: ${totalUsageCount()} ta\n`;
  if (!totals.length) {
    text += '\nHozircha xizmatlardan foydalanish qayd etilmagan.\n';
  } else {
    text += "\nXizmatlar bo'yicha:\n";
    for (const x of totals) text += `• ${usageLabel(x.f)}: ${x.n} ta (${x.users} foydalanuvchi)\n`;
  }
  text += "\n🕒 So'nggi foydalanish:\n";
  const recent = recentUsage(12);
  text += recent.length ? recent.map(recentUsageLine).join('\n') : "Hozircha yozuvlar yo'q.";
  if (!all.length) {
    text += '\n\nFoydalanuvchilar hali yo\'q.';
    return { text, rows: [[{ text: BTN_BACK, callback_data: 'astb' }]], page };
  }
  text += `\n\n👥 Foydalanuvchilar (${all.length} ta) — tarixini ko'rish uchun raqamni bosing:\n`;
  slice.forEach((u, i) => {
    const n = page * USERS_PAGE + i + 1;
    const cnt = (usage.get(u.id) || []).length;
    text += `${n}. ${userLabel(u)} — ID: ${u.id} · xizmatlar: ${cnt} ta\n`;
  });
  const rows = [];
  let row = [];
  slice.forEach((_, i) => {
    row.push({ text: String(page * USERS_PAGE + i + 1), callback_data: `afsu:${page}:${i}:0` });
    if (row.length === 5) {
      rows.push(row);
      row = [];
    }
  });
  if (row.length) rows.push(row);
  if (totalPages > 1) {
    rows.push([
      { text: '⬅️', callback_data: `afsp:${page - 1}` },
      { text: `${page + 1}/${totalPages}`, callback_data: 'anoop' },
      { text: '➡️', callback_data: `afsp:${page + 1}` },
    ]);
  }
  rows.push([{ text: BTN_BACK, callback_data: 'astb' }]);
  return { text, rows, page };
}

function userUsageContent(page, idx, upage) {
  const u = selectedUser(page, idx);
  if (!u) return null;
  const all = (usage.get(u.id) || []).slice().reverse();
  const totalPages = Math.max(1, Math.ceil(all.length / USERS_PAGE));
  upage = Math.max(0, Math.min(Number(upage) || 0, totalPages - 1));
  const slice = all.slice(upage * USERS_PAGE, upage * USERS_PAGE + USERS_PAGE);
  const counts = new Map();
  for (const e of all) counts.set(e.f, (counts.get(e.f) || 0) + 1);
  let text =
    `📈 ${userLabel(u)} — xizmatlar tarixi\n` +
    `ID: ${u.id}\n` +
    `Jami foydalanish: ${all.length} ta\n\n`;
  if (!all.length) {
    text += 'Bu foydalanuvchi hali xizmatlardan foydalanmagan.\n';
  } else {
    text += "Xizmatlar bo'yicha:\n";
    for (const [f, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
      text += `• ${usageLabel(f)}: ${n} ta\n`;
    }
    text += "\n🕒 Foydalanish tarixi (link/matnni alohida olish uchun raqamni bosing):\n";
    slice.forEach((e, i) => {
      const n = upage * USERS_PAGE + i + 1;
      const d = String(e.d || '').replace(/\s+/g, ' ').trim();
      text += `${n}. ${fmtUz(e.t)} — ${usageLabel(e.f)}${d ? ' — ' + (d.length > 70 ? d.slice(0, 70) + '…' : d) : ''}\n`;
    });
  }
  const rows = [];
  let row = [];
  slice.forEach((e, i) => {
    const gi = upage * USERS_PAGE + i;
    row.push({ text: String(gi + 1), callback_data: `afsd:${u.id}:${upage}:${gi}` });
    if (row.length === 5) {
      rows.push(row);
      row = [];
    }
  });
  if (row.length) rows.push(row);
  if (totalPages > 1) {
    rows.push([
      { text: '⬅️', callback_data: `afsu:${page}:${idx}:${upage - 1}` },
      { text: `${upage + 1}/${totalPages}`, callback_data: 'anoop' },
      { text: '➡️', callback_data: `afsu:${page}:${idx}:${upage + 1}` },
    ]);
  }
  rows.push([{ text: BTN_BACK, callback_data: `afsp:${page}` }]);
  return { text, rows };
}

function permsScreenContent(targetId, page, idx, viewerId) {
  const a = admins.get(Number(targetId));
  if (!a) return null;
  const u = users.get(Number(targetId));
  let text =
    `🛡 ${u ? userLabel(u) : targetId} — admin ruxsatlari\n\n` +
    '✅ belgilangan ruxsatlar amal qiladi. Ruxsatni yoqish yoki o\'chirish uchun ustiga bosing:';
  const list = PERMS.filter((p) => (p.id !== 'voicecover' && p.id !== 'accountops' && p.id !== 'limits') || isSuper(viewerId));
  const rows = list.map((p) => [
    { text: `${a.perms[p.id] ? CHECK : ''}${p.label}`, callback_data: `aup:${targetId}:${p.id}:${page}:${idx}` },
  ]);
  rows.push([{ text: BTN_BACK, callback_data: Number(page) < 0 ? 'apv' : `aus:${page}:${idx}` }]);
  return { text, rows };
}

async function sendAdminsPermList(chatId) {
  const ids = [...admins.keys()];
  if (!ids.length) {
    await bot.sendMessage(
      chatId,
      '🛡 Adminlar ro\'yxati\n\nHozircha adminlar yo\'q. Admin tayinlash uchun «👥 Foydalanuvchilar» bo\'limidan foydalanuvchini tanlang.'
    );
    return;
  }
  const rows = ids.map((id) => {
    const u = users.get(id);
    return [{ text: `🛡 ${u ? userLabel(u) : id}`, callback_data: `aurx:${id}` }];
  });
  await bot.sendMessage(chatId, '🛡 Adminlar ro\'yxati\n\nRuxsatlarini ko\'rish yoki o\'zgartirish uchun adminni tanlang:', {
    reply_markup: { inline_keyboard: rows },
  });
}

let botIdCache = null;
let botUsernameCache = null;
async function getBotId() {
  if (!botIdCache) {
    const me = await bot.getMe();
    botIdCache = me.id;
    botUsernameCache = me.username || botUsernameCache;
  }
  return botIdCache;
}

async function getBotUsername() {
  if (!botUsernameCache) {
    try {
      const me = await bot.getMe();
      botIdCache = me.id;
      botUsernameCache = me.username || null;
    } catch (e) {
      return null;
    }
  }
  return botUsernameCache;
}

function parseChannelInput(input) {
  let s = String(input || '').trim();
  if (/^-100\d+$/.test(s)) return { ref: s, link: s };
  if (/^@[A-Za-z0-9_]{4,}$/.test(s)) return { ref: s, link: 'https://t.me/' + s.slice(1) };
  let t = s.replace(/^https?:\/\//i, '').replace(/^(www\.)?(t\.me|telegram\.me|telegram\.dog)\//i, '');
  if (t === s) return null;
  t = t.replace(/^\/+/, '').split(/[?#]/)[0].replace(/\/+$/, '');
  if (/^\+/.test(t) || /^joinchat\//i.test(t) || /^c\//i.test(t)) return { invite: true };
  if (/^[A-Za-z0-9_]{4,}$/.test(t)) return { ref: '@' + t, link: 'https://t.me/' + t };
  return null;
}

async function showMandatoryPanel(chatId) {
  mode.set(chatId, 'admin_mand');
  pendingChannels.delete(chatId);
  let text = '📌 Majburiy obunalar\n\n';
  if (!channels.length) {
    text += 'Hozircha majburiy obunalar yo\'q.';
  } else {
    text += `Kanallar (${channels.length} ta):\n`;
    channels.forEach((c, i) => {
      text += `${i + 1}. ${c.title} — ${c.link}\n`;
    });
  }
  await bot.sendMessage(chatId, text, kb([[{ text: BTN_ADDCH }], [{ text: BTN_DELCH }], [{ text: BTN_BACK }]]));
}

async function handleAddChannelInput(chatId, raw) {
  const parsed = parseChannelInput(raw);
  if (!parsed) {
    await bot.sendMessage(
      chatId,
      '❌ Link noto\'g\'ri. Kanal yoki guruh linkini yuboring (masalan: https://t.me/kanal_nomi).'
    );
    return;
  }
  if (parsed.invite) {
    await bot.sendMessage(
      chatId,
      '❌ Maxfiy (invite) havolani tekshirib bo\'lmaydi. Ochiq kanal havolasini (https://t.me/nomi) yoki kanal ID raqamini yuboring.'
    );
    return;
  }
  if (channels.some((c) => c.ref.toLowerCase() === parsed.ref.toLowerCase())) {
    await bot.sendMessage(
      chatId,
      'ℹ️ Bu kanal allaqachon majburiy obunalar ro\'yxatida bor. Boshqa link yuboring yoki «⬅️ Ortga» tugmasini bosing.'
    );
    return;
  }
  pendingChannels.set(chatId, parsed);
  await bot.sendMessage(chatId, `Kanal havolasi: ${parsed.link}\n\nUshbu kanalni majburiy obuna sifatida qo\'shamizmi?`, {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Tasdiqlash', callback_data: 'mcok' },
          { text: '❌ Bekor qilish', callback_data: 'mcno' },
        ],
      ],
    },
  });
}

function channelsForDeleteContent() {
  let text = '🗑 Majburiy obunalarni o\'chirish\n\nQaysi kanalni olib tashlamoqchisiz? Raqamni bosing:';
  const rows = [];
  let row = [];
  channels.forEach((c, i) => {
    text += `\n${i + 1}. ${c.title} — ${c.link}`;
    row.push({ text: String(i + 1), callback_data: `mcd:${i}` });
    if (row.length === 5) {
      rows.push(row);
      row = [];
    }
  });
  if (row.length) rows.push(row);
  return { text, rows };
}

async function sendChannelsForDelete(chatId) {
  if (!channels.length) {
    await bot.sendMessage(chatId, 'Hozircha o\'chiriladigan majburiy obuna yo\'q.', kb([[{ text: BTN_ADDCH }], [{ text: BTN_BACK }]]));
    return;
  }
  const c = channelsForDeleteContent();
  await bot.sendMessage(chatId, c.text, { reply_markup: { inline_keyboard: c.rows } });
}

async function checkSubscribed(userId) {
  if (isExempt(userId)) return true;
  if (!channels.length) return true;
  for (const ch of channels) {
    try {
      const m = await bot.getChatMember(ch.ref, userId);
      const st = m.status;
      const ok = st === 'creator' || st === 'administrator' || st === 'member' || (st === 'restricted' && m.is_member);
      if (!ok) return false;
    } catch (e) {
      return false;
    }
  }
  if (!subscribedOnce.has(Number(userId))) {
    subscribedOnce.add(Number(userId));
    scheduleSave();
  }
  return true;
}

function subChannelRows() {
  return channels
    .filter((c) => /^https?:\/\//i.test(c.link || ''))
    .map((c) => [{ text: c.title || c.link, url: c.link }]);
}

function subKeyboard() {
  const rows = subChannelRows();
  rows.push([{ text: '✅ Tekshirish', callback_data: 'subchk' }]);
  return { inline_keyboard: rows };
}

async function sendSubscriptionPrompt(chatId) {
  const left = subscribedOnce.has(Number(chatId));
  let text = left
    ? '❌ Kechirasiz, siz bizning kanaldan tark etdingiz. Iltimos, qaytadan obuna bo\'ling.\n\n'
    : '📌 Botdan foydalanish uchun quyidagi kanal(lar)ga obuna bo\'ling.\n\n';
  text += 'Kanal tugmasini bosing va unga obuna bo\'ling. So\'ng «✅ Tekshirish» tugmasini bosing.';
  await bot.sendMessage(chatId, text, { reply_markup: subKeyboard() }).catch(() => {});
}

async function handleSubCheck(chatId, msg, answer) {
  if (isBlocked(chatId)) {
    await answer({ text: 'Siz botdan bloklangansiz.' });
    return;
  }
  if (!channels.length) {
    await answer({ text: 'Majburiy obunalar yo\'q.' });
    await bot.editMessageText('Majburiy obunalar yo\'q. Botdan foydalanishingiz mumkin.', {
      chat_id: chatId,
      message_id: msg.message_id,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => {});
    return;
  }
  const ok = await checkSubscribed(chatId);
  if (ok) {
    await answer({ text: 'Rahmat!' });
    await bot.editMessageText('✅ Rahmat, obuna bo\'ldingiz! Omad sizga. Endi botdan foydalanishingiz mumkin.', {
      chat_id: chatId,
      message_id: msg.message_id,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => {});
  } else {
    const left = subscribedOnce.has(Number(chatId));
    const t = left
      ? '❌ Kechirasiz, siz bizning kanaldan tark etdingiz. Iltimos, qayta obuna bo\'ling va «✅ Tekshirish» tugmasini bosing.'
      : '❌ Kechirasiz, siz hali kanal(lar)ga obuna bo\'lmagansiz. Iltimos, obuna bo\'lib «✅ Tekshirish» tugmasini bosing.';
    await answer({ text: 'Hali obuna emassiz.' });
    await bot.editMessageText(t, {
      chat_id: chatId,
      message_id: msg.message_id,
      reply_markup: subKeyboard(),
    }).catch(() => {});
  }
}

async function broadcastMessage(adminChatId, sourceMsgId) {
  let ok = 0;
  let fail = 0;
  const ids = [...users.keys()];
  for (const uid of ids) {
    try {
      await bot.copyMessage(uid, adminChatId, sourceMsgId);
      ok++;
    } catch (e) {
      fail++;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  await bot
    .sendMessage(adminChatId, `✅ E\'lon yuborildi.\n\nYetkazildi: ${ok} ta\nXato: ${fail} ta`, adminKeyboardFor(adminChatId))
    .catch(() => {});
}

function startMessageTo(chatId, targetId) {
  const u = users.get(Number(targetId));
  adminMsgTarget.set(chatId, Number(targetId));
  mode.set(chatId, 'admin_msg');
  return bot.sendMessage(chatId, `Xabarni yozing. Habaringiz ${u ? userLabel(u) : targetId} ga boradi.`, kb([[{ text: BTN_BACK }]]));
}

const NO_PERM_TEXT = '⛔ Sizda bu amal uchun ruxsat yo\'q.';

// ---------- Takliflar va murojaatlar ----------
function feedbackKeyboard() {
  return kb([[{ text: BTN_FB_SUGGEST }], [{ text: BTN_FB_REQUEST }], [{ text: BTN_BACK }]]);
}

// ---------- Botni ulashish va hisob ----------
async function showShareMenu(chatId) {
  mode.set(chatId, 'main');
  const username = await getBotUsername();
  if (!username) {
    await bot.sendMessage(chatId, '❌ Havolani tayyorlab bo\'lmadi. Birozdan keyin urinib ko\'ring.', mainKeyboardFor(chatId));
    return;
  }
  const link = `https://t.me/${username}?start=ref_${chatId}`;
  const shareText = 'Matnni ovozga aylantiradigan, rasmlardan PDF yasaydigan va musiqa, video yuklab beradigan bot. Sinab ko\'ring!';
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`;
  const text =
    `🔗 Botni ulashish\n\n` +
    `Sizning shaxsiy referal havolangiz:\n${link}\n\n` +
    `Bu havolani do'stlaringizga yuboring:\n` +
    `• do'st havola orqali kiradi va /start bosadi — u sizning taklifingiz bilan qo'shiladi;\n` +
    `• do'st botning biror xizmatidan bir marta foydalansa — hisobingizga ${fmtSom(REF_REWARD)} so'm qo'shiladi.\n\n` +
    `Faqat start bosib, keyin botni o'chirib tashlaganlar hisoblanmaydi.`;
  await bot.sendMessage(chatId, text, {
    reply_markup: { inline_keyboard: [[{ text: '📤 Do\'stlarga yuborish', url: shareUrl }], [{ text: '💰 Mening hisobim', callback_data: 'acco' }]] },
  });
}

async function showAccount(chatId) {
  mode.set(chatId, 'main');
  wdPending.delete(chatId);
  const st = referralStats(chatId);
  const withdrawn = withdrawnTotal(chatId);
  const spent = balanceSpent(chatId);
  const balance = availableBalance(chatId);
  const accNo = accountNoFor(chatId);
  const accBal = accountBalance(chatId);
  const text =
    `💰 Mening hisobim\n\n` +
    `💳 Hisob raqamim: <code>${escHtml(accNo)}</code>\n` +
    `👆 Raqamni bir marta bosing — nusxa olinadi.\n\n` +
    (accountBlocked.has(Number(chatId)) ? `🚫 Hisob raqami vaqtincha bloklangan. Administrator bilan bog'laning.\n\n` : '') +
    `💵 Hisob raqamidagi pul: ${fmtSom(accBal)} so'm\n` +
    `ℹ️ Bu pul faqat paket va ovoz almashtirishga ishlatiladi. Uni yechib bo'lmaydi.\n\n` +
    `👥 Taklif qilgan do'stlarim: ${st.total} ta\n` +
    `✅ Faol do'stlar: ${st.active} ta\n` +
    `⏳ Faol bo'lmagan do'stlar: ${st.inactive} ta\n` +
    (st.gone ? `🚫 Botni o'chirib tashlaganlar: ${st.gone} ta (hisoblanmaydi)\n` : '') +
    `\n💵 Referal hisobim: ${fmtSom(balance)} so'm\n` +
    (withdrawn ? `💸 Yechib olingan: ${fmtSom(withdrawn)} so'm\n` : '') +
    (spent ? `📦 Paketlarga sarflangan: ${fmtSom(spent)} so'm\n` : '') +
    `ℹ️ Referal pulni yechib olish yoki hisob raqamiga o'tkazish mumkin.\n` +
    `Har bir faol do'st uchun ${fmtSom(REF_REWARD)} so'm beriladi.`;
  await bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: BTN_DEPOSIT, callback_data: 'depstart:0' }],
        [{ text: '📥 Referal pulni hisob raqamga o\'tkazish', callback_data: 'accxfer:0' }],
        [{ text: BTN_WITHDRAW, callback_data: 'wdr' }],
        [{ text: '📋 Hisob raqamni nusxalash', copy_text: { text: accNo } }],
        [{ text: '🔄 Yangilash', callback_data: 'acco' }, { text: '⬅️ Ortga', callback_data: 'backmain:0' }],
      ],
    },
  });
}

// Pul tushirish: avval hisob raqamini so'raymiz
async function startDepositFlow(chatId) {
  if (accountBlocked.has(Number(chatId))) {
    await bot.sendMessage(
      chatId,
      `🚫 Hisob raqamingiz vaqtincha bloklangan.\n\nPul tushirish vaqtincha to'xtatilgan. Administrator bilan bog'laning.`,
      kb([[{ text: BTN_BACK }]])
    );
    return;
  }
  mode.set(chatId, 'dep_acc');
  depositPick.delete(Number(chatId));
  coverBuyAt.delete(Number(chatId));
  ttsPick.delete(Number(chatId));
  await bot.sendMessage(
    chatId,
    `💰 Pul tushirish\n\n` +
      `💳 Hisob raqamingizni yuboring.\n` +
      `ℹ️ Hisob raqamingizni «${BTN_ACCOUNT}» bo'limidan olasiz.\n` +
      `✍️ Raqamni yozib yuboring. Namuna: 12345678`,
    kb([[{ text: BTN_ACCOUNT }], [{ text: BTN_BACK }]])
  );
}

async function handleAccountInput(msg, chatId, raw) {
  const m = mode.get(chatId) || '';
  if (m === 'dep_acc') {
    if (raw === BTN_BACK) {
      mode.set(chatId, 'main');
      await bot.sendMessage(chatId, 'Bosh menyu. Tugmalardan birini tanlang:', mainKeyboardFor(chatId));
      return true;
    }
    if (raw === BTN_ACCOUNT) return false;
    if (accountBlocked.has(Number(chatId))) {
      mode.set(chatId, 'main');
      await bot.sendMessage(
        chatId,
        `🚫 Hisob raqamingiz vaqtincha bloklangan.\n\nPul tushirish vaqtincha to'xtatilgan. Administrator bilan bog'laning.`,
        mainKeyboardFor(chatId)
      );
      return true;
    }
    const digits = String(raw).replace(/\D/g, '');
    const own = accountNoFor(chatId);
    if (!digits || digits !== own) {
      await bot.sendMessage(
        chatId,
        `❌ Hisob raqami noto'g'ri.\n\nHisob raqamingizni «${BTN_ACCOUNT}» bo'limidan oling va qayta yuboring.`,
        kb([[{ text: BTN_ACCOUNT }], [{ text: BTN_BACK }]])
      );
      return true;
    }
    mode.set(chatId, 'main');
    const rows = [];
    for (let i = 0; i < DEPOSIT_AMOUNTS.length; i += 2) {
      rows.push(DEPOSIT_AMOUNTS.slice(i, i + 2).map((a) => ({ text: `💵 ${fmtSom(a)} so'm`, callback_data: `depamt:${a}` })));
    }
    rows.push([{ text: '⬅️ Ortga', callback_data: 'depback:0' }]);
    await bot.sendMessage(chatId, `✅ Hisob raqami tasdiqlandi: ${own}\n\n💰 Kerakli summani tanlang:`, {
      reply_markup: { inline_keyboard: rows },
    });
    return true;
  }
  if (m === 'acc_xfer') {
    if (raw === BTN_BACK) {
      await showAccount(chatId);
      return true;
    }
    if (accountBlocked.has(Number(chatId))) {
      await bot.sendMessage(
        chatId,
        `🚫 Hisob raqamingiz vaqtincha bloklangan.\n\nO'tkazma vaqtincha to'xtatilgan. Administrator bilan bog'laning.`,
        kb([[{ text: '⬅️ Ortga' }]])
      );
      return true;
    }
    const amount = Number(String(raw).replace(/[^\d]/g, ''));
    const avail = availableBalance(chatId);
    if (!amount || amount < 1000) {
      await bot.sendMessage(chatId, `❌ Kamida 1 000 so'm kiriting.\n\n💵 Mavjud referal hisobingiz: ${fmtSom(avail)} so'm.`, kb([[{ text: BTN_BACK }]]));
      return true;
    }
    if (amount > avail) {
      await bot.sendMessage(chatId, `❌ Referal hisobingizda buncha pul yo'q.\n\n💵 Mavjud: ${fmtSom(avail)} so'm.`, kb([[{ text: BTN_BACK }]]));
      return true;
    }
    accountTransfers.push({ t: Date.now(), uid: Number(chatId), amount });
    if (accountTransfers.length > 5000) accountTransfers.splice(0, accountTransfers.length - 5000);
    scheduleSave();
    mode.set(chatId, 'main');
    await bot.sendMessage(
      chatId,
      `✅ ${fmtSom(amount)} so'm referal hisobingizdan hisob raqamiga o'tkazildi.\n\n💵 Hisob raqamidagi pul: ${fmtSom(accountBalance(chatId))} so'm`,
      mainKeyboardFor(chatId)
    );
    await showAccount(chatId);
    return true;
  }
  return false;
}

async function showAccountOld(chatId) {
  mode.set(chatId, 'main');
  wdPending.delete(chatId);
  const st = referralStats(chatId);
  const withdrawn = withdrawnTotal(chatId);
  const spent = balanceSpent(chatId);
  const balance = availableBalance(chatId);
  const text =
    `💰 Mening hisobim\n\n` +
    `👥 Taklif qilgan do'stlarim: ${st.total} ta\n` +
    `✅ Faol do'stlar: ${st.active} ta\n` +
    `⏳ Faol bo'lmagan do'stlar: ${st.inactive} ta\n` +
    (st.gone ? `🚫 Botni o'chirib tashlaganlar: ${st.gone} ta (hisoblanmaydi)\n` : '') +
    `\n💵 Hisobim: ${fmtSom(balance)} so'm\n` +
    (withdrawn ? `💸 Yechib olingan: ${fmtSom(withdrawn)} so'm\n` : '') +
    (spent ? `📦 Paketlarga sarflangan: ${fmtSom(spent)} so'm\n` : '') +
    `Pulni yechib olish yoki «🛒 Paket sotib olish» bo'limida paketga almashtirish mumkin.\n` +
    `Har bir faol do'st uchun ${fmtSom(REF_REWARD)} so'm beriladi.`;
  await bot.sendMessage(chatId, text, {
    reply_markup: {
      inline_keyboard: [[{ text: BTN_WITHDRAW, callback_data: 'wdr' }], [{ text: '🔄 Yangilash', callback_data: 'acco' }]],
    },
  });
}

async function askWithdrawAmount(chatId) {
  mode.set(chatId, 'wd_amount');
  wdPending.delete(chatId);
  await bot.sendMessage(
    chatId,
    `💸 Yechib olish\n\nYechib olmoqchi bo'lgan miqdorni yozing.\nNamuna: 40000\n\nMinimal miqdor: ${fmtSom(WD_MIN)} so'm.`,
    kb([[{ text: BTN_BACK }]])
  );
}

async function askWithdrawMethod(chatId, amount) {
  mode.set(chatId, 'wd_method');
  wdPending.set(chatId, amount);
  await bot.sendMessage(
    chatId,
    `💸 Miqdor: ${fmtSom(amount)} so'm\n\nQanday usulda olmoqchisiz? Kerakli tugmani tanlang:`,
    kb([[{ text: BTN_WD_CARD }, { text: BTN_WD_PHONE }], [{ text: BTN_BACK }]])
  );
}

async function submitWithdrawal(chatId, method, target) {
  const amount = Number(wdPending.get(chatId)) || 0;
  wdPending.delete(chatId);
  mode.set(chatId, 'main');
  if (!amount || amount < WD_MIN) {
    await askWithdrawAmount(chatId);
    return;
  }
  const avail = availableBalance(chatId);
  if (amount > avail) {
    await bot.sendMessage(
      chatId,
      `❌ Hisobingizda yetarli mablag' yo'q.\n\nYechib olinadigan balans: ${fmtSom(avail)} so'm.`,
      mainKeyboardFor(chatId)
    );
    return;
  }
  const w = { t: Date.now(), uid: Number(chatId), amount, method, target, status: 'pending' };
  withdrawals.push(w);
  if (withdrawals.length > 5000) withdrawals.splice(0, withdrawals.length - 5000);
  scheduleSave();
  console.log('Yechib olish so\'rovi:', chatId, amount, method, target);
  const u = users.get(Number(chatId));
  const label = method === 'card' ? '💳 Karta' : '📱 Telefon raqam';
  const header =
    `💸 Yangi yechib olish so'rovi\n\n` +
    `👤 Kimdan: ${u ? userLabel(u) : 'Nomsiz'}\n` +
    `🆔 ID: ${chatId}\n` +
    `💵 Summa: ${fmtSom(amount)} so'm\n` +
    `${label}: ${target}\n` +
    `🕒 Vaqt: ${fmtUz(w.t)}`;
  const adminIds = new Set([SUPER_ADMIN, ...admins.keys()]);
  for (const aid of adminIds) {
    try {
      await bot.sendMessage(aid, header);
    } catch (e) {
      console.error('Yechib olish xabari xato:', aid, e.message);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  await bot.sendMessage(
    chatId,
    `✅ Yechib olish so'rovingiz qabul qilindi.\n\n💵 Summa: ${fmtSom(amount)} so'm\n${label}: ${target}\n\nSo'rov adminlarga yuborildi. Tez orada siz bilan bog'lanadilar.`,
    mainKeyboardFor(chatId)
  );
}

async function handleWithdrawInput(msg, chatId, raw) {
  const m = mode.get(chatId) || '';
  if (!m.startsWith('wd_')) return false;
  if (m === 'wd_amount') {
    if (raw === BTN_BACK) {
      await showAccount(chatId);
      return true;
    }
    const amount = Number(String(raw).replace(/[^\d]/g, ''));
    if (!amount) {
      await bot.sendMessage(chatId, 'Iltimos, faqat raqam yozing. Namuna: 40000', kb([[{ text: BTN_BACK }]]));
      return true;
    }
    if (amount < WD_MIN) {
      await bot.sendMessage(
        chatId,
        `❌ ${fmtSom(WD_MIN)} so'mdan kam miqdorni yechib bo'lmaydi.\n\nMinimal yechib olish miqdori: ${fmtSom(WD_MIN)} so'm. Kattaroq miqdorni yozing.`,
        kb([[{ text: BTN_BACK }]])
      );
      return true;
    }
    const avail = availableBalance(chatId);
    if (amount > avail) {
      await bot.sendMessage(
        chatId,
        `❌ Hisobingizda buncha mablag' yo'q.\n\nYechib olinadigan balans: ${fmtSom(avail)} so'm.`,
        kb([[{ text: BTN_BACK }]])
      );
      return true;
    }
    await askWithdrawMethod(chatId, amount);
    return true;
  }
  if (m === 'wd_method') {
    if (raw === BTN_BACK) {
      await askWithdrawAmount(chatId);
      return true;
    }
    if (raw === BTN_WD_CARD) {
      mode.set(chatId, 'wd_card');
      await bot.sendMessage(
        chatId,
        '💳 Iltimos, kartani yozing va yuboring.\n\nNamuna: 1234 1234 1234 1234',
        kb([[{ text: BTN_BACK }]])
      );
      return true;
    }
    if (raw === BTN_WD_PHONE) {
      mode.set(chatId, 'wd_phone');
      await bot.sendMessage(
        chatId,
        '📱 Iltimos, telefon raqamni yozing va yuboring.\n\nNamuna: +998 90 123 45 67',
        kb([[{ text: BTN_BACK }]])
      );
      return true;
    }
    const amount = wdPending.get(chatId);
    if (!amount) {
      await askWithdrawAmount(chatId);
      return true;
    }
    await bot.sendMessage(
      chatId,
      'Tugmalardan birini tanlang:',
      kb([[{ text: BTN_WD_CARD }, { text: BTN_WD_PHONE }], [{ text: BTN_BACK }]])
    );
    return true;
  }
  if (m === 'wd_card') {
    if (raw === BTN_BACK) {
      const a = wdPending.get(chatId);
      if (a) await askWithdrawMethod(chatId, a);
      else await askWithdrawAmount(chatId);
      return true;
    }
    const digits = String(raw).replace(/\D/g, '');
    if (digits.length !== 16) {
      await bot.sendMessage(
        chatId,
        "❌ Karta raqami 16 xonali bo'lishi kerak.\n\nNamuna: 1234 1234 1234 1234",
        kb([[{ text: BTN_BACK }]])
      );
      return true;
    }
    await submitWithdrawal(chatId, 'card', digits.replace(/(.{4})/g, '$1 ').trim());
    return true;
  }
  if (m === 'wd_phone') {
    if (raw === BTN_BACK) {
      const a = wdPending.get(chatId);
      if (a) await askWithdrawMethod(chatId, a);
      else await askWithdrawAmount(chatId);
      return true;
    }
    const digits = String(raw).replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) {
      await bot.sendMessage(
        chatId,
        "❌ Telefon raqam noto'g'ri.\n\nNamuna: +998 90 123 45 67",
        kb([[{ text: BTN_BACK }]])
      );
      return true;
    }
    await submitWithdrawal(chatId, 'phone', String(raw).trim());
    return true;
  }
  return false;
}

async function showFeedbackMenu(chatId) {
  mode.set(chatId, 'fb');
  fbPending.delete(chatId);
  await bot.sendMessage(
    chatId,
    '📨 Takliflar va murojaatlar\n\nNimani yubormoqchisiz? Kerakli tugmani tanlang, keyin xabaringizni yozing:',
    feedbackKeyboard()
  );
}

async function sendFeedbackToAdmins(msg, chatId, kind) {
  const isSug = kind === 'taklif';
  const title = isSug ? '💡 Yangi taklif' : '❗ Yangi murojaat';
  const u = users.get(Number(chatId));
  const header =
    `${title}\n\n` +
    `👤 Kimdan: ${u ? userLabel(u) : msg.from ? msg.from.first_name || 'Nomsiz' : 'Nomsiz'}\n` +
    `🆔 ID: ${chatId}\n` +
    `🕒 Vaqt: ${fmtUz(Date.now())}`;
  const adminIds = new Set([SUPER_ADMIN, ...admins.keys()]);
  let ok = 0;
  for (const aid of adminIds) {
    try {
      await bot.sendMessage(aid, header);
      await bot.copyMessage(aid, chatId, msg.message_id);
      ok++;
    } catch (e) {
      try {
        await bot.sendMessage(aid, `${header}\n\n${msg.text || ''}`);
        ok++;
      } catch (e2) {
        console.error('Taklif/murojaat yuborish xato:', aid, e2.message);
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (ok > 0) {
    await bot.sendMessage(
      chatId,
      isSug
        ? '✅ Taklifingiz yuborildi. Rahmat!'
        : '✅ Murojaatingiz yuborildi. Rahmat!',
      mainKeyboardFor(chatId)
    ).catch(() => {});
  } else {
    await bot.sendMessage(chatId, '❌ Yuborib bo\'lmadi. Birozdan keyin qayta urinib ko\'ring.', mainKeyboardFor(chatId)).catch(() => {});
  }
}

function normalizePayCard(raw) {
  const s = String(raw || '').trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length !== 16) return '';
  return digits.replace(/(.{4})/g, '$1 ').trim();
}

async function handleAdminInput(msg, chatId, raw, text) {
  let curMode = mode.get(chatId) || 'main';
  if (!['admin', 'admin_mand', 'admin_addch', 'admin_msg', 'admin_bcast', 'admin_card', 'admin_pack', 'admin_coverprice', 'admin_accno', 'admin_accadd'].includes(curMode)) {
    if (raw === BTN_ADMIN && isAdmin(chatId)) {
      await showAdminPanel(chatId);
      return true;
    }
    // Admin eski klaviaturadan admin tugmasini bossa ham, u musiqa qidiruviga ketmasin
    if (isAdmin(chatId) && isAdminButtonText(raw)) {
      mode.set(chatId, 'admin');
      curMode = 'admin';
    } else {
      return false;
    }
  }
  if (!isAdmin(chatId)) {
    mode.set(chatId, 'main');
    return false;
  }
  try {
    if (curMode === 'admin') {
      if (raw === BTN_BACK) {
        mode.set(chatId, 'main');
        await bot.sendMessage(chatId, 'Bosh menyu. Tugmalardan birini tanlang:', mainKeyboardFor(chatId));
        return true;
      }
      if (
        raw === BTN_SETTINGS || raw === BTN_TTS || raw === BTN_FEEDBACK || raw === BTN_PDF ||
        raw === BTN_SHARE || raw === BTN_ACCOUNT || raw === BTN_MY_VOICE || raw === BTN_MY_VOICES ||
        raw === BTN_TTS_PACK || raw === BTN_COVER
      ) {
        mode.set(chatId, 'main');
        return false;
      }
      if (raw === BTN_USERS) {
        if (!hasPerm(chatId, 'users')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await sendUsersList(chatId, 0, 'Foydalanuvchini tanlash uchun raqamni bosing:', 'aus');
        return true;
      }
      if (raw === BTN_STATS) {
        if (!hasPerm(chatId, 'stats')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await sendStatsList(chatId, 0);
        return true;
      }
      if (raw === BTN_USAGE) {
        if (!hasPerm(chatId, 'stats')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        const c = usageStatsContent(0);
        await bot.sendMessage(chatId, c.text, { reply_markup: { inline_keyboard: c.rows } });
        return true;
      }
      if (raw === BTN_LIMITS) {
        if (!hasPerm(chatId, 'limits')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await showLimitsPanel(chatId);
        return true;
      }
      if (raw === BTN_PERMS) {
        if (!hasPerm(chatId, 'permissions')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await sendAdminsPermList(chatId);
        return true;
      }
      if (raw === BTN_MSG) {
        if (!hasPerm(chatId, 'message')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await sendUsersList(chatId, 0, '✉️ Kimga xabar yozamiz? Foydalanuvchini tanlash uchun raqamni bosing:', 'aums');
        return true;
      }
      if (raw === BTN_BCAST) {
        if (!hasPerm(chatId, 'broadcast')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        mode.set(chatId, 'admin_bcast');
        await bot.sendMessage(chatId, '📢 E\'lon matnini yozing. U barcha foydalanuvchilarga yetkaziladi.', kb([[{ text: BTN_BACK }]]));
        return true;
      }
      if (raw === BTN_MAND) {
        if (!hasPerm(chatId, 'mandatory')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await showMandatoryPanel(chatId);
        return true;
      }
      if (raw === BTN_PAYSET || OLD_PAY_BUTTONS.includes(raw)) {
        if (!hasPerm(chatId, 'payment')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await showPaySettings(chatId);
        return true;
      }
      if (raw === BTN_ACC_TOOL) {
        if (!hasPerm(chatId, 'accountops')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await askAccAdminLookup(chatId);
        return true;
      }
      if (raw === BTN_BACK) return true;
      await bot.sendMessage(chatId, 'Admin panel tugmalaridan birini tanlang.', adminKeyboardFor(chatId));
      return true;
    }
    if (curMode === 'admin_card') {
      if (!hasPerm(chatId, 'payment')) { await showAdminPanel(chatId); return true; }
      if (raw === BTN_BACK) {
        await showAdminPanel(chatId, 'Karta o\'zgartirilmadi.');
        return true;
      }
      const card = normalizePayCard(raw);
      if (!card) {
        await bot.sendMessage(
          chatId,
          '❌ Karta raqami 16 xonali bo\'lishi kerak.\n\nNamuna: 8600 1234 5678 9012',
          kb([[{ text: BTN_BACK }]])
        );
        return true;
      }
      paymentCard = card;
      saveData();
      await showAdminPanel(chatId, `✅ To'lov kartasi saqlandi:\n💳 ${paymentCard}`);
      return true;
    }
    if (curMode === 'admin_pack') {
      if (!hasPerm(chatId, 'payment')) { await showAdminPanel(chatId); return true; }
      if (raw === BTN_BACK) {
        await showPaySettings(chatId, 'Paket qo\'shilmadi.');
        return true;
      }
      const nums = String(raw)
        .replace(/(\d)[\s'](?=\d{3}\b)/g, '$1')
        .split(/\D+/)
        .filter(Boolean)
        .map(Number);
      const chars = nums[0];
      const price = nums[1];
      if (nums.length < 2 || !(chars >= 1 && chars <= 1000000) || !(price >= 100 && price <= 100000000)) {
        await bot.sendMessage(
          chatId,
          '❌ Format noto\'g\'ri.\n\nBelgi soni va narxni bitta xabarda yozing.\nNamuna: 1000 12000',
          kb([[{ text: BTN_BACK }]])
        );
        return true;
      }
      ttsPacks.push({ chars: Math.floor(chars), price: Math.floor(price) });
      saveData();
      const np = ttsPacks[ttsPacks.length - 1];
      await showPaySettings(
        chatId,
        `✅ Paket qo'shildi (${ttsPacks.length}-raqam):\n📦 ${np.chars} belgi — ${fmtSom(np.price)} so'm`
      );
      return true;
    }
    if (curMode === 'admin_coverprice') {
      if (!hasPerm(chatId, 'payment')) { await showAdminPanel(chatId); return true; }
      if (raw === BTN_BACK) {
        await showPaySettings(chatId, 'Narx o\'zgartirilmadi.');
        return true;
      }
      const nums = String(raw)
        .replace(/(\d)[\s'](?=\d{3}\b)/g, '$1')
        .replace(/\s+/g, '')
        .split(/\D+/)
        .filter(Boolean)
        .map(Number);
      const price = nums.length === 1 ? nums[0] : NaN;
      if (!(price >= 100 && price <= 100000000)) {
        await bot.sendMessage(
          chatId,
          '❌ Narx noto\'g\'ri.\n\nFaqat raqam yozing.\nNamuna: 40000',
          kb([[{ text: BTN_BACK }]])
        );
        return true;
      }
      coverPrice = Math.floor(price);
      saveData();
      await showPaySettings(chatId, `✅ Ovoz almashtirish narxi saqlandi: ${fmtSom(coverPrice)} so'm`);
      return true;
    }
    if (curMode === 'admin_accno') {
      if (!hasPerm(chatId, 'accountops')) { await showAdminPanel(chatId); return true; }
      if (raw === BTN_BACK) { await showAdminPanel(chatId, 'Qidiruv bekor qilindi.'); return true; }
      const uid = accAdminUidByNo(raw);
      if (!uid) {
        await bot.sendMessage(
          chatId,
          '❌ Bu hisob raqami topilmadi.\n\nRaqamni tekshirib, qayta yuboring yoki «⬅️ Ortga» tugmasini bosing.',
          kb([[{ text: '⬅️ Ortga' }]])
        );
        return true;
      }
      await showAccAdminProfile(chatId, uid);
      return true;
    }
    if (curMode === 'admin_accadd') {
      if (!hasPerm(chatId, 'accountops')) { await showAdminPanel(chatId); return true; }
      const uid = accAdminTarget.get(Number(chatId));
      if (raw === BTN_BACK) {
        accAdminTarget.delete(Number(chatId));
        if (uid) await showAccAdminProfile(chatId, uid, 'Pul o\'tkazish bekor qilindi.');
        else await showAdminPanel(chatId, 'Pul o\'tkazish bekor qilindi.');
        return true;
      }
      if (!uid) { await showAdminPanel(chatId, 'Foydalanuvchi tanlanmagan.'); return true; }
      if (accountBlocked.has(Number(uid))) {
        await bot.sendMessage(chatId, '🚫 Hisob raqami bloklangan. Avval blokdan chiqaring.', kb([[{ text: '⬅️ Ortga' }]]));
        return true;
      }
      const amount = Number(String(raw).replace(/[^\d]/g, ''));
      if (!(amount >= 100 && amount <= 100000000)) {
        await bot.sendMessage(
          chatId,
          '❌ Summa noto\'g\'ri.\n\nFaqat raqam yozing. Namuna: 50000',
          kb([[{ text: '⬅️ Ortga' }]])
        );
        return true;
      }
      accAdminTarget.delete(Number(chatId));
      accountDeposits.push({
        t: Date.now(),
        uid: Number(uid),
        account: accountNoFor(uid),
        amount: Math.floor(amount),
        status: 'approved',
        method: 'admin',
        by: Number(chatId),
      });
      accountDeposits.sort((a, b) => a.t - b.t);
      if (accountDeposits.length > 5000) accountDeposits.splice(0, accountDeposits.length - 5000);
      saveData();
      await bot
        .sendMessage(
          uid,
          `✅ Hisobingizga ${fmtSom(amount)} so'm pul o'tkazildi.\n\n💵 Hisob raqamidagi pul: ${fmtSom(accountBalance(uid))} so'm`,
          mainKeyboardFor(uid)
        )
        .catch(() => {});
      await showAccAdminProfile(chatId, uid, `✅ Hisob raqamga ${fmtSom(amount)} so'm o'tkazildi.`);
      return true;
    }
    if (curMode === 'admin_mand') {
      if (raw === BTN_BACK) { await showAdminPanel(chatId); return true; }
      if (raw === BTN_ADDCH) {
        if (!hasPerm(chatId, 'mandatory')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        mode.set(chatId, 'admin_addch');
        pendingChannels.delete(chatId);
        await bot.sendMessage(
          chatId,
          'Majburiy obuna uchun kanal yoki guruhda meni admin etib tayinlang va uning linkini shu yerga yozing.',
          kb([[{ text: BTN_BACK }]])
        );
        return true;
      }
      if (raw === BTN_DELCH) {
        if (!hasPerm(chatId, 'mandatory')) { await bot.sendMessage(chatId, NO_PERM_TEXT); return true; }
        await sendChannelsForDelete(chatId);
        return true;
      }
      await bot.sendMessage(chatId, 'Tugmalardan birini tanlang.', kb([[{ text: BTN_ADDCH }], [{ text: BTN_DELCH }], [{ text: BTN_BACK }]]));
      return true;
    }
    if (curMode === 'admin_addch') {
      if (raw === BTN_BACK) {
        pendingChannels.delete(chatId);
        await showMandatoryPanel(chatId);
        return true;
      }
      await handleAddChannelInput(chatId, raw);
      return true;
    }
    if (curMode === 'admin_msg') {
      if (raw === BTN_BACK) {
        adminMsgTarget.delete(chatId);
        await showAdminPanel(chatId, 'Xabar yuborish bekor qilindi.');
        return true;
      }
      const targetId = adminMsgTarget.get(chatId);
      adminMsgTarget.delete(chatId);
      mode.set(chatId, 'admin');
      if (!targetId) { await showAdminPanel(chatId, 'Foydalanuvchi tanlanmagan.'); return true; }
      const u = users.get(targetId);
      try {
        await bot.copyMessage(targetId, chatId, msg.message_id);
        await showAdminPanel(chatId, `✅ Xabar yuborildi: ${u ? userLabel(u) : targetId}.`);
      } catch (e) {
        console.error('Admin xabar xato:', e.message);
        await showAdminPanel(chatId, `❌ Xabarni yuborib bo\'lmadi: ${u ? userLabel(u) : targetId}.`);
      }
      return true;
    }
    if (curMode === 'admin_bcast') {
      if (raw === BTN_BACK) {
        await showAdminPanel(chatId, 'E\'lon bekor qilindi.');
        return true;
      }
      mode.set(chatId, 'admin');
      await bot.sendMessage(chatId, '⏳ E\'lon yuborilmoqda...', adminKeyboardFor(chatId));
      broadcastMessage(chatId, msg.message_id).catch((e) => console.error('E\'lon xato:', e.message));
      return true;
    }
  } catch (e) {
    console.error('Admin input xato:', e.message);
    return true;
  }
  return false;
}

async function handleAdminCallback(chatId, data, msg, answer) {
  const parts = data.split(':');
  const type = parts[0];
  const edit = async (text, inline) => {
    await bot
      .editMessageText(text, {
        chat_id: chatId,
        message_id: msg.message_id,
        reply_markup: { inline_keyboard: inline || [] },
      })
      .catch(() => {});
  };
  const adminTypes = ['aul', 'aus', 'aums', 'aum', 'aub', 'aua', 'aue', 'aur', 'aurx', 'apv', 'aup', 'apaycard', 'apaypack', 'apaypdel', 'apaycover', 'ast', 'astb', 'astu', 'asv', 'afsp', 'afsu', 'afsd', 'mcok', 'mcno', 'mcd', 'mcy', 'mcdelno', 'anoop', 'ttpok', 'ttprej', 'cvok', 'cvrej', 'depok', 'deprej', 'accadm_ask', 'accadm_add', 'accadm_blk', 'accadm_wd', 'lim', 'limb'];
  if (!adminTypes.includes(type)) return false;
  if (type === 'anoop') { await answer(); return true; }
  const needPerm = (perm) => !hasPerm(chatId, perm);

  try {
    if (type === 'limb') {
      if (needPerm('limits')) { await answer({ text: NO_PERM_TEXT }); return true; }
      await answer();
      await showAdminPanel(chatId);
      return true;
    }
    if (type === 'lim') {
      if (needPerm('limits')) { await answer({ text: NO_PERM_TEXT }); return true; }
      await answer({ text: 'Yangilanmoqda...' });
      const c = await limitsContent(true);
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'accadm_ask') {
      if (needPerm('accountops')) { await answer({ text: NO_PERM_TEXT }); return true; }
      await answer();
      await askAccAdminLookup(chatId);
      return true;
    }
    if (type === 'accadm_add') {
      if (needPerm('accountops')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const uid = Number(parts[1]);
      if (!uid || !accountNos.has(uid)) { await answer({ text: 'Hisob raqami topilmadi.' }); return true; }
      if (accountBlocked.has(uid)) { await answer({ text: '🚫 Hisob raqami bloklangan. Avval blokdan chiqaring.' }); return true; }
      await answer();
      accAdminTarget.set(Number(chatId), uid);
      mode.set(chatId, 'admin_accadd');
      await bot.sendMessage(
        chatId,
        `💸 Hisob raqamga pul o'tkazish\n\n` +
          `👤 Foydalanuvchi ID: ${uid}\n` +
          `💳 Hisob raqami: ${accountNos.get(uid)}\n` +
          `💵 Hisobdagi pul: ${fmtSom(accountBalance(uid))} so'm\n\n` +
          `Qancha pul o'tkazmoqchisiz? Miqdorni yozing.\nNamuna: 50000`,
        kb([[{ text: '⬅️ Ortga' }]])
      );
      return true;
    }
    if (type === 'accadm_blk') {
      if (needPerm('accountops')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const uid = Number(parts[1]);
      if (!uid || !accountNos.has(uid)) { await answer({ text: 'Hisob raqami topilmadi.' }); return true; }
      const wasBlocked = accountBlocked.has(uid);
      if (wasBlocked) accountBlocked.delete(uid);
      else accountBlocked.add(uid);
      saveData();
      await answer({ text: wasBlocked ? 'Blokdan chiqarildi' : 'Vaqtincha bloklandi' });
      await bot
        .sendMessage(
          uid,
          wasBlocked
            ? '✅ Hisob raqamingiz blokdan chiqarildi. Endi pul tushirish va o\'tkazmalar ishlaydi.'
            : "🚫 Hisob raqamingiz vaqtincha bloklangan. Administrator bilan bog'laning.",
          mainKeyboardFor(uid)
        )
        .catch(() => {});
      const c = accAdminProfileContent(
        uid,
        wasBlocked ? '✅ Hisob raqami blokdan chiqarildi.' : '🚫 Hisob raqami vaqtincha bloklandi.'
      );
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'accadm_wd') {
      if (needPerm('accountops')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const uid = Number(parts[1]);
      if (!uid || !accountNos.has(uid)) { await answer({ text: 'Hisob raqami topilmadi.' }); return true; }
      if (accountBlocked.has(uid)) { await answer({ text: '🚫 Hisob raqami bloklangan. Avval blokdan chiqaring.' }); return true; }
      const bal = accountBalance(uid);
      if (bal <= 0) { await answer({ text: "Hisob raqamida pul yo'q." }); return true; }
      const items = [];
      for (const d of accountDeposits) {
        if (Number(d.uid) === uid && d.status === 'approved' && !d.wd) {
          items.push({ t: Number(d.t) || 0, amount: Number(d.amount) || 0, rec: d });
        }
      }
      for (const tr of accountTransfers) {
        if (Number(tr.uid) === uid && !tr.wd) {
          items.push({ t: Number(tr.t) || 0, amount: Number(tr.amount) || 0, rec: tr });
        }
      }
      items.sort((a, b) => b.t - a.t);
      if (!items.length) {
        await answer({ text: "Yechib olish uchun tushirilgan pul topilmadi." });
        return true;
      }
      const last = items[0];
      const amount = Math.min(last.amount, bal);
      last.rec.wd = true;
      accountWithdrawals.push({ t: Date.now(), uid, amount, by: Number(chatId), refT: last.t });
      if (accountWithdrawals.length > 5000) accountWithdrawals.splice(0, accountWithdrawals.length - 5000);
      saveData();
      await answer({ text: `✅ ${fmtSom(amount)} so'm yechildi.` });
      await bot
        .sendMessage(
          uid,
          `ℹ️ Hisob raqamingizdan ${fmtSom(amount)} so'm yechib olindi.\n\n💵 Hisob raqamidagi pul: ${fmtSom(accountBalance(uid))} so'm`,
          mainKeyboardFor(uid)
        )
        .catch(() => {});
      const c = accAdminProfileContent(uid, `✅ Hisob raqamdan ${fmtSom(amount)} so'm yechib olindi (oxirgi tushirilgan pul).`);
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'apaycover') {
      if (needPerm('payment')) { await answer({ text: NO_PERM_TEXT }); return true; }
      await answer();
      mode.set(chatId, 'admin_coverprice');
      await bot.sendMessage(
        chatId,
        `🎵 Ovoz almashtirish narxi\n\nHozirgi narx: ${fmtSom(coverPrice)} so'm\n\nYangi narxni so'mda yozing va yuboring.\nNamuna: 40000`,
        kb([[{ text: BTN_BACK }]])
      );
      return true;
    }
    if (type === 'apaycard' || type === 'apaypack') {
      if (needPerm('payment')) { await answer({ text: NO_PERM_TEXT }); return true; }
      await answer();
      mode.set(chatId, type === 'apaycard' ? 'admin_card' : 'admin_pack');
      const prompt = type === 'apaycard'
        ? `💳 To'lov kartasi\n\nHozirgi karta: ${paymentCard || "yo'q"}\n\nYangi karta raqamini yozing va yuboring.\nNamuna: 8600 1234 5678 9012`
        : `➕ Paket qo'shish\n\nHozirgi paketlar:\n${ttsPackLines()}\n\nYangi paket ro'yxat oxiriga qo'shiladi.\nBelgi soni va narxini bitta xabarda yozing.\nNamuna: 1000 12000`;
      await bot.sendMessage(chatId, prompt, kb([[{ text: BTN_BACK }]]));
      return true;
    }
    if (type === 'apaypdel') {
      if (needPerm('payment')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const idx = Number(id);
      if (!Number.isInteger(idx) || idx < 0) {
        await answer();
        await bot.sendMessage(
          chatId,
          `🗑 Paketni o'chirish\n\n${ttsPackLines()}\n\nO'chirmoqchi bo'lgan paketni bosing.`,
          {
            reply_markup: {
              inline_keyboard: ttsPacks.map((p, i) => [
                { text: `🗑 ${i + 1}. ${p.chars} belgi — ${fmtSom(p.price)} so'm`, callback_data: `apaypdel:${i}` },
              ]),
            },
          }
        );
        return true;
      }
      if (ttsPacks.length <= 1) { await answer({ text: 'Kamida bitta paket qolishi kerak.' }); return true; }
      if (!ttsPacks[idx]) { await answer({ text: 'Paket topilmadi.' }); return true; }
      const rem = ttsPacks.splice(idx, 1)[0];
      ttsPick.clear();
      saveData();
      await answer({ text: 'Paket o\'chirildi.' });
      await bot
        .editMessageText(`🗑 Paket o'chirildi: ${rem.chars} belgi — ${fmtSom(rem.price)} so'm`, {
          chat_id: chatId,
          message_id: msg.message_id,
          reply_markup: { inline_keyboard: [] },
        })
        .catch(() => {});
      await showPaySettings(chatId, `🗑 Paket o'chirildi: ${rem.chars} belgi — ${fmtSom(rem.price)} so'm`);
      return true;
    }
    if (type === 'ttpok' || type === 'ttprej') {
      if (!isAdmin(chatId)) { await answer({ text: NO_PERM_TEXT }); return true; }
      const pt = Number(parts[1]);
      const p = ttsPurchases.find((x) => Number(x.t) === pt);
      if (!p) { await answer({ text: 'So\'rov topilmadi.' }); return true; }
      if (p.status !== 'pending') { await answer({ text: 'Bu so\'rov allaqachon ko\'rib chiqilgan.' }); return true; }
      await answer();
      if (type === 'ttpok') {
        p.status = 'approved';
        const uid = Number(p.uid);
        ttsExtraChars.set(uid, (ttsExtraChars.get(uid) || 0) + p.chars);
        scheduleSave();
        if (msg.photo || msg.document) {
          await bot
            .editMessageCaption(`✅ Tasdiqlandi.\n\n👤 Foydalanuvchi ID: ${p.uid}\n📦 +${p.chars} belgi qo'shildi.`, {
              chat_id: chatId,
              message_id: msg.message_id,
              reply_markup: { inline_keyboard: [] },
            })
            .catch(() => {});
        } else {
          await edit(`✅ Tasdiqlandi.\n\n👤 Foydalanuvchi ID: ${p.uid}\n📦 +${p.chars} belgi qo'shildi.`);
        }
        await bot
          .sendMessage(
            p.uid,
            `✅ Limit oshirildi!\n\n📦 +${p.chars} belgi qo'shildi.\nEndi bir martada ${ttsLimitFor(p.uid)} belgigacha matn yuborishingiz mumkin.`
          )
          .catch(() => {});
      } else {
        p.status = 'rejected';
        scheduleSave();
        if (msg.photo || msg.document) {
          await bot
            .editMessageCaption(`❌ Rad etildi.\n\n👤 Foydalanuvchi ID: ${p.uid}`, {
              chat_id: chatId,
              message_id: msg.message_id,
              reply_markup: { inline_keyboard: [] },
            })
            .catch(() => {});
        } else {
          await edit(`❌ Rad etildi.\n\n👤 Foydalanuvchi ID: ${p.uid}`);
        }
        await bot
          .sendMessage(p.uid, `❌ Limit sotib olish so'rovingiz rad etildi.\n\nSavol bo'lsa, adminlarga murojaat qiling.`)
          .catch(() => {});
      }
      return true;
    }
    if (type === 'depok' || type === 'deprej') {
      if (!isAdmin(chatId)) { await answer({ text: NO_PERM_TEXT }); return true; }
      const pt = Number(parts[1]);
      const d = accountDeposits.find((x) => Number(x.t) === pt);
      if (!d) { await answer({ text: 'So\'rov topilmadi.' }); return true; }
      if (d.status !== 'pending') { await answer({ text: 'Bu so\'rov allaqachon ko\'rib chiqilgan.' }); return true; }
      if (type === 'depok' && accountBlocked.has(Number(d.uid))) {
        await answer({ text: '🚫 Hisob raqami bloklangan. Avval blokdan chiqaring.' });
        return true;
      }
      await answer();
      if (type === 'depok') {
        d.status = 'approved';
        scheduleSave();
        const doneText = `✅ Tasdiqlandi.\n\n👤 Foydalanuvchi ID: ${d.uid}\n💳 Hisob raqami: ${d.account}\n💰 +${fmtSom(d.amount)} so'm hisobiga tushdi.`;
        if (msg.photo || msg.document) {
          await bot
            .editMessageCaption(doneText, { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } })
            .catch(() => {});
        } else {
          await edit(doneText);
        }
        await bot
          .sendMessage(
            d.uid,
            `✅ To'lovingiz tasdiqlandi!\n\n💰 Hisobingizga +${fmtSom(d.amount)} so'm tushdi.\n💵 Hisob raqamidagi pul: ${fmtSom(accountBalance(d.uid))} so'm\n\nHisobingizni «${BTN_ACCOUNT}» bo'limida ko'ring.`,
            mainKeyboardFor(d.uid)
          )
          .catch(() => {});
      } else {
        d.status = 'rejected';
        scheduleSave();
        const rejText = `❌ Rad etildi.\n\n👤 Foydalanuvchi ID: ${d.uid}\n💳 Hisob raqami: ${d.account}`;
        if (msg.photo || msg.document) {
          await bot
            .editMessageCaption(rejText, { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } })
            .catch(() => {});
        } else {
          await edit(rejText);
        }
        await bot
          .sendMessage(d.uid, `❌ Hisobni to'ldirish to'lovi rad etildi.\n\nSavol bo'lsa, adminlarga murojaat qiling.`)
          .catch(() => {});
      }
      return true;
    }
    if (type === 'cvok' || type === 'cvrej') {
      if (!isAdmin(chatId)) { await answer({ text: NO_PERM_TEXT }); return true; }
      const pt = Number(parts[1]);
      const p = coverPurchases.find((x) => Number(x.t) === pt);
      if (!p) { await answer({ text: 'So\'rov topilmadi.' }); return true; }
      if (p.status !== 'pending') { await answer({ text: 'Bu so\'rov allaqachon ko\'rib chiqilgan.' }); return true; }
      await answer();
      if (type === 'cvok') {
        p.status = 'approved';
        const uid = Number(p.uid);
        coverCredits.set(uid, (coverCredits.get(uid) || 0) + 1);
        scheduleSave();
        const doneText = `✅ Tasdiqlandi.\n\n👤 Foydalanuvchi ID: ${p.uid}\n🎵 Ovoz almashtirish: +1 ta`;
        if (msg.photo || msg.document) {
          await bot
            .editMessageCaption(doneText, {
              chat_id: chatId,
              message_id: msg.message_id,
              reply_markup: { inline_keyboard: [] },
            })
            .catch(() => {});
        } else {
          await edit(doneText);
        }
        mode.set(uid, 'cover');
        await bot
          .sendMessage(
            uid,
            `✅ To'lovingiz tasdiqlandi!\n\n🎵 Endi qo'shiqni MP3 fayl qilib shu chatga yuboring. Ohang va cho'zilishlar saqlanadi.`
          )
          .catch(() => {});
      } else {
        p.status = 'rejected';
        scheduleSave();
        const rejText = `❌ Rad etildi.\n\n👤 Foydalanuvchi ID: ${p.uid}`;
        if (msg.photo || msg.document) {
          await bot
            .editMessageCaption(rejText, {
              chat_id: chatId,
              message_id: msg.message_id,
              reply_markup: { inline_keyboard: [] },
            })
            .catch(() => {});
        } else {
          await edit(rejText);
        }
        await bot
          .sendMessage(p.uid, `❌ Ovoz almashtirish to'lovi rad etildi.\n\nSavol bo'lsa, adminlarga murojaat qiling.`)
          .catch(() => {});
      }
      return true;
    }
    if (type === 'aul') {
      const prefix = parts[1] === 'aums' ? 'aums' : 'aus';
      const perm = prefix === 'aums' ? 'message' : 'users';
      if (needPerm(perm)) { await answer({ text: NO_PERM_TEXT }); return true; }
      const c = usersListContent(parts[2], prefix);
      await answer();
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'aus') {
      if (needPerm('users')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const c = userCardContent(parts[1], parts[2], null);
      if (!c) { await answer({ text: 'Foydalanuvchi topilmadi.' }); return true; }
      await answer();
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'astb') {
      if (needPerm('stats')) { await answer({ text: NO_PERM_TEXT }); return true; }
      await answer();
      await showAdminPanel(chatId);
      return true;
    }
    if (type === 'ast') {
      if (needPerm('stats')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const c = statsListContent(parts[1]);
      await answer();
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'astu') {
      if (needPerm('stats')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const c = statsUserTextsContent(parts[1], parts[2], parts[3] || 0);
      if (!c) { await answer({ text: 'Foydalanuvchi topilmadi.' }); return true; }
      await answer();
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'afsp') {
      if (needPerm('stats')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const c = usageStatsContent(parts[1]);
      await answer();
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'afsu') {
      if (needPerm('stats')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const c = userUsageContent(parts[1], parts[2], parts[3] || 0);
      if (!c) { await answer({ text: 'Foydalanuvchi topilmadi.' }); return true; }
      await answer();
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'afsd') {
      if (needPerm('stats')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const uid = Number(parts[1]);
      const gi = Number(parts[3]);
      const list = (usage.get(uid) || []).slice().reverse();
      const item = list[gi];
      if (!item) { await answer({ text: 'Yozuv topilmadi.' }); return true; }
      await answer();
      const u = users.get(uid);
      await bot.sendMessage(
        chatId,
        `📈 ${usageLabel(item.f)} (${u ? userLabel(u) : uid} · ${fmtUz(item.t)}):\n\n${item.d || '—'}`
      );
      return true;
    }
    if (type === 'asv') {
      if (needPerm('stats')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const uid = Number(parts[1]);
      const tpage = Number(parts[2]) || 0;
      const gi = Number(parts[3]);
      const list = (history.get(uid) || []).slice().reverse();
      const item = list[gi];
      if (!item) { await answer({ text: 'Matn topilmadi.' }); return true; }
      await answer({ text: '⏳ Ovoz tayyorlanmoqda...' });
      try {
        const st = normalizeSettings(item.s || {});
        const audio = await textToSpeech(item.text, null, null, st);
        const u = users.get(uid);
        await bot.sendMessage(
          chatId,
          `📝 Matn (${u ? userLabel(u) : uid} · ${fmtUz(item.t)}):\n\n${item.text}`
        );
        await bot.sendVoice(chatId, audio, { filename: 'ovoz.ogg' }, { contentType: 'audio/ogg', caption: withPromo('', 'ovoz'), parse_mode: 'HTML' });
      } catch (e) {
        console.error('Statistika ovoz xato:', e.message);
        await bot.sendMessage(chatId, '❌ Ovozni tayyorlab bo\'lmadi. Qayta urinib ko\'ring.').catch(() => {});
      }
      return true;
    }
    if (type === 'aums' || type === 'aum') {
      if (needPerm('message')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const u = selectedUser(parts[1], parts[2]);
      if (!u) { await answer({ text: 'Foydalanuvchi topilmadi.' }); return true; }
      await answer();
      await edit(`✉️ Xabar yozish: ${userLabel(u)}`, []);
      await startMessageTo(chatId, u.id);
      return true;
    }
    if (type === 'aub' || type === 'aua' || type === 'aue') {
      if (needPerm('users')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const u = selectedUser(parts[1], parts[2]);
      if (!u) { await answer({ text: 'Foydalanuvchi topilmadi.' }); return true; }
      if (u.id === SUPER_ADMIN) {
        await answer({ text: 'Bosh adminni bloklab yoki adminlikdan bo\'shatib bo\'lmaydi.' });
        return true;
      }
      let notice = '';
      let toast = '';
      if (type === 'aub') {
        if (blockedUsers.has(u.id)) {
          blockedUsers.delete(u.id);
          notice = '✅ Foydalanuvchi blokdan chiqarildi.';
          toast = 'Blokdan chiqarildi';
        } else {
          blockedUsers.add(u.id);
          addEvent({ t: Date.now(), id: u.id, type: 'out', reason: 'admin' });
          notice = '🚫 Foydalanuvchi bloklandi. Endi u botdan foydalana olmaydi.';
          toast = 'Bloklandi';
        }
      } else if (type === 'aua') {
        if (admins.has(u.id)) {
          admins.delete(u.id);
          notice = '👑 Foydalanuvchi adminlikdan bo\'shatildi.';
          toast = 'Adminlikdan bo\'shatildi';
        } else {
          blockedUsers.delete(u.id);
          admins.set(u.id, { perms: { ...ALL_PERMS, voicecover: false, accountops: false, limits: false } });
          notice = '🛡 Foydalanuvchi admin etib tayinlandi. Unga admin tugmasi ko\'rinadi.';
          toast = 'Admin etib tayinlandi';
          notifyAdminAppointed(u.id, chatId).catch(() => {});
        }
      } else if (type === 'aue') {
        if (exemptUsers.has(u.id)) {
          exemptUsers.delete(u.id);
          notice = '📌 Majburiy obunalar tiklandi.';
          toast = 'Obunalar tiklandi';
        } else {
          exemptUsers.add(u.id);
          notice = '🕊 Foydalanuvchi majburiy obunalardan xalos qilindi.';
          toast = 'Xalos qilindi';
        }
      }
      saveData();
      const c = userCardContent(parts[1], parts[2], notice);
      await answer({ text: toast });
      if (c) await edit(c.text, c.rows);
      return true;
    }
    if (type === 'aur') {
      if (needPerm('permissions')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const u = selectedUser(parts[1], parts[2]);
      if (!u || !admins.has(u.id)) { await answer({ text: 'Bu foydalanuvchi admin emas.' }); return true; }
      const c = permsScreenContent(u.id, parts[1], parts[2], chatId);
      await answer();
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'apv') {
      if (needPerm('permissions')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const ids = [...admins.keys()];
      await answer();
      if (!ids.length) {
        await edit('🛡 Adminlar ro\'yxati\n\nHozircha adminlar yo\'q.', []);
        return true;
      }
      const rows = ids.map((id) => {
        const u = users.get(id);
        return [{ text: `🛡 ${u ? userLabel(u) : id}`, callback_data: `aurx:${id}` }];
      });
      await edit('🛡 Adminlar ro\'yxati\n\nRuxsatlarini ko\'rish yoki o\'zgartirish uchun adminni tanlang:', rows);
      return true;
    }
    if (type === 'aurx') {
      if (needPerm('permissions')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const c = permsScreenContent(parts[1], -1, 0, chatId);
      if (!c) { await answer({ text: 'Admin topilmadi.' }); return true; }
      await answer();
      await edit(c.text, c.rows);
      return true;
    }
    if (type === 'aup') {
      if (needPerm('permissions')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const targetId = Number(parts[1]);
      const perm = parts[2];
      const page = parts[3];
      const idx = parts[4];
      const a = admins.get(targetId);
      if (!a || !PERMS.some((p) => p.id === perm)) { await answer({ text: 'Ruxsat topilmadi.' }); return true; }
      if ((perm === 'voicecover' || perm === 'accountops' || perm === 'limits') && !isSuper(chatId)) {
        await answer({ text: 'Bu ruxsatni faqat bosh admin bera oladi.' });
        return true;
      }
      const wasGranted = !!(a.perms && a.perms[perm]);
      a.perms[perm] = !wasGranted;
      saveData();
      if (!wasGranted && a.perms[perm]) notifyAdminNewPerm(targetId, perm, chatId).catch(() => {});
      const c = permsScreenContent(targetId, page, idx, chatId);
      await answer({ text: a.perms[perm] ? 'Ruxsat yoqildi' : 'Ruxsat o\'chirildi' });
      if (c) await edit(c.text, c.rows);
      return true;
    }
    if (type === 'mcok') {
      if (needPerm('mandatory')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const p = pendingChannels.get(chatId);
      if (!p) { await answer({ text: 'Havola topilmadi. Linkni qayta yuboring.' }); return true; }
      await answer({ text: 'Tekshirilmoqda...' });
      try {
        const chat = await bot.getChat(p.ref);
        const botId = await getBotId();
        const mem = await bot.getChatMember(p.ref, botId);
        if (!['creator', 'administrator'].includes(mem.status)) {
          await edit(
            '❌ Bot bu kanalda admin emas. Botni kanal yoki guruhga admin qilib qo\'shib, «✅ Tasdiqlash» tugmasini qayta bosing.',
            [[{ text: '✅ Tasdiqlash', callback_data: 'mcok' }, { text: '❌ Bekor qilish', callback_data: 'mcno' }]]
          );
          return true;
        }
        if (channels.some((c) => c.ref.toLowerCase() === p.ref.toLowerCase())) {
          pendingChannels.delete(chatId);
          await edit('ℹ️ Bu kanal allaqachon ro\'yxatda bor.', []);
          await bot.sendMessage(chatId, 'Boshqa kanal linkini yuboring yoki «⬅️ Ortga» tugmasini bosing.', kb([[{ text: BTN_BACK }]]));
          return true;
        }
        const title = chat.title || p.link;
        const link = /^https?:\/\//i.test(p.link) ? p.link : (chat.username ? 'https://t.me/' + chat.username : p.link);
        channels.push({ ref: p.ref, link, title });
        pendingChannels.delete(chatId);
        saveData();
        await edit(`✅ Majburiy obuna qo\'shildi: ${title}`, []);
        await bot.sendMessage(chatId, 'Yana kanal qo\'shish uchun yangi linkni yuboring yoki «⬅️ Ortga» tugmasini bosing.', kb([[{ text: BTN_BACK }]]));
      } catch (e) {
        console.error('Kanal tekshirish xato:', e.message);
        await edit('❌ Kanal topilmadi yoki bot u yerda admin emas. Botni kanalga admin qilib qo\'shib, linkni qayta yuboring.', []);
      }
      return true;
    }
    if (type === 'mcno') {
      if (needPerm('mandatory')) { await answer({ text: NO_PERM_TEXT }); return true; }
      pendingChannels.delete(chatId);
      await answer({ text: 'Bekor qilindi.' });
      await edit('Bekor qilindi. Yana kanal qo\'shish uchun link yuboring yoki «⬅️ Ortga» tugmasini bosing.', []);
      return true;
    }
    if (type === 'mcd') {
      if (needPerm('mandatory')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const i = Number(parts[1]);
      const c = channels[i];
      if (!c) { await answer({ text: 'Kanal topilmadi.' }); return true; }
      await answer();
      await edit(`Kanalni olib tashlashni tasdiqlang:\n\n${i + 1}. ${c.title} — ${c.link}`, [
        [
          { text: '✅ Ha, olib tashlash', callback_data: `mcy:${i}` },
          { text: '❌ Bekor qilish', callback_data: 'mcdelno' },
        ],
      ]);
      return true;
    }
    if (type === 'mcy') {
      if (needPerm('mandatory')) { await answer({ text: NO_PERM_TEXT }); return true; }
      const i = Number(parts[1]);
      const c = channels[i];
      if (!c) { await answer({ text: 'Kanal topilmadi.' }); return true; }
      channels.splice(i, 1);
      saveData();
      await answer({ text: 'Kanal olib tashlandi.' });
      await edit(`✅ Kanal olib tashlandi: ${c.title}.\n\nQolgan kanallar: ${channels.length} ta`, []);
      return true;
    }
    if (type === 'mcdelno') {
      if (needPerm('mandatory')) { await answer({ text: NO_PERM_TEXT }); return true; }
      await answer({ text: 'Bekor qilindi.' });
      if (!channels.length) {
        await edit('Hozircha majburiy obunalar yo\'q.', []);
      } else {
        const c = channelsForDeleteContent();
        await edit(c.text, c.rows);
      }
      return true;
    }
  } catch (e) {
    console.error('Admin callback xato:', e.message);
    await answer();
    return true;
  }
  return false;
}

// ---------- Rasmdan PDF ga ----------
class PdfUserError extends Error {}

function pdfCollectKeyboard() {
  return kb([[{ text: BTN_PDF_DONE }], [{ text: BTN_PDF_CANCEL }]]);
}

function getPdfSession(chatId) {
  const s = pdfSessions.get(chatId);
  if (!s) return null;
  if (Date.now() - s.createdAt > PDF_SESSION_TTL_MS) {
    pdfSessions.delete(chatId);
    const m = mode.get(chatId);
    if (m === 'pdf_collect' || m === 'pdf_name') mode.set(chatId, 'main');
    return null;
  }
  return s;
}

function pdfImageErrorText(code) {
  return code === 'big'
    ? 'Rasm hajmi juda katta. 20 MB dan kichik rasm yuboring.'
    : "Bu rasm formati qo'llab-quvvatlanmaydi. JPG yoki PNG yuboring.";
}

async function startPdfFlow(chatId) {
  pdfSessions.set(chatId, { images: [], createdAt: Date.now() });
  mode.set(chatId, 'pdf_collect');
  ttsAt.delete(chatId);
  await bot.sendMessage(
    chatId,
    `📄 Rasmlarni yuboring.\n\n` +
      `Shartlar:\n` +
      `• Rasm tiniq va sifatli bo'lsin\n` +
      `• Matn bosma harflarda bo'lsin (qo'lda yozilgan emas)\n` +
      `• 2 va undan ko'p bet bo'lsa, tartib bilan yuboring\n\n` +
      `Eng yaxshi sifat uchun rasmni «Fayl» qilib yuboring.\n` +
      `Rasmlarni yuborib bo'lgach, «${BTN_PDF_DONE}» tugmasini bosing.`,
    pdfCollectKeyboard()
  );
}

// ---------- TTS: belgi limiti, rasm va sotib olish ----------
function ttsCharCount(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().length;
}

function ttsLimitFor(chatId) {
  return TTS_FREE_CHARS + (ttsExtraChars.get(Number(chatId)) || 0);
}

function ttsLimitCheck(chatId, text) {
  const len = ttsCharCount(text);
  const extra = ttsExtraChars.get(Number(chatId)) || 0;
  return { ok: len <= TTS_FREE_CHARS + extra, len, extra, over: Math.max(0, len - TTS_FREE_CHARS) };
}

function chargeTtsExtra(chatId, over) {
  if (over <= 0) return;
  const left = Math.max(0, (ttsExtraChars.get(Number(chatId)) || 0) - over);
  if (left > 0) ttsExtraChars.set(Number(chatId), left);
  else ttsExtraChars.delete(Number(chatId));
  scheduleSave();
}

async function sendTtsLimitNotice(chatId, len) {
  const extra = ttsExtraChars.get(Number(chatId)) || 0;
  const over = Math.max(0, len - TTS_FREE_CHARS);
  const text =
    `⚠️ Matn hajmi ${len} belgi.\n` +
    `ℹ️ Har bir matnga ${TTS_FREE_CHARS} belgi bepul — bu limit tugamaydi.\n` +
    `Bu matn ${TTS_FREE_CHARS} belgidan ${over} belgi oshdi.\n` +
    (extra > 0
      ? `Sizda sotib olingan ${extra} belgi qolgan, lekin bu yetarli emas.\n`
      : '') +
    `\nLimitni oshirish uchun paket sotib oling:\n` +
    ttsPackLines() + `\n\n` +
    `Sotib olish uchun quyidagi «🛒 Sotib olish» tugmasini bosing.`;
  await bot.sendMessage(chatId, text, {
    reply_markup: { inline_keyboard: [[{ text: '🛒 Sotib olish', callback_data: 'ttsbuy:0' }], [{ text: '⬅️ Ortga', callback_data: 'backmain:0' }]] },
  });
}

async function sendTtsPackMenu(chatId) {
  const extra = ttsExtraChars.get(Number(chatId)) || 0;
  const text =
    `🛒 Paket sotib olish\n\n` +
    `ℹ️ Har bir matnga ${TTS_FREE_CHARS} belgi bepul — bu limit tugamaydi.\n` +
    `Agar bitta matn ${TTS_FREE_CHARS} belgidan oshsa, ortiqcha belgilar paketdan ayriladi.\n\n` +
    `📦 Paketlar:\n${ttsPackLines()}\n` +
    (extra > 0 ? `\n📊 Sizda qolgan paket limiti: ${extra} belgi\n` : '') +
    `\nSotib olish uchun paket raqamini bosing:`;
  const btns = ttsPacks.map((p, i) => ({ text: `${i + 1}`, callback_data: `ttsbuy:${i}` }));
  const rows = [];
  for (let i = 0; i < btns.length; i += 5) rows.push(btns.slice(i, i + 5));
  rows.push([{ text: '⬅️ Ortga', callback_data: 'ttsback:0' }]);
  await bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: rows } });
}

async function sendTtsPayInfo(chatId, idx) {
  const pack = ttsPackAt(idx);
  ttsPick.set(Number(chatId), pack.idx);
  if (!paymentCard) {
    await bot
      .sendMessage(chatId, '⚠️ To\'lov kartasi hali qo\'shilmagan. Birozdan keyin qayta urinib ko\'ring yoki admin bilan bog\'laning.', mainKeyboardFor(chatId))
      .catch(() => {});
    return;
  }
  await bot
    .sendMessage(
      chatId,
      `💳 To'lov uchun karta\n\n` +
        `Karta raqami: <b>${escHtml(paymentCard)}</b>\n` +
        `Summa: <b>${escHtml(fmtSom(pack.price))} so'm</b>\n` +
        `Nima uchun: Limitni oshirish — ${pack.chars} belgi\n\n` +
        `1. Yuqoridagi kartaga ${fmtSom(pack.price)} so'm o'tkazing.\n` +
        `2. Chekni rasmga oling.\n` +
        `3. Rasmni shu chatga yuboring va ostiga «chek» deb yozing.\n\n` +
        `Admin chekni tekshirib, limitni ochib beradi.`,
      { parse_mode: 'HTML', reply_markup: mainKeyboardFor(chatId).reply_markup }
    )
    .catch(() => {});
}

function isReceiptCaption(cap) {
  return /(^|\s)\/?chek\b/i.test(String(cap || '').trim());
}

// To'lov va paket xabarlarini barcha adminlarga va bot egasiga yuboradi
async function notifyPaymentAdmins(text) {
  const ids = new Set([SUPER_ADMIN, ...admins.keys()]);
  for (const aid of ids) {
    try {
      await bot.sendMessage(aid, text);
    } catch (e) {
      console.error('To\'lov xabari xato:', aid, e.message);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

// Foydalanuvchi chek rasmini «chek» yozuvi bilan yuborganda adminlarga yetkazamiz
async function handleReceiptMedia(msg, chatId) {
  const cap = msg.caption || '';
  if (!isReceiptCaption(cap)) return false;
  const photo = Array.isArray(msg.photo) && msg.photo.length ? msg.photo[msg.photo.length - 1].file_id : null;
  const doc = msg.document && /^image\//i.test(msg.document.mime_type || '') ? msg.document.file_id : null;
  if (!photo && !doc) return false;
  const uid = Number(chatId);
  const now = Date.now();
  const dep = depositPick.get(uid);
  if (dep && now - dep.t <= 60 * 60 * 1000) {
    depositPick.delete(uid);
    coverBuyAt.delete(uid);
    ttsPick.delete(uid);
    if (accountBlocked.has(uid)) {
      await bot
        .sendMessage(
          chatId,
          `🚫 Hisob raqamingiz vaqtincha bloklangan. Chek qabul qilinmadi. Administrator bilan bog'laning.`,
          mainKeyboardFor(chatId)
        )
        .catch(() => {});
      return true;
    }
    const w = { t: now, uid, account: accountNoFor(uid), amount: dep.amount, status: 'pending', method: 'card' };
    mergeAccountDeposit(w);
    scheduleSave();
    const u = users.get(uid);
    const depCaption =
      `💳 To'lov cheki\n\n` +
      `👤 Kimdan: ${u ? userLabel(u) : 'Nomsiz'}\n` +
      `🆔 ID: ${chatId}\n` +
      `💳 Hisob raqami: ${w.account}\n` +
      `💰 Nima uchun: Hisob raqamini to'ldirish\n` +
      `💵 Summa: ${fmtSom(w.amount)} so'm\n` +
      `🕒 Vaqt: ${fmtUz(w.t)}`;
    const depMarkup = {
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Tasdiqlash', callback_data: `depok:${w.t}` },
          { text: '❌ Rad etish', callback_data: `deprej:${w.t}` },
        ]],
      },
    };
    const depAdmins = new Set([SUPER_ADMIN, ...admins.keys()]);
    for (const aid of depAdmins) {
      if (Number(aid) === uid) continue;
      try {
        if (photo) await bot.sendPhoto(aid, photo, { caption: depCaption, ...depMarkup });
        else await bot.sendDocument(aid, doc, { caption: depCaption, ...depMarkup });
      } catch (e) {
        console.error('Chek yuborish xato:', aid, e.message);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    await bot
      .sendMessage(
        chatId,
        `✅ Chekingiz adminlar va bot egasiga yuborildi.\n\n💰 Hisob raqamini to'ldirish\n💳 Hisob raqami: ${w.account}\n💵 Summa: ${fmtSom(w.amount)} so'm\n\nAdmin to'lovni tekshirib, hisobingizni to'ldiradi.`,
        mainKeyboardFor(chatId)
      )
      .catch(() => {});
    return true;
  }
  const coverIntent = coverBuyAt.has(uid) && now - coverBuyAt.get(uid) <= 60 * 60 * 1000;
  if (coverIntent) {
    coverBuyAt.delete(uid);
    ttsPick.delete(uid);
    const w = { t: now, uid, price: coverPrice, status: 'pending', method: 'card' };
    if (!coverPurchases.some((x) => x.t === w.t && Number(x.uid) === uid)) coverPurchases.push(w);
    if (coverPurchases.length > 5000) coverPurchases.splice(0, coverPurchases.length - 5000);
    scheduleSave();
    const u = users.get(uid);
    const coverCaption =
      `💳 To'lov cheki\n\n` +
      `👤 Kimdan: ${u ? userLabel(u) : 'Nomsiz'}\n` +
      `🆔 ID: ${chatId}\n` +
      `🎵 Nima uchun: Ovoz almashtirish — 1 qo'shiq\n` +
      `💵 Summa: ${fmtSom(w.price)} so'm\n` +
      `🕒 Vaqt: ${fmtUz(w.t)}`;
    const coverMarkup = {
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Tasdiqlash', callback_data: `cvok:${w.t}` },
          { text: '❌ Rad etish', callback_data: `cvrej:${w.t}` },
        ]],
      },
    };
    const coverAdmins = new Set([SUPER_ADMIN, ...admins.keys()]);
    for (const aid of coverAdmins) {
      if (Number(aid) === uid) continue;
      try {
        if (photo) await bot.sendPhoto(aid, photo, { caption: coverCaption, ...coverMarkup });
        else await bot.sendDocument(aid, doc, { caption: coverCaption, ...coverMarkup });
      } catch (e) {
        console.error('Chek yuborish xato:', aid, e.message);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    await bot
      .sendMessage(
        chatId,
        `✅ Chekingiz adminlar va bot egasiga yuborildi.\n\n🎵 Xizmat: Ovoz almashtirish\n💵 Narx: ${fmtSom(w.price)} so'm\n\nAdmin to'lovni tekshirib, xizmatni ochib beradi.`,
        mainKeyboardFor(chatId)
      )
      .catch(() => {});
    return true;
  }
  const pack = ttsPackAt(ttsPick.get(uid) ?? 0);
  ttsPick.delete(uid);
  const w = { t: Date.now(), uid, chars: pack.chars, price: pack.price, status: 'pending', method: 'card' };
  if (!ttsPurchases.some((x) => x.t === w.t && Number(x.uid) === uid)) ttsPurchases.push(w);
  if (ttsPurchases.length > 5000) ttsPurchases.splice(0, ttsPurchases.length - 5000);
  scheduleSave();
  const u = users.get(uid);
  const caption =
    `💳 To'lov cheki\n\n` +
    `👤 Kimdan: ${u ? userLabel(u) : 'Nomsiz'}\n` +
    `🆔 ID: ${chatId}\n` +
    `📦 Nima uchun: Limitni oshirish — ${w.chars} belgi\n` +
    `💵 Summa: ${fmtSom(w.price)} so'm\n` +
    `🕒 Vaqt: ${fmtUz(w.t)}`;
  const markup = {
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Tasdiqlash', callback_data: `ttpok:${w.t}` },
        { text: '❌ Rad etish', callback_data: `ttprej:${w.t}` },
      ]],
    },
  };
  const adminIds = new Set([SUPER_ADMIN, ...admins.keys()]);
  for (const aid of adminIds) {
    if (Number(aid) === uid) continue;
    try {
      if (photo) await bot.sendPhoto(aid, photo, { caption, ...markup });
      else await bot.sendDocument(aid, doc, { caption, ...markup });
    } catch (e) {
      console.error('Chek yuborish xato:', aid, e.message);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  await bot
    .sendMessage(
      chatId,
      `✅ Chekingiz adminlar va bot egasiga yuborildi.\n\n📦 Paket: ${w.chars} belgi\n💵 Narx: ${fmtSom(w.price)} so'm\n\nAdmin to'lovni tekshirib, limitni ochib beradi.`,
      mainKeyboardFor(chatId)
    )
    .catch(() => {});
  return true;
}

async function generateAndSendTts(chatId, raw, over) {
  const wait = await bot.sendMessage(chatId, '⏳ Ovoz tayyorlanmoqda...');
  try {
    let lastWaitEdit = 0;
    const audio = await textToSpeech(raw, chatId, null, null, (frac) => {
      const now = Date.now();
      if (now - lastWaitEdit < 7000) return;
      lastWaitEdit = now;
      bot.editMessageText(`⏳ Ovoz tayyorlanmoqda... ${Math.round(Math.min(1, frac) * 100)}%`, { chat_id: chatId, message_id: wait.message_id }).catch(() => {});
    });
    const stNow = getSettings(chatId);
    addHistory(chatId, {
      t: Date.now(),
      text: raw,
      s: { speed: stNow.speed, gender: stNow.gender, character: stNow.character },
    });
    addUsage(chatId, 'tts', raw);
    const usedChars = ttsCharCount(raw);
    chargeTtsExtra(chatId, over);
    const extraLeft = ttsExtraChars.get(Number(chatId)) || 0;
    scheduleSave();
    await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
    const ttsStats =
      `🎤 Ishlatilgan limit: ${usedChars} belgi\n` +
      `🆓 Bepul limit: ${TTS_FREE_CHARS} belgi (har bir matnga)\n` +
      (over > 0 ? `📦 Paketdan ayrildi: ${over} belgi\n` : '') +
      `📦 Qolgan paket limiti: ${extraLeft} belgi`;
    await bot.sendVoice(
      chatId,
      audio,
      { caption: withPromo(ttsStats, 'ovoz'), parse_mode: 'HTML', filename: 'ovoz.ogg' },
      { contentType: 'audio/ogg', reply_markup: mainKeyboardFor(chatId).reply_markup }
    );
    await bot.sendMessage(
      chatId,
      `Yana ovoz kerak bo'lsa, avval «${BTN_TTS}» tugmasini bosing.`
    ).catch(() => {});
  } catch (e) {
    console.error('TTS xato:', e.message);
    const msg = /quota_exceeded/i.test(e.message || '')
      ? '⚠️ Ovoz xizmatining oylik limiti tugagan. Limit yangilangach yana ishlaydi.'
      : 'Xatolik yuz berdi. Qayta urinib ko\'ring.';
    await bot.editMessageText(msg, {
      chat_id: chatId,
      message_id: wait.message_id,
    }).catch(() => {});
  }
}

// Rasm (kitob beti va h.k.) TTS rejimida yuborilsa: OCR qilib ovozga aylantiramiz
async function handleTtsMedia(msg, chatId) {
  const curMode = mode.get(chatId) || 'main';
  if (curMode !== 'tts' || Date.now() - (ttsAt.get(chatId) || 0) > TTS_WINDOW_MS) return false;
  const isImageMsg = Array.isArray(msg.photo) && msg.photo.length > 0
    ? true
    : !!(msg.document && /^image\//i.test(msg.document.mime_type || ''));
  if (!isImageMsg) return false;
  if (!(await checkSubscribed(chatId))) {
    await sendSubscriptionPrompt(chatId);
    return true;
  }
  const img = extractPdfImage(msg);
  if (!img || img.error) {
    await bot.sendMessage(
      chatId,
      img && img.error === 'format'
        ? 'Faqat JPG yoki PNG rasm yuboring.'
        : 'Rasm juda katta. Kichikroq rasm yuboring.'
    );
    return true;
  }
  const wait = await bot.sendMessage(chatId, '⏳ Rasmdagi matn o\'qilmoqda...');
  try {
    const buf = await downloadTelegramFile(bot, img.fileId);
    const { text, confidence } = await pdfOcr(buf);
    const letters = (text.match(/[\p{L}\p{N}]/gu) || []).length;
    if (letters < 2 || confidence < PDF_MIN_CONFIDENCE) {
      await bot
        .editMessageText('❌ Rasmdagi matn aniq o\'qilmadi. Rasm tiniq va faqat bosma harflarda bo\'lsin.', {
          chat_id: chatId,
          message_id: wait.message_id,
        })
        .catch(() => {});
      return true;
    }
    const ocrText = String(text || '').replace(/\s+/g, ' ').trim();
    const chk = ttsLimitCheck(chatId, ocrText);
    await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
    mode.set(chatId, 'main');
    ttsAt.delete(chatId);
    if (!chk.ok) {
      await sendTtsLimitNotice(chatId, chk.len);
      return true;
    }
    await generateAndSendTts(chatId, ocrText, chk.over);
  } catch (e) {
    console.error('Rasmdan ovoz xato:', e.message);
    await bot
      .editMessageText('❌ Xatolik yuz berdi. Qayta urinib ko\'ring.', {
        chat_id: chatId,
        message_id: wait.message_id,
      })
      .catch(() => {});
  }
  return true;
}

async function cancelPdfFlow(chatId) {
  pdfSessions.delete(chatId);
  mode.set(chatId, 'main');
  await bot.sendMessage(chatId, 'PDF yaratish bekor qilindi.', mainKeyboardFor(chatId));
}

// Rasmlar (photo yoki rasm-fayl) shu yerga keladi. PDF rejimida betlar kelish tartibida saqlanadi.
async function handlePdfMedia(msg, chatId) {
  const curMode = mode.get(chatId) || 'main';
  if (curMode === 'pdf_busy') {
    await bot.sendMessage(chatId, '⏳ PDF tayyorlanmoqda. Biroz kuting.');
    return;
  }
  const img = extractPdfImage(msg);
  const isImageMsg = Array.isArray(msg.photo) && msg.photo.length > 0
    ? true
    : !!(msg.document && /^image\//i.test(msg.document.mime_type || ''));

  if (!isImageMsg) {
    if (curMode === 'pdf_collect') {
      await bot.sendMessage(chatId, 'Faqat rasm yuboring (JPG yoki PNG).', pdfCollectKeyboard());
    } else if (curMode === 'pdf_name') {
      await bot.sendMessage(chatId, 'PDF ga nom yozing.', kb([[{ text: BTN_PDF_CANCEL }]]));
    }
    return;
  }

  if (curMode === 'pdf_name') {
    await bot.sendMessage(chatId, `Hozir PDF ga nom bering. Rasm qo'shish tugadi.`, kb([[{ text: BTN_PDF_CANCEL }]]));
    return;
  }

  const s = getPdfSession(chatId);
  if (curMode === 'pdf_collect' && s) {
    if (!img || img.error) {
      await bot.sendMessage(chatId, pdfImageErrorText(img && img.error), pdfCollectKeyboard());
      return;
    }
    if (s.images.length >= PDF_MAX_PAGES) {
      await bot.sendMessage(
        chatId,
        `Bir PDF ga eng ko'pi ${PDF_MAX_PAGES} ta rasm qo'shish mumkin. «${BTN_PDF_DONE}» tugmasini bosing.`,
        pdfCollectKeyboard()
      );
      return;
    }
    // muhim: await dan oldin qo'shamiz, shunda albomdagi rasmlar tartibi buzilmaydi
    s.images.push(img);
    const n = s.images.length;
    await bot.sendMessage(
      chatId,
      `✅ ${n}-bet qabul qilindi. Yana rasm yuboring yoki «${BTN_PDF_DONE}» tugmasini bosing.`,
      pdfCollectKeyboard()
    );
    return;
  }

  // PDF sessiyasi yo'q: avval obunani tekshiramiz va tugmani bosishni aytamiz
  if (!(await checkSubscribed(chatId))) {
    await sendSubscriptionPrompt(chatId);
    return;
  }
  if (img && img.error) {
    await bot.sendMessage(chatId, pdfImageErrorText(img.error));
    return;
  }
  await bot.sendMessage(chatId, `Rasmdan PDF yaratish uchun avval «${BTN_PDF}» tugmasini bosing.`, mainKeyboardFor(chatId));
}

async function processPdfToSend(chatId, images, title, fileName) {
  let wait = null;
  const setStatus = async (text) => {
    if (!wait) {
      wait = await bot.sendMessage(chatId, text).catch(() => null);
      return;
    }
    await bot
      .editMessageText(text, { chat_id: chatId, message_id: wait.message_id })
      .catch(() => {});
  };
  try {
    await setStatus(`⏳ PDF tayyorlanmoqda... (0/${images.length})`);
    const texts = [];
    for (let i = 0; i < images.length; i++) {
      await setStatus(`⏳ ${i + 1}/${images.length}-bet o'qilmoqda...`);
      const buf = await downloadTelegramFile(bot, images[i].fileId);
      const { text, confidence } = await pdfOcr(buf);
      const letters = (text.match(/[\p{L}\p{N}]/gu) || []).length;
      if (letters < 2 || confidence < PDF_MIN_CONFIDENCE) {
        throw new PdfUserError(
          `${i + 1}-betdagi matn aniq o'qilmadi. Rasm tiniq va faqat bosma harflarda bo'lsin.`
        );
      }
      texts.push(text);
    }
    await setStatus('⏳ PDF yigilmoqda...');
    const pdf = await buildPdf(texts, title);
    if (wait) {
      await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
      wait = null;
    }
    await bot.sendDocument(
      chatId,
      pdf,
      {
        caption: withPromo(`📄 ${escHtml(fileName)}\n${images.length} bet`, 'PDF'),
        parse_mode: 'HTML',
        reply_markup: mainKeyboardFor(chatId).reply_markup,
      },
      { filename: fileName, contentType: 'application/pdf' }
    );
    mode.set(chatId, 'main');
    addUsage(chatId, 'pdf', `${fileName} — ${images.length} bet`);
  } catch (e) {
    console.error('PDF xato:', e.message);
    mode.set(chatId, 'main');
    const userMsg = e instanceof PdfUserError
      ? e.message
      : "PDF tayyorlab bo'lmadi. Birozdan keyin qayta urinib ko'ring.";
    if (wait) await bot.deleteMessage(chatId, wait.message_id).catch(() => {});
    await bot
      .sendMessage(chatId, `❌ ${userMsg}\n\nQaytadan urinish uchun «${BTN_PDF}» tugmasini bosing.`, mainKeyboardFor(chatId))
      .catch(() => {});
  }
}

async function handlePdfNameInput(chatId, rawName) {
  const s = getPdfSession(chatId);
  if (!s || !s.images.length) {
    pdfSessions.delete(chatId);
    mode.set(chatId, 'main');
    await bot.sendMessage(
      chatId,
      `PDF sessiyasi topilmadi. «${BTN_PDF}» tugmasini bosing.`,
      mainKeyboardFor(chatId)
    );
    return;
  }
  const name = cleanPdfName(rawName);
  if (!name) {
    await bot.sendMessage(chatId, "Nom bo'sh bo'lmasin. PDF ga nom yozing:", kb([[{ text: BTN_PDF_CANCEL }]]));
    return;
  }
  const fileName = `${name}.pdf`;
  pdfSessions.delete(chatId);
  mode.set(chatId, 'pdf_busy');
  await processPdfToSend(chatId, s.images, name, fileName);
}

process.on('SIGTERM', () => {
  seedvcStop();
  saveLocal();
  ghPush().catch(() => {}).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
});
process.on('SIGINT', () => {
  seedvcStop();
  saveLocal();
  ghPush().catch(() => {}).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
});

// ---------- Buyruqlar ----------
bot.onText(/^\/start/, async (msg) => {
  const chatId = msg.chat.id;
  if (msg.from) registerUser(msg.from);
  if (isBlocked(chatId)) {
    await bot.sendMessage(chatId, '🚫 Siz botdan bloklangansiz. Undan foydalana olmaysiz.').catch(() => {});
    return;
  }
  // Referal havolasi orqali kelgan yangi do'st: /start ref_<taklifQilganId>
  const startRef = /^\/start(?:@\w+)?\s+ref_(\d+)\b/.exec(String(msg.text || '').trim());
  if (startRef) recordReferral(chatId, Number(startRef[1]));
  if (!(await checkSubscribed(chatId))) {
    await sendSubscriptionPrompt(chatId);
    return;
  }
  mode.set(chatId, 'main');
  const uname = msg.from && msg.from.username ? `@${msg.from.username}` : '';
  const userName = uname || (msg.from && msg.from.first_name) || 'do\'stim';
  await bot.sendMessage(
    chatId,
    `Assalomu alaykum, ${userName}! 👋\n\n` +
      `Mening qo'limdan keladigan ishlar:\n\n` +
      `${BTN_TTS} — matn yoki kitob beti rasmini ovozga aylantiraman. Har bir matnga ${TTS_FREE_CHARS} belgi bepul.\n` +
      `${BTN_PDF} — rasmlardagi yozuvni o'qib, nomli PDF fayl yarataman (bir vaqtda 10 tagacha rasm).\n` +
      `${BTN_COVER} — qo'shiq MP3 faylidagi xonanda ovozini tanlagan ovozingizga almashtiradi. Har bir foydalanuvchiga 5 ta bepul sinov, keyin narxi: ${fmtSom(coverPrice)} so'm.\n` +
      `🎵 Musiqa qidirish — tugma bosmasdan qo'shiq yoki ijrochi nomini yozsangiz, qo'shiqni topib yuklab beraman.\n` +
      `📸 Instagram — ochiq post yoki Reel havolasini yuborsangiz, video va rasmlarni yuklab beraman.\n` +
      `▶️ YouTube — video yoki Shorts havolasi yuborilsa, muqovasi bilan chiqadi: xohlagan sifatda (144p–1080p) video yuklab beraman yoki videoning musiqasini ajratib beraman. 50 MB dan katta videolar ham qismlarga bo'lib yuboriladi.\n` +
      `${BTN_SETTINGS} — ovoz tezligi, harakteri, tayyor ovozlar, paket sotib olish va ovoz klonlash.\n` +
      `${BTN_FEEDBACK} — taklif yoki murojaatingizni to'g'ridan-to'g'ri adminlarga yuboraman.\n\n` +
      `🎙 Ovoz klonlash — endi botda mavjud! 🎉\n` +
      `«${BTN_SETTINGS}» → «${BTN_MY_VOICE}» tugmasini bosing.\n` +
      `Bot bergan matnni ovozli xabar qilib o'qing. 🎤\n` +
      `Ovozga nom bering — ovozingiz klonlanadi va saqlanadi. 💾\n` +
      `«${BTN_SETTINGS}» → «${BTN_MY_VOICES}» bo'limida:\n` +
      `👦 Bot o'g'il bola — tayyor erkak ovozi\n` +
      `👧 Bot qiz bola — tayyor ayol ovozi\n` +
      `🗣 Klonlangan ovozlaringiz — har biri pastda turadi va o'chmaguncha qoladi.\n` +
      `Ovozni tanlab, «${BTN_TTS}» orqali matnni o'z ovozingizda o'qiting. 🎧\n\n` +
      `Quyidagi tugmalardan birini tanlang yoki kerakli narsani yozing.`,
    mainKeyboardFor(chatId)
  );
});

bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  if (msg.from) registerUser(msg.from);
  if (isBlocked(chatId)) {
    await bot.sendMessage(chatId, '🚫 Siz botdan bloklangansiz. Undan foydalana olmaysiz.').catch(() => {});
    return;
  }
  if (!msg.text) {
    if (await handleCloneMedia(msg, chatId)) return;
    if (await handleReceiptMedia(msg, chatId)) return;
    if (await handleCoverMedia(msg, chatId)) return;
    if (await handleTtsMedia(msg, chatId)) return;
    await handlePdfMedia(msg, chatId);
    return;
  }
  const raw = msg.text.trim();
  const keyMsg = isTtsKeyMessage(raw);
  if (raw.startsWith('/') && !keyMsg) return;
  const text = stripCheck(raw);
  if (!(await checkSubscribed(chatId))) {
    await sendSubscriptionPrompt(chatId);
    return;
  }
  // --- Botni ulashish va hisob (har qanday holatda ishlaydi) ---
  if (raw === BTN_SHARE) {
    await showShareMenu(chatId);
    return;
  }
  if (raw === BTN_ACCOUNT) {
    await showAccount(chatId);
    return;
  }
  // --- Yechib olish bosqichlari ---
  if (await handleWithdrawInput(msg, chatId, raw)) return;
  if (await handleAccountInput(msg, chatId, raw)) return;
  if (await handleAdminInput(msg, chatId, raw, text)) return;
  const curMode = mode.get(chatId) || 'main';

  // --- Takliflar va murojaatlar ---
  if (raw === BTN_FEEDBACK) {
    await showFeedbackMenu(chatId);
    return;
  }
  if (curMode === 'fb') {
    if (raw === BTN_BACK) {
      mode.set(chatId, 'main');
      await bot.sendMessage(chatId, 'Bosh menyu. Tugmalardan birini tanlang:', mainKeyboardFor(chatId));
      return;
    }
    if (raw === BTN_FB_SUGGEST || raw === BTN_FB_REQUEST) {
      const kind = raw === BTN_FB_SUGGEST ? 'taklif' : 'murojaat';
      fbPending.set(chatId, kind);
      mode.set(chatId, 'fb_write');
      await bot.sendMessage(
        chatId,
        kind === 'taklif'
          ? '💡 Taklifingizni yozing. Yozib bo\'lgach, u to\'g\'ridan to\'g\'ri adminlarga yuboriladi:'
          : '❗ Murojaatingizni yozing. Yozib bo\'lgach, u to\'g\'ridan to\'g\'ri adminlarga yuboriladi:',
        kb([[{ text: BTN_BACK }]])
      );
      return;
    }
    await bot.sendMessage(chatId, 'Tugmalardan birini tanlang:', feedbackKeyboard());
    return;
  }
  if (curMode === 'fb_write') {
    if (raw === BTN_BACK) {
      await showFeedbackMenu(chatId);
      return;
    }
    const kind = fbPending.get(chatId) || 'murojaat';
    fbPending.delete(chatId);
    mode.set(chatId, 'main');
    await sendFeedbackToAdmins(msg, chatId, kind);
    return;
  }

  // --- Rasmdan PDF ga ---
  if (curMode === 'pdf_busy') {
    await bot.sendMessage(chatId, '⏳ PDF tayyorlanmoqda. Biroz kuting.');
    return;
  }
  if (raw === BTN_PDF) {
    await startPdfFlow(chatId);
    return;
  }
  if (curMode === 'pdf_collect') {
    if (raw === BTN_PDF_CANCEL || raw === BTN_BACK) {
      await cancelPdfFlow(chatId);
      return;
    }
    if (raw === BTN_PDF_DONE) {
      const s = getPdfSession(chatId);
      if (!s) {
        mode.set(chatId, 'main');
        await bot.sendMessage(
          chatId,
          `PDF sessiyasi muddati tugadi. «${BTN_PDF}» tugmasini qaytadan bosing.`,
          mainKeyboardFor(chatId)
        );
        return;
      }
      if (!s.images.length) {
        await bot.sendMessage(chatId, 'Avval kamida bitta rasm yuboring.', pdfCollectKeyboard());
        return;
      }
      mode.set(chatId, 'pdf_name');
      await bot.sendMessage(
        chatId,
        `PDF ga nom bering.\n\nNomni yozib yuboring (masalan: «Shartnoma»).`,
        kb([[{ text: BTN_PDF_CANCEL }]])
      );
      return;
    }
    await bot.sendMessage(
      chatId,
      `Rasm yuboring yoki «${BTN_PDF_DONE}» tugmasini bosing.`,
      pdfCollectKeyboard()
    );
    return;
  }
  if (curMode === 'pdf_name') {
    if (raw === BTN_PDF_CANCEL || raw === BTN_BACK) {
      await cancelPdfFlow(chatId);
      return;
    }
    await handlePdfNameInput(chatId, raw);
    return;
  }

  // --- Ovoz klonlash bosqichlari ---
  if (curMode === 'clone_sample') {
    if (raw === BTN_BACK || raw === BTN_PDF_CANCEL) {
      await showSettingsMenu(chatId);
      return;
    }
    if (raw === BTN_MY_VOICES) {
      await showVoicesMenu(chatId);
      return;
    }
    await bot.sendMessage(
      chatId,
      'Matnni o\'qib, ovozli xabar qilib yuboring (mikrofon tugmasi orqali).',
      clonePreviewKeyboard()
    );
    return;
  }
  if (curMode === 'clone_name') {
    const p = pendingClone.get(chatId);
    if (raw === BTN_PDF_CANCEL || raw === BTN_BACK) {
      pendingClone.delete(chatId);
      if (p && p.sample) {
        voiceSampleDeleteLocal(p.sample);
        voiceSampleDeleteCloud(p.sample).catch(() => {});
      }
      mode.set(chatId, 'menu');
      await bot.sendMessage(chatId, 'Ovoz klonlash bekor qilindi.\n\n⚙️ Ovoz sozlamalari', settingsKeyboardFor(chatId));
      return;
    }
    if (!p) {
      mode.set(chatId, 'main');
      await bot.sendMessage(chatId, 'Bu jarayon eskirgan. Qaytadan boshlang.', mainKeyboardFor(chatId));
      return;
    }
    const name = cleanVoiceName(raw);
    const list = userVoices(chatId);
    if (!name) {
      await bot.sendMessage(chatId, 'Nom bo\'sh bo\'lmasin. Ovozga nom yozing:', cloneNameKeyboard());
      return;
    }
    if (list.some((v) => v.name === name)) {
      await bot.sendMessage(chatId, 'Bu nom band. Boshqa nom yozing:', cloneNameKeyboard());
      return;
    }
    list.push({ id: p.voiceId, name, t: Date.now(), sample: p.sample || null });
    clonedVoices.set(chatId, list);
    cloneSel.set(chatId, p.voiceId);
    pendingClone.delete(chatId);
    mode.set(chatId, 'main');
    saveData();
    await bot.sendMessage(
      chatId,
      `✅ «${name}» ovozi saqlandi va tanlandi.\n\n` +
        `Endi «${BTN_TTS}» tugmasini bosib matn yozsangiz, u shu ovozda o'qiladi.\n` +
        `Boshqa ovozni tanlash uchun «${BTN_SETTINGS}» → «${BTN_MY_VOICES}» bo'limiga o'ting.`,
      mainKeyboardFor(chatId)
    );
    return;
  }
  if (curMode === 'clone_select') {
    if (raw === BTN_BACK) {
      await showSettingsMenu(chatId);
      return;
    }
    if (raw === BTN_MY_VOICE) {
      await startCloneFlow(chatId);
      return;
    }
    const list = userVoices(chatId);
    if (raw.startsWith('🗑 ')) {
      const nm = raw.slice(2).trim();
      const idx = list.findIndex((v) => v.name === nm);
      if (idx >= 0) {
        const [v] = list.splice(idx, 1);
        if (cloneSel.get(chatId) === v.id) cloneSel.delete(chatId);
        clonedVoices.set(chatId, list);
        saveData();
        if (v.sample) {
          voiceSampleDeleteLocal(v.sample);
          voiceSampleDeleteCloud(v.sample).catch(() => {});
        }
        await bot.sendMessage(chatId, `🗑 «${v.name}» o'chirildi.`);
      }
      await showVoicesMenu(chatId);
      return;
    }
    const name = stripCheck(raw);
    const g = GENDERS.find((x) => builtinVoiceLabel(x) === name);
    if (g) {
      const s = getSettings(chatId);
      s.gender = g.id;
      saveSettings();
      cloneSel.set(chatId, g.id);
      saveData();
      mode.set(chatId, 'main');
      await bot.sendMessage(
        chatId,
        `✅ Tanlangan ovoz: «${builtinVoiceLabel(g)}».\n\nEndi «${BTN_TTS}» tugmasini bosib matn yozsangiz, shu ovozda o'qiladi.`,
        mainKeyboardFor(chatId)
      );
      return;
    }
    const v = list.find((x) => x.name === name);
    if (v) {
      cloneSel.set(chatId, v.id);
      saveData();
      mode.set(chatId, 'main');
      await bot.sendMessage(
        chatId,
        `✅ Tanlangan ovoz: «${v.name}».\n\nEndi «${BTN_TTS}» tugmasini bosib matn yozsangiz, shu ovozda o'qiladi.`,
        mainKeyboardFor(chatId)
      );
      return;
    }
    await bot.sendMessage(chatId, 'Ro\'yxatdan ovozni tanlang yoki 🗑 tugmasi bilan o\'chiring.', voicesKeyboard(chatId));
    return;
  }

  // --- Instagram linki ---
  const igMatch = raw.match(IG_REGEX);
  if (igMatch) {
    await downloadInstagram(chatId, igMatch[0]);
    return;
  }

  // --- YouTube video yoki Shorts linki ---
  const ytId = ytVideoIdFromText(raw);
  if (ytId) {
    await showYtPreview(chatId, ytId);
    return;
  }

  // --- Asosiy tugmalar ---
  if (raw === BTN_COVER) {
    await showCoverMenu(chatId);
    return;
  }
  if (raw === BTN_TTS) {
    mode.set(chatId, 'tts');
    ttsAt.set(chatId, Date.now());
    await bot.sendMessage(
      chatId,
      `Matni yozing yoki kitob betini rasmga olib yuboring — ovozga aylantiraman. 🎤\n\n` +
        `ℹ️ Har bir matnga ${TTS_FREE_CHARS} belgi bepul — bu limit tugamaydi.\n` +
        `Agar bitta matn ${TTS_FREE_CHARS} belgidan oshsa, ortiqcha belgilar paketdan ayriladi.`,
      mainKeyboardFor(chatId)
    );
    return;
  }

  if (raw === BTN_SETTINGS) {
    await showSettingsMenu(chatId);
    return;
  }

  if (raw === BTN_MY_VOICE) {
    await startCloneFlow(chatId);
    return;
  }

  if (raw === BTN_MY_VOICES) {
    await showVoicesMenu(chatId);
    return;
  }

  // --- Ovoz sozlamalari bo'limlari ---
  if (raw === BTN_SPEED) {
    mode.set(chatId, 'speed');
    await speedMenu(chatId);
    return;
  }

  if (raw === BTN_CHARACTER) {
    mode.set(chatId, 'character');
    await characterMenu(chatId);
    return;
  }

  if (raw === BTN_TTS_PACK) {
    mode.set(chatId, 'menu');
    await sendTtsPackMenu(chatId);
    return;
  }

  if (raw === BTN_BACK) {
    if (curMode === 'speed' || curMode === 'character') {
      await showSettingsMenu(chatId);
    } else {
      mode.set(chatId, 'main');
      ttsAt.delete(chatId);
      await bot.sendMessage(chatId, 'Bosh menyu. Tugmalardan birini tanlang:', mainKeyboardFor(chatId));
    }
    return;
  }

  // --- Tezlik tanlash ---
  if (curMode === 'speed') {
    const opt = SPEEDS.find((s) => s.label === text);
    if (opt) {
      const s = getSettings(chatId);
      s.speed = opt.id;
      saveSettings();
      await bot.sendMessage(chatId, `${CHECK}Tezlik: ${opt.label}`);
      await speedMenu(chatId);
      return;
    }
  }

  // --- Harakter tanlash ---
  if (curMode === 'character') {
    const opt = CHARACTERS.find((c) => c.label === text);
    if (opt) {
      const s = getSettings(chatId);
      s.character = opt.id;
      saveSettings();
      await bot.sendMessage(chatId, `${CHECK}Harakter: ${opt.label}`);
      await characterMenu(chatId);
      return;
    }
  }

  // --- Ovoz almashtirish rejimida matn ---
  if (curMode === 'cover') {
    await bot.sendMessage(
      chatId,
      '🎵 Qo\'shiqni MP3 yoki audio fayl qilib yuboring. Ohang va cho\'zilishlar saqlanadi.',
      kb([[{ text: BTN_BACK }]])
    );
    return;
  }

  // --- Matnni ovozga aylantirish ---
  // Har bir matn uchun avval «🎤 Matndan ovozga» tugmasi bosilgan bo'lishi kerak
  if (curMode === 'tts' && Date.now() - (ttsAt.get(chatId) || 0) <= TTS_WINDOW_MS) {
    mode.set(chatId, 'main');
    ttsAt.delete(chatId);
    const chk = ttsLimitCheck(chatId, raw);
    if (!chk.ok) {
      await sendTtsLimitNotice(chatId, chk.len);
      return;
    }
    await generateAndSendTts(chatId, raw, chk.over);
    return;
  }

  // Sozlamalar menyusidagi matn
  if (curMode === 'menu' || curMode === 'settings') {
    await bot.sendMessage(chatId, 'Tugmalardan birini tanlang:', settingsKeyboardFor(chatId));
    return;
  }

  // /kalit bilan boshlangan matn, lekin TTS rejimi yoqilmagan
  if (keyMsg) {
    await bot.sendMessage(chatId, `Ovoz uchun avval «${BTN_TTS}» tugmasini bosing.`);
    return;
  }

  // Tugma bosilmagan oddiy matn: musiqa qidirish
  await musicSearch(chatId, raw);
});

// ---------- Inline tugmalar (musiqa qidiruvi) ----------
async function handleCallback(q) {
  const msg = q.message;
  const data = q.data || '';
  const answer = (extra) => bot.answerCallbackQuery(q.id, extra).catch(() => {});
  if (!msg) { await answer(); return; }
  const chatId = msg.chat.id;
  if (q.from) registerUser(q.from);
  const [type, id, arg] = data.split(':');

  if (type === 'subchk') {
    await handleSubCheck(chatId, msg, answer);
    return;
  }
  if (type === 'acco') {
    await answer();
    await showAccount(chatId);
    return;
  }
  if (type === 'wdr') {
    await answer();
    await askWithdrawAmount(chatId);
    return;
  }
  if (isBlocked(chatId)) {
    await answer({ text: 'Siz botdan bloklangansiz.' });
    return;
  }
  if (!(await checkSubscribed(chatId))) {
    await answer({ text: 'Avval kanal(lar)ga obuna bo\'ling.' });
    await sendSubscriptionPrompt(chatId);
    return;
  }
  if (await handleAdminCallback(chatId, data, msg, answer)) return;

  // --- Bosh menyu va umumiy ortga ---
  if (type === 'backmain') {
    await answer();
    mode.set(chatId, 'main');
    ttsAt.delete(chatId);
    coverPending.delete(Number(chatId));
    wdPending.delete(chatId);
    await bot.sendMessage(chatId, 'Bosh menyu. Tugmalardan birini tanlang:', mainKeyboardFor(chatId));
    return;
  }
  if (type === 'ttsback') {
    await answer();
    await showSettingsMenu(chatId);
    return;
  }

  // --- Hisob raqamini to'ldirish (pul tushirish) ---
  if (type === 'depstart') {
    await answer();
    await startDepositFlow(chatId);
    return;
  }
  if (type === 'depback') {
    await answer();
    await showAccount(chatId);
    return;
  }
  if (type === 'accxfer') {
    await answer();
    const avail = availableBalance(Number(chatId));
    mode.set(chatId, 'acc_xfer');
    await bot.sendMessage(
      chatId,
      `📥 Referal pulni hisob raqamga o'tkazish\n\n` +
        `💵 Mavjud referal hisobingiz: ${fmtSom(avail)} so'm\n\n` +
        `Qancha o'tkazmoqchisiz? Miqdorni yozib yuboring.\nNamuna: 20000`,
      kb([[{ text: BTN_BACK }]])
    );
    return;
  }
  if (type === 'depamt') {
    const uid = Number(chatId);
    const amount = Number(id);
    if (!DEPOSIT_AMOUNTS.includes(amount)) {
      await answer({ text: "❌ Summa noto'g'ri." });
      return;
    }
    if (accountBlocked.has(Number(chatId))) {
      await answer({ text: '🚫 Hisob raqami vaqtincha bloklangan.' });
      return;
    }
    await answer({ text: "💳 To'lov ma'lumotlari yuborilmoqda..." });
    if (!paymentCard) {
      await bot
        .sendMessage(
          chatId,
          "⚠️ To'lov kartasi hali qo'shilmagan. Birozdan keyin qayta urinib ko'ring yoki admin bilan bog'laning.",
          mainKeyboardFor(chatId)
        )
        .catch(() => {});
      return;
    }
    depositPick.set(uid, { amount, t: Date.now() });
    coverBuyAt.delete(uid);
    ttsPick.delete(uid);
    const accNo = accountNoFor(uid);
    const bu = users.get(uid);
    notifyPaymentAdmins(
      `🛒 Hisobni to'ldirishga kirdi\n\n` +
        `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
        `🆔 ID: ${chatId}\n` +
        `💳 Hisob raqami: ${accNo}\n` +
        `💵 Summa: ${fmtSom(amount)} so'm\n` +
        `🕒 Vaqt: ${fmtUz(Date.now())}\n\n` +
        `Chek kelishi bilan yana xabar boradi.`
    ).catch(() => {});
    await bot
      .editMessageText(`💵 Summa: ${fmtSom(amount)} so'm tanlandi.`, { chat_id: chatId, message_id: msg.message_id })
      .catch(() => {});
    await bot
      .sendMessage(
        chatId,
        `💳 To'lov uchun karta\n\n` +
          `Karta raqami: <b>${escHtml(paymentCard)}</b>\n` +
          `Summa: <b>${escHtml(fmtSom(amount))} so'm</b>\n` +
          `Nima uchun: Hisob raqamini to'ldirish\n` +
          `💳 Hisob raqami: ${escHtml(accNo)}\n\n` +
          `1. Yuqoridagi kartaga ${fmtSom(amount)} so'm o'tkazing.\n` +
          `2. Chekni rasmga oling.\n` +
          `3. Rasmni shu chatga yuboring va ostiga «chek» deb yozing.\n\n` +
          `Admin chekni tekshirib, hisobingizni to'ldiradi.`,
        { parse_mode: 'HTML', reply_markup: mainKeyboardFor(chatId).reply_markup }
      )
      .catch(() => {});
    return;
  }

  // --- Ovoz almashtirish: natija tanlash (ovoz / musiqa / ikkisi) ---
  if (type === 'cvback') {
    await answer();
    coverPending.delete(Number(chatId));
    await showCoverMenu(chatId);
    return;
  }
  if (type === 'cvout') {
    await answer();
    const uid = Number(chatId);
    const p = coverPending.get(uid);
    if (!p || Date.now() - p.at > 30 * 60 * 1000) {
      coverPending.delete(uid);
      await bot
        .sendMessage(chatId, "⏳ Qo'shiq eskirgan. MP3 faylni qayta yuboring.", mainKeyboardFor(chatId))
        .catch(() => {});
      return;
    }
    const choice = [1, 2, 3].includes(Number(id)) ? Number(id) : 3;
    const free = coverIsFree(uid);
    const cred = coverCredits.get(uid) || 0;
    const trialLeft = coverTrialLeft(uid);
    if (!free && cred <= 0 && trialLeft <= 0) {
      coverPending.delete(uid);
      await bot
        .sendMessage(
          chatId,
          `⚠️ Bepul sinovlaringiz tugadi (${COVER_FREE_TRIALS}/${COVER_FREE_TRIALS}).\n💵 Narx: ${fmtSom(coverPrice)} so'm.`,
          mainKeyboardFor(chatId)
        )
        .catch(() => {});
      await showCoverMenu(chatId);
      return;
    }
    if (coverBusy.has(uid)) {
      await bot.sendMessage(chatId, "⏳ Oldingi qo'shiq hali ishlanmoqda. U tugagach, yana urinib ko'ring.").catch(() => {});
      return;
    }
    coverPending.delete(uid);
    let refund = null;
    if (!free) {
      if (cred > 0) {
        if (cred <= 1) coverCredits.delete(uid);
        else coverCredits.set(uid, cred - 1);
        refund = { type: 'credit' };
      } else {
        coverTrials.set(uid, (coverTrials.get(uid) || 0) + 1);
        refund = { type: 'trial' };
      }
      scheduleSave();
    }
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
    processCoverChoice(chatId, p, choice, refund).catch((e) => console.error('Ovoz almashtirish xato:', e.message));
    return;
  }

  // --- TTS limitini sotib olish ---
  // --- TTS limitini sotib olish (hisob raqamidagi puldan) ---
  if (type === 'ttsbuy') {
    await answer();
    const uid = Number(chatId);
    const pack = ttsPackAt(id);
    ttsPick.set(uid, pack.idx);
    coverBuyAt.delete(uid);
    depositPick.delete(uid);
    const acc = accountBalance(uid);
    const canAcc = acc >= pack.price;
    const buyText =
      `💳 Limitni oshirish\n\n` +
      `ℹ️ Har bir matnga ${TTS_FREE_CHARS} belgi bepul — bu limit tugamaydi.\n` +
      `Bitta matn ${TTS_FREE_CHARS} belgidan oshsa, ortiqcha belgilar paketdan ayriladi.\n\n` +
      `📦 Paket: ${pack.chars} belgi — ${fmtSom(pack.price)} so'm\n` +
      `💳 Hisob raqamidagi pul: ${fmtSom(acc)} so'm\n\n` +
      (canAcc
        ? `ℹ️ «💳 Hisobimdan sotib olish» tugmasini bosing.`
        : `⚠️ Hisobingizda pul yetarli emas. «${BTN_DEPOSIT}» tugmasini bosing.`);
    const rows = [];
    if (canAcc) rows.push([{ text: '💳 Hisobimdan sotib olish', callback_data: `ttsacc:${pack.idx}` }]);
    rows.push([{ text: BTN_DEPOSIT, callback_data: 'depstart:0' }]);
    rows.push([{ text: '⬅️ Ortga', callback_data: 'ttsback:0' }]);
    await bot.sendMessage(chatId, buyText, { reply_markup: { inline_keyboard: rows } });
    return;
  }
  if (type === 'ttsacc') {
    const uid = Number(chatId);
    if (accountBlocked.has(uid)) {
      await answer({ text: '🚫 Hisob raqami vaqtincha bloklangan.' });
      return;
    }
    const pack = ttsPackAt(id);
    const acc = accountBalance(uid);
    if (acc < pack.price) {
      await answer({ text: `Hisobingizda yetarli pul yo'q. Hisobingiz: ${fmtSom(acc)} so'm, paket narxi: ${fmtSom(pack.price)} so'm.` });
      return;
    }
    await answer({ text: '✅ Sotib olindi.' });
    const w = { t: Date.now(), uid, chars: pack.chars, price: pack.price, status: 'approved', method: 'account' };
    ttsPurchases.push(w);
    if (ttsPurchases.length > 5000) ttsPurchases.splice(0, ttsPurchases.length - 5000);
    ttsExtraChars.set(uid, (ttsExtraChars.get(uid) || 0) + pack.chars);
    scheduleSave();
    const left = ttsExtraChars.get(uid) || 0;
    const balLeft = accountBalance(uid);
    await bot
      .editMessageText(
        `✅ Paket hisobingizdan sotib olindi.\n\n📦 +${pack.chars} belgi qo'shildi\n💵 To'lov: ${fmtSom(pack.price)} so'm (hisobdan)\n📊 Qolgan paket limiti: ${left} belgi\n💵 Qolgan hisob: ${fmtSom(balLeft)} so'm`,
        { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [[{ text: '⬅️ Ortga', callback_data: 'ttsback:0' }]] } }
      )
      .catch(() => {});
    const bu = users.get(uid);
    notifyPaymentAdmins(
      `💵 Hisobdan paket sotib olindi\n\n` +
        `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
        `🆔 ID: ${chatId}\n` +
        `📦 Paket: ${pack.chars} belgi — ${fmtSom(pack.price)} so'm\n` +
        `💵 Hisobdan ayrildi: ${fmtSom(pack.price)} so'm\n` +
        `📊 Qolgan hisob: ${fmtSom(balLeft)} so'm\n` +
        `🕒 Vaqt: ${fmtUz(w.t)}`
    ).catch(() => {});
    await bot
      .sendMessage(
        chatId,
        `✅ Limit oshirildi!\n\n📦 +${pack.chars} belgi qo'shildi.\nEndi bir martada ${ttsLimitFor(uid)} belgigacha matn yuborishingiz mumkin.\n💵 Qolgan hisob: ${fmtSom(balLeft)} so'm`
      )
      .catch(() => {});
    return;
  }
  if (type === 'ttsbuy_old') {
    await answer();
    const pack = ttsPackAt(id);
    ttsPick.set(Number(chatId), pack.idx);
    coverBuyAt.delete(Number(chatId));
    const bu = users.get(Number(chatId));
    notifyPaymentAdmins(
      `🛒 Paket sotib olishga kirdi\n\n` +
        `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
        `🆔 ID: ${chatId}\n` +
        `📦 Paket: ${pack.chars} belgi — ${fmtSom(pack.price)} so'm\n` +
        `🕒 Vaqt: ${fmtUz(Date.now())}\n\n` +
        `Chek kelishi bilan yana xabar boradi.`
    ).catch(() => {});
    const avail = availableBalance(Number(chatId));
    const canBal = avail >= pack.price;
    const buyText =
      `💳 Limitni oshirish\n\n` +
      `ℹ️ Har bir matnga ${TTS_FREE_CHARS} belgi bepul — bu limit tugamaydi.\n` +
      `Bitta matn ${TTS_FREE_CHARS} belgidan oshsa, ortiqcha belgilar paketdan ayriladi.\n\n` +
      `📦 Paket: ${pack.chars} belgi — ${fmtSom(pack.price)} so'm\n` +
      `💵 Referal balansingiz: ${fmtSom(avail)} so'm\n\n` +
      (paymentCard
        ? `Karta orqali: «✅ Sotib olaman» tugmasini bosing.\n` +
          `Referal balansdan: «💵 Balansdan sotib olish» tugmasini bosing.\n`
        : canBal
          ? `To'lov kartasi hali qo'shilmagan, lekin referal balansingiz yetarli. «💵 Balansdan sotib olish» tugmasini bosing.\n`
          : `⚠️ To'lov kartasi hali qo'shilmagan. Referal balansingiz ham yetarli emas.\n`);
    const rows = [];
    if (paymentCard) rows.push([{ text: '✅ Sotib olaman', callback_data: `ttsbuypay:${pack.idx}` }]);
    if (canBal) rows.push([{ text: '💵 Balansdan sotib olish', callback_data: `ttsbal:${pack.idx}` }]);
    rows.push([{ text: rows.length ? '❌ Bekor qilish' : '❌ Yopish', callback_data: 'ttsbuyx:0' }]);
    await bot.sendMessage(chatId, buyText, { reply_markup: { inline_keyboard: rows } });
    return;
  }
  if (type === 'ttsbal') {
    const uid = Number(chatId);
    const pack = ttsPackAt(id);
    const avail = availableBalance(uid);
    if (avail < pack.price) {
      await answer({ text: `Balansingizda yetarli mablag' yo'q. Balans: ${fmtSom(avail)} so'm, paket narxi: ${fmtSom(pack.price)} so'm.` });
      return;
    }
    await answer({ text: '✅ Sotib olindi.' });
    const w = { t: Date.now(), uid, chars: pack.chars, price: pack.price, status: 'approved', method: 'balance' };
    ttsPurchases.push(w);
    if (ttsPurchases.length > 5000) ttsPurchases.splice(0, ttsPurchases.length - 5000);
    ttsExtraChars.set(uid, (ttsExtraChars.get(uid) || 0) + pack.chars);
    scheduleSave();
    const left = ttsExtraChars.get(uid) || 0;
    const balLeft = availableBalance(uid);
    await bot
      .editMessageText(
        `✅ Paket referal balansidan sotib olindi.\n\n📦 +${pack.chars} belgi qo'shildi\n💵 To'lov: ${fmtSom(pack.price)} so'm (balansdan)\n📊 Qolgan paket limiti: ${left} belgi`,
        { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }
      )
      .catch(() => {});
    const bu = users.get(uid);
    notifyPaymentAdmins(
      `💵 Balansdan paket sotib olindi\n\n` +
        `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
        `🆔 ID: ${chatId}\n` +
        `📦 Paket: ${pack.chars} belgi — ${fmtSom(pack.price)} so'm\n` +
        `💵 Balansdan ayrildi: ${fmtSom(pack.price)} so'm\n` +
        `📊 Qolgan balans: ${fmtSom(balLeft)} so'm\n` +
        `🕒 Vaqt: ${fmtUz(w.t)}`
    ).catch(() => {});
    await bot
      .sendMessage(
        chatId,
        `✅ Limit oshirildi!\n\n📦 +${pack.chars} belgi qo'shildi.\nEndi bir martada ${ttsLimitFor(uid)} belgigacha matn yuborishingiz mumkin.\n💵 Qolgan balans: ${fmtSom(balLeft)} so'm`
      )
      .catch(() => {});
    return;
  }
  if (type === 'ttsbuyx') {
    await answer();
    ttsPick.delete(Number(chatId));
    await bot.editMessageText('❌ Sotib olish bekor qilindi.', {
      chat_id: chatId,
      message_id: msg.message_id,
    }).catch(() => {});
    return;
  }
  if (type === 'ttsbuypay') {
    await answer();
    await bot.editMessageText('⏳ To\'lov ma\'lumotlari yuborilmoqda...', {
      chat_id: chatId,
      message_id: msg.message_id,
    }).catch(() => {});
    await sendTtsPayInfo(chatId, id);
    return;
  }

  // --- Ovoz almashtirish: to'lov ---
  // --- Ovoz almashtirish: hisob raqamidagi puldan sotib olish ---
  if (type === 'cvbuy') {
    const uid = Number(chatId);
    if (accountBlocked.has(uid)) {
      await answer({ text: '🚫 Hisob raqami vaqtincha bloklangan.' });
      return;
    }
    const acc = accountBalance(uid);
    if (acc < coverPrice) {
      await answer({ text: `Hisobingizda yetarli pul yo'q. Hisobingiz: ${fmtSom(acc)} so'm, narx: ${fmtSom(coverPrice)} so'm.` });
      await bot
        .sendMessage(
          chatId,
          `⚠️ Hisobingizda pul yetarli emas.\n\n💵 Hisobingiz: ${fmtSom(acc)} so'm\n🎵 Narx: ${fmtSom(coverPrice)} so'm\n\n«${BTN_DEPOSIT}» tugmasi orqali hisobingizni to'ldiring.`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: BTN_DEPOSIT, callback_data: 'depstart:0' }],
                [{ text: '⬅️ Ortga', callback_data: 'backmain:0' }],
              ],
            },
          }
        )
        .catch(() => {});
      return;
    }
    await answer({ text: '✅ Sotib olindi.' });
    const w = { t: Date.now(), uid, price: coverPrice, status: 'approved', method: 'account' };
    coverPurchases.push(w);
    if (coverPurchases.length > 5000) coverPurchases.splice(0, coverPurchases.length - 5000);
    coverCredits.set(uid, (coverCredits.get(uid) || 0) + 1);
    scheduleSave();
    const balLeft = accountBalance(uid);
    await bot
      .editMessageText(
        `✅ Ovoz almashtirish hisobingizdan sotib olindi.\n\n🎵 +1 ta almashtirish\n💵 To'lov: ${fmtSom(w.price)} so'm (hisobdan)\n💵 Qolgan hisob: ${fmtSom(balLeft)} so'm\n\nEndi qo'shiq MP3 faylini yuboring.`,
        { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [[{ text: '⬅️ Ortga', callback_data: 'backmain:0' }]] } }
      )
      .catch(() => {});
    const bu = users.get(uid);
    notifyPaymentAdmins(
      `💵 Hisobdan ovoz almashtirish sotib olindi\n\n` +
        `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
        `🆔 ID: ${chatId}\n` +
        `🎵 Xizmat: Ovoz almashtirish — 1 qo'shiq\n` +
        `💵 Hisobdan ayrildi: ${fmtSom(w.price)} so'm\n` +
        `📊 Qolgan hisob: ${fmtSom(balLeft)} so'm\n` +
        `🕒 Vaqt: ${fmtUz(w.t)}`
    ).catch(() => {});
    mode.set(chatId, 'cover');
    await bot
      .sendMessage(
        chatId,
        `✅ To'lov amalga oshirildi!\n\n🎵 Endi qo'shiqni MP3 fayl qilib shu chatga yuboring. Ohang va cho'zilishlar saqlanadi.`,
        mainKeyboardFor(chatId)
      )
      .catch(() => {});
    return;
  }
  if (type === 'cvbuy_old') {
    await answer();
    if (!paymentCard) {
      await bot
        .sendMessage(chatId, "⚠️ To'lov kartasi hali qo'shilmagan. Birozdan keyin qayta urinib ko'ring yoki admin bilan bog'laning.", mainKeyboardFor(chatId))
        .catch(() => {});
      return;
    }
    coverBuyAt.set(Number(chatId), Date.now());
    ttsPick.delete(Number(chatId));
    const bu = users.get(Number(chatId));
    notifyPaymentAdmins(
      `🛒 Ovoz almashtirishga kirdi\n\n` +
        `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
        `🆔 ID: ${chatId}\n` +
        `🎵 Xizmat: Ovoz almashtirish — 1 qo'shiq\n` +
        `💵 Summa: ${fmtSom(coverPrice)} so'm\n` +
        `🕒 Vaqt: ${fmtUz(Date.now())}\n\n` +
        `Chek kelishi bilan yana xabar boradi.`
    ).catch(() => {});
    await bot.editMessageText("⏳ To'lov ma'lumotlari yuborilmoqda...", {
      chat_id: chatId,
      message_id: msg.message_id,
    }).catch(() => {});
    await bot
      .sendMessage(
        chatId,
        `💳 To'lov uchun karta\n\n` +
          `Karta raqami: <b>${escHtml(paymentCard)}</b>\n` +
          `Summa: <b>${escHtml(fmtSom(coverPrice))} so'm</b>\n` +
          `Nima uchun: Ovoz almashtirish — 1 qo'shiq\n\n` +
          `1. Yuqoridagi kartaga ${fmtSom(coverPrice)} so'm o'tkazing.\n` +
          `2. Chekni rasmga oling.\n` +
          `3. Rasmni shu chatga yuboring va ostiga «chek» deb yozing.\n\n` +
          `Admin chekni tekshirib, xizmatni ochib beradi.`,
        { parse_mode: 'HTML', reply_markup: mainKeyboardFor(chatId).reply_markup }
      )
      .catch(() => {});
    return;
  }
  if (type === 'cvbal') {
    const uid = Number(chatId);
    const avail = availableBalance(uid);
    if (avail < coverPrice) {
      await answer({ text: `Balansingizda yetarli mablag' yo'q. Balans: ${fmtSom(avail)} so'm, narx: ${fmtSom(coverPrice)} so'm.` });
      return;
    }
    await answer({ text: '✅ Sotib olindi.' });
    const w = { t: Date.now(), uid, price: coverPrice, status: 'approved', method: 'balance' };
    coverPurchases.push(w);
    if (coverPurchases.length > 5000) coverPurchases.splice(0, coverPurchases.length - 5000);
    coverCredits.set(uid, (coverCredits.get(uid) || 0) + 1);
    scheduleSave();
    const balLeft = availableBalance(uid);
    await bot
      .editMessageText(
        `✅ Ovoz almashtirish referal balansidan sotib olindi.\n\n🎵 +1 ta almashtirish\n💵 To'lov: ${fmtSom(w.price)} so'm (balansdan)\n💵 Qolgan balans: ${fmtSom(balLeft)} so'm\n\nEndi qo'shiq MP3 faylini yuboring.`,
        { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }
      )
      .catch(() => {});
    const bu = users.get(uid);
    notifyPaymentAdmins(
      `💵 Balansdan ovoz almashtirish sotib olindi\n\n` +
        `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
        `🆔 ID: ${chatId}\n` +
        `🎵 Xizmat: Ovoz almashtirish — 1 qo'shiq\n` +
        `💵 Balansdan ayrildi: ${fmtSom(w.price)} so'm\n` +
        `📊 Qolgan balans: ${fmtSom(balLeft)} so'm\n` +
        `🕒 Vaqt: ${fmtUz(w.t)}`
    ).catch(() => {});
    mode.set(chatId, 'cover');
    await bot
      .sendMessage(
        chatId,
        `✅ To'lov amalga oshirildi!\n\n🎵 Endi qo'shiqni MP3 fayl qilib shu chatga yuboring. Ohang va cho'zilishlar saqlanadi.`,
        mainKeyboardFor(chatId)
      )
      .catch(() => {});
    return;
  }
  if (type === 'cvcancel') {
    await answer();
    await bot.editMessageText('❌ Bekor qilindi.', {
      chat_id: chatId,
      message_id: msg.message_id,
    }).catch(() => {});
    return;
  }

  // --- YouTube video tugmalari ---
  if (type === 'yv') {
    await answer();
    await showYtQuality(chatId, msg, id);
    return;
  }
  if (type === 'ya') {
    await answer({ text: '⏳ Musiqa ajratib olinmoqda...' });
    downloadYtAudio(chatId, id).catch((e) => console.error('YouTube musiqa xato:', e.message));
    return;
  }
  if (type === 'yq') {
    const ytHeight = Number(arg);
    if (!YT_QUALITIES.includes(ytHeight)) {
      await answer({ text: 'Sifat noto\'g\'ri tanlandi.' });
      return;
    }
    await answer({ text: '⏳ Yuklanmoqda...' });
    downloadYtVideo(chatId, id, ytHeight).catch((e) => console.error('YouTube video xato:', e.message));
    return;
  }

  const s = searches.get(id);

  if (type === 'mx') {
    await answer();
    searches.delete(id);
    await bot.editMessageText('Qidiruv bekor qilindi.', {
      chat_id: chatId,
      message_id: msg.message_id,
    }).catch(() => {});
    return;
  }

  if (!s) {
    await answer({ text: 'Bu qidiruv eskirgan. Qaytadan qidiring.' });
    return;
  }

  if (type === 'mp') {
    const totalPages = Math.max(1, Math.ceil(s.items.length / MUSIC_PAGE_SIZE));
    const page = Number(arg);
    if (!Number.isFinite(page) || page < 0) { await answer({ text: 'Bu birinchi sahifa.' }); return; }
    if (page >= totalPages) { await answer({ text: 'Bu oxirgi sahifa.' }); return; }
    await answer();
    const p = musicPage(id, page);
    if (p) {
      await bot.editMessageText(p.text, {
        chat_id: chatId,
        message_id: msg.message_id,
        reply_markup: p.reply_markup,
      }).catch(() => {});
    }
    return;
  }

  if (type === 'ms') {
    const idx = Number(arg);
    const item = s.items[idx];
    if (!item) { await answer(); return; }
    await answer({ text: '⏳ Yuklanmoqda...' });
    // Ro'yxat va tugmalar o'zgartirilmaydi, shuning uchun bir nechta qo'shiq tanlash mumkin
    downloadMusic(chatId, item).catch((e) => console.error('Musiqa yuklash xato:', e.message));
    return;
  }
  await answer();
}

bot.on('callback_query', (q) => {
  handleCallback(q).catch((e) => console.error('Callback xato:', e.message));
});

// ---------- Ishonchli polling (uzilishlarda o'zi qayta ulanadi) ----------
// Telegram bilan aloqa alohida https moduli orqali: fon yuklamalari unga xalaqit bermaydi
let updateOffset = 0;
let pollErrors = 0;

function fetchUpdates(timeoutSec, abortMs) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      offset: updateOffset,
      timeout: timeoutSec,
      limit: 100,
      allowed_updates: ['message', 'callback_query', 'my_chat_member'],
    });
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        path: `/bot${TOKEN}/getUpdates`,
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          clearTimeout(timer);
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error(`JSON xato (HTTP ${res.statusCode})`));
          }
        });
      }
    );
    const timer = setTimeout(() => req.destroy(new Error('timeout')), abortMs);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}

async function pollLoop() {
  for (;;) {
    try {
      const data = await fetchUpdates(25, 45000);
      if (!data.ok) throw new Error(data.description || 'API xato');
      pollErrors = 0;
      for (const upd of data.result || []) {
        updateOffset = Math.max(updateOffset, upd.update_id + 1);
        const m = upd.message;
        const c = upd.callback_query;
        if (m) console.log('Xabar:', m.chat && m.chat.id, String(m.text || m.caption || '[boshqa]').slice(0, 60).replace(/\n/g, ' '));
        else if (c) console.log('Callback:', c.data);
        try {
          bot.processUpdate(upd);
        } catch (e) {
          console.error('Update xato:', e.message);
        }
      }
    } catch (e) {
      pollErrors++;
      if (pollErrors <= 3 || pollErrors % 20 === 0) console.error('Polling xato:', e.message);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

process.on('unhandledRejection', (e) => console.error('Unhandled:', e && e.message ? e.message : e));
process.on('uncaughtException', (e) => console.error('Uncaught:', e && e.message ? e.message : e));

// ---------- Telegram Mini App (Web App) ----------
// Botning o'z HTTP serverida /app sahifasi va /api/app/* API'lari xizmat qiladi.
// Foydalanuvchi Telegram WebApp initData orqali tekshiriladi (bot tokeni bilan HMAC).
const WEBAPP_DIR = path.join(__dirname, 'webapp');
const WEBAPP_DEV = process.env.WEBAPP_DEV === '1'; // faqat lokal sinov uchun
const WEB_FILE_TTL_MS = 30 * 60 * 1000;
const WEB_AUDIO_MAX_BYTES = 30 * 1024 * 1024;
const WEB_IMG_MAX_BYTES = 15 * 1024 * 1024;
const WEB_PDF_MAX_BYTES = 32 * 1024 * 1024;
const WEB_TOPUP_MAX_BYTES = 14 * 1024 * 1024;
const WEB_STEMS_MAX_SEC = 600;
const webFiles = new Map(); // token -> { buf, mime, name, exp }
const webJobs = new Map(); // jobId -> { id, uid, status, stage, error, files, created }
const webTtsBusy = new Set();
const webCoverBusy = new Set();
let webStemsChain = Promise.resolve();
let webCoverChain = Promise.resolve();

// Umumiy ish (job) tizimi: barcha uzoq xizmatlar jarayon foizi bilan qaytadi.
function webNewJob(uid, kind) {
  const id = randomBytes(12).toString('hex');
  const job = { id, uid, kind, status: 'queued', stage: 'queued', progress: 0, error: null, errorCode: null, files: null, result: null, duration: null, created: Date.now() };
  webJobs.set(id, job);
  return job;
}
function webJobUpdate(job, pct, stage) {
  if (typeof pct === 'number' && Number.isFinite(pct)) {
    const p = Math.max(0, Math.min(99, Math.round(pct)));
    if (p >= job.progress) job.progress = p;
  }
  if (stage) job.stage = stage;
}
function webJobDone(job, result) {
  job.status = 'done';
  job.stage = 'done';
  job.progress = 100;
  job.result = result || null;
}
function webJobFail(job, code, message) {
  job.status = 'error';
  job.stage = 'error';
  job.error = message || 'Xatolik yuz berdi.';
  job.errorCode = code || 'error';
}
function webJobPayload(job) {
  return {
    ok: true,
    id: job.id,
    kind: job.kind,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    error: job.error || null,
    errorCode: job.errorCode || null,
    files: job.files || null,
    result: job.result || null,
    duration: job.duration || null,
  };
}

function webCleanup() {
  const now = Date.now();
  for (const [k, v] of webFiles) if (v.exp <= now) webFiles.delete(k);
  for (const [k, j] of webJobs) if (now - j.created > 60 * 60 * 1000) webJobs.delete(k);
}
setInterval(webCleanup, 5 * 60 * 1000).unref();

function webStoreFile(buf, mime, name, ttlMs = WEB_FILE_TTL_MS) {
  const token = randomBytes(18).toString('hex');
  webFiles.set(token, { buf, mime, name, exp: Date.now() + ttlMs });
  return token;
}

function webJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  res.end(body);
}

function webReadBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(Object.assign(new Error('body_big'), { code: 'big' }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

async function webJsonBody(req, limit = 200000) {
  const raw = await webReadBody(req, limit);
  if (!raw.length) return {};
  try {
    const obj = JSON.parse(raw.toString('utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) {
    return {};
  }
}

function webMultipartBoundary(req) {
  const ct = String(req.headers['content-type'] || '');
  if (!/^multipart\/form-data/i.test(ct)) return null;
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  return m ? String(m[1] || m[2] || '').trim() : null;
}

function parseMultipart(buf, boundary) {
  const fields = {};
  const files = [];
  const sep = Buffer.from('--' + boundary);
  let pos = buf.indexOf(sep);
  if (pos < 0) return { fields, files };
  while (true) {
    pos += sep.length;
    if (buf[pos] === 45 && buf[pos + 1] === 45) break; // -- (oxiri)
    if (buf[pos] === 13 && buf[pos + 1] === 10) pos += 2;
    const headEnd = buf.indexOf('\r\n\r\n', pos);
    if (headEnd < 0) break;
    const head = buf.slice(pos, headEnd).toString('utf8');
    const next = buf.indexOf(sep, headEnd + 4);
    if (next < 0) break;
    let dataEnd = next;
    if (dataEnd - 2 >= headEnd + 4 && buf[dataEnd - 2] === 13 && buf[dataEnd - 1] === 10) dataEnd -= 2;
    const data = buf.slice(headEnd + 4, dataEnd);
    const nameM = /name="([^"]*)"/i.exec(head);
    const fileM = /filename="([^"]*)"/i.exec(head);
    const ctM = /content-type:\s*([^\r\n;]+)/i.exec(head);
    if (nameM) {
      const name = nameM[1];
      if (fileM) {
        files.push({
          field: name,
          filename: path.basename(fileM[1] || 'fayl').replace(/[\\/:*?"<>|]/g, '_'),
          mime: ctM ? ctM[1].trim().toLowerCase() : 'application/octet-stream',
          data,
        });
      } else {
        fields[name] = data.toString('utf8');
      }
    }
    pos = next;
  }
  return { fields, files };
}

function webImageKind(buf) {
  if (buf && buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf && buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  return null;
}

// Telegram WebApp initData ni bot tokeni bilan tekshiradi (HMAC-SHA256)
function validateTelegramInitData(initData, botToken) {
  try {
    if (!initData || !botToken) return null;
    const params = new URLSearchParams(String(initData));
    const hash = params.get('hash') || '';
    if (!/^[0-9a-f]{64}$/i.test(hash)) return null;
    params.delete('hash');
    const pairs = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
    const calc = createHmac('sha256', secret).update(dataCheckString).digest('hex');
    const a = Buffer.from(calc, 'hex');
    const b = Buffer.from(hash, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const authDate = Number(params.get('auth_date')) || 0;
    if (!authDate || Date.now() / 1000 - authDate > 7 * 24 * 3600) return null;
    let user = null;
    try {
      user = JSON.parse(params.get('user') || 'null');
    } catch (e) {
      user = null;
    }
    if (!user || !Number(user.id)) return null;
    return { user, authDate };
  } catch (e) {
    return null;
  }
}

async function webAuth(req) {
  if (WEBAPP_DEV && req.headers['x-dev-uid']) {
    const id = Number(req.headers['x-dev-uid']);
    if (!id) return null;
    const u = users.get(id) || { id, first_name: 'Sinov', username: 'dev' };
    registerUser(u);
    return { uid: id, user: u };
  }
  let raw = req.headers['x-telegram-init-data'] || '';
  const authH = String(req.headers['authorization'] || '');
  if (!raw && /^tma\s+/i.test(authH)) raw = authH.replace(/^tma\s+/i, '').trim();
  const ok = validateTelegramInitData(Array.isArray(raw) ? raw[0] : raw, TOKEN);
  if (!ok) return null;
  registerUser(ok.user);
  return { uid: Number(ok.user.id), user: ok.user };
}

function webServeFile(req, res, token) {
  const f = webFiles.get(token);
  if (!f || f.exp <= Date.now()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end("Fayl topilmadi yoki muddati tugagan. Qayta urinib ko'ring.");
    return;
  }
  const total = f.buf.length;
  const headers = {
    'content-type': f.mime,
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=1800',
    'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`,
  };
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
    if (m) {
      let start = m[1] === '' ? Math.max(0, total - Number(m[2])) : Number(m[1]);
      let end = m[1] !== '' && m[2] !== '' ? Math.min(total - 1, Number(m[2])) : total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.writeHead(416, { 'content-range': `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${total}`,
        'content-length': end - start + 1,
      });
      res.end(f.buf.slice(start, end + 1));
      return;
    }
  }
  res.writeHead(200, { ...headers, 'content-length': total });
  res.end(f.buf);
}

async function webServeStatic(res, file, mime) {
  try {
    const buf = await fs.promises.readFile(path.join(WEBAPP_DIR, file));
    res.writeHead(200, {
      'content-type': mime,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-length': buf.length,
    });
    res.end(buf);
  } catch (e) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Sahifa topilmadi');
  }
}

async function webRequireSubscribed(res, uid) {
  if (!channels.length) return true;
  const ok = await checkSubscribed(uid).catch(() => false);
  if (ok) return true;
  webJson(res, 403, {
    ok: false,
    error: 'subscribe',
    message: "Botdan foydalanish uchun kanal(lar)ga obuna bo'ling.",
    channels: channels.map((c) => ({ title: c.title || 'Kanal', link: c.link })),
  });
  return false;
}

function webAccountPayload(uid, tgUser) {
  const u = users.get(uid) || {};
  const st = referralStats(uid);
  const tx = [];
  for (const d of accountDeposits) {
    if (Number(d.uid) === uid) tx.push({ t: d.t, kind: 'deposit', title: "Hisobni to'ldirish", amount: Number(d.amount) || 0, status: d.status, method: d.method });
  }
  for (const t of accountTransfers) {
    if (Number(t.uid) === uid) tx.push({ t: t.t, kind: 'transfer', title: "Referaldan o'tkazma", amount: Number(t.amount) || 0, status: 'approved' });
  }
  for (const w of accountWithdrawals) {
    if (Number(w.uid) === uid) tx.push({ t: w.t, kind: 'withdraw', title: 'Hisobdan yechish', amount: -(Number(w.amount) || 0), status: 'approved' });
  }
  for (const p of ttsPurchases) {
    if (Number(p.uid) === uid) tx.push({ t: p.t, kind: 'tts', title: `TTS paket — ${p.chars} belgi`, amount: -(Number(p.price) || 0), status: p.status, method: p.method });
  }
  for (const p of coverPurchases) {
    if (Number(p.uid) === uid) tx.push({ t: p.t, kind: 'cover', title: "Ovoz almashtirish — 1 qo'shiq", amount: -(Number(p.price) || 0), status: p.status, method: p.method });
  }
  tx.sort((a, b) => b.t - a.t);
  const cur = getSettings(uid);
  const voices = [
    ...GENDERS.map((g) => ({ id: 'builtin:' + g.id, name: builtinVoiceLabel(g), builtin: true, gender: g.id })),
    ...userVoices(uid).map((v) => ({ id: v.id, name: v.name, builtin: false })),
  ];
  return {
    ok: true,
    admin: webAdminPayload(uid),
    user: {
      id: uid,
      first_name: u.first_name || (tgUser && tgUser.first_name) || '',
      last_name: u.last_name || (tgUser && tgUser.last_name) || '',
      username: u.username || (tgUser && tgUser.username) || '',
      photo_url: (tgUser && tgUser.photo_url) || '',
    },
    account: {
      no: accountNoFor(uid),
      balance: accountBalance(uid),
      referralBalance: availableBalance(uid),
      referralStats: st,
      spent: balanceSpent(uid),
      withdrawn: withdrawnTotal(uid),
      blocked: accountBlocked.has(uid),
    },
    tts: {
      free: TTS_FREE_CHARS,
      extra: ttsExtraChars.get(uid) || 0,
      limit: ttsLimitFor(uid),
      packs: ttsPacks.map((p, i) => ({ idx: i, chars: p.chars, price: p.price })),
    },
    cover: {
      price: coverPrice,
      trialsLeft: coverTrialLeft(uid),
      trialsTotal: COVER_FREE_TRIALS,
      credits: coverCredits.get(uid) || 0,
      free: coverIsFree(uid),
      maxMb: COVER_MAX_MB,
      maxSec: COVER_MAX_SEC,
    },
    deposit: {
      amounts: DEPOSIT_AMOUNTS,
      card: paymentCard,
      pending: accountDeposits
        .filter((d) => Number(d.uid) === uid && d.status === 'pending')
        .map((d) => ({ t: d.t, amount: d.amount, account: d.account })),
    },
    voices,
    settings: { speed: cur.speed, gender: cur.gender, character: cur.character },
    speeds: SPEEDS.map((s) => ({ id: s.id, label: s.label })),
    characters: CHARACTERS.map((c) => ({ id: c.id, label: c.label })),
    tx: tx.slice(0, 40),
    promo: PROMO_BOT,
  };
}

function probeChannels(file) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'default=nw=1:nk=1', file],
      { timeout: 30000 },
      (err, stdout) => {
        const n = Number(String(stdout || '').trim());
        resolve(!err && Number.isFinite(n) ? n : 0);
      }
    );
  });
}

function webStemsErrorText(e) {
  const code = e && e.code;
  if (code === 'bad_audio') return "Audio faylni o'qib bo'lmadi. MP3 yoki M4A fayl yuklang.";
  if (code === 'short') return "Tanlangan qism juda qisqa. Kamida 3 soniya bo'lsin.";
  if (code === 'big') return 'Fayl juda katta. 30 MB dan kichik audio yuklang.';
  return "Ajratib bo'lmadi. Qayta urinib ko'ring.";
}

// Python skriptini ishga tushirib, "PROGRESS n" qatorlaridan foizni o'qiydi
function pyRunProgress(args, onPct, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const proc = spawn('python3', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { proc.kill('SIGKILL'); } catch { /* muhim emas */ }
      reject(new Error('python timeout'));
    }, timeoutMs);
    proc.stdout.on('data', (d) => {
      for (const line of d.toString().split('\n')) {
        const m = /^PROGRESS\s+(\d+)/.exec(line.trim());
        if (m && onPct) { try { onPct(Math.max(0, Math.min(100, Number(m[1])))); } catch { /* muhim emas */ } }
      }
    });
    proc.stderr.on('data', (d) => { err = (err + d.toString()).slice(-2000); });
    proc.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error('python: ' + (err.trim().slice(-300) || 'exit ' + code)));
    });
  });
}

// Bir nechta mp3 bo'lakni bitta mp3 ga birlashtiradi
async function webConcatMp3(dir, parts, outName) {
  const out = path.join(dir, outName);
  if (parts.length === 1) {
    fs.copyFileSync(parts[0], out);
    return out;
  }
  const listFile = path.join(dir, outName + '.txt');
  fs.writeFileSync(listFile, parts.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-vn', '-c:a', 'copy', out], 300000);
  return out;
}

function webStoreAudioFile(buf, mime, fname) {
  return { url: '/api/app/file/' + webStoreFile(buf, mime, fname), name: fname, size: buf.length };
}

// Yuqori sifatli ajratish: ElevenLabs audio-isolation + spektral instrumental (bo'laklab)
async function webStemsAI(job, dir, wavO, len, mode, base, files) {
  if (!ELEVEN_KEY) throw Object.assign(new Error('no_key'), { code: 'auth' });
  const total = Math.max(1, Math.ceil(len / ELEVEN_STS_CHUNK_SEC));
  const partLen = len / total;
  const vocalParts = [];
  const instParts = [];
  for (let i = 0; i < total; i++) {
    const start = i * partLen;
    const plen = i === total - 1 ? len - start : partLen;
    const partMp3 = path.join(dir, `part${i}.mp3`);
    await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-ss', start.toFixed(3), '-t', plen.toFixed(3), '-i', wavO, '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', partMp3], 300000);
    webJobUpdate(job, 12 + (i / total) * 52, 'split');
    const vocal = path.join(dir, `vocal${i}.mp3`);
    let ok = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      try {
        const isoRaw = path.join(dir, `iso${i}.mp3`);
        fs.writeFileSync(isoRaw, await elevenIsolateVoice(fs.readFileSync(partMp3)));
        await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', isoRaw, '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', vocal], 300000);
        const d1 = await probeDurSafe(partMp3);
        const d2 = await probeDurSafe(vocal);
        if (!d2 || (d1 && Math.abs(d1 - d2) > 2.0)) throw new Error('vocal_align');
        ok = true;
      } catch (e) {
        lastErr = e;
        console.error(`Stems AI vokal xato (${i}, urinish ${attempt + 1}):`, e.message);
        if (e.code === 'quota' || e.code === 'auth' || e.code === 'copyright') throw e;
      }
    }
    if (!ok) throw lastErr || new Error('vocal_fail');
    vocalParts.push(vocal);
    webJobUpdate(job, 12 + ((i + 0.5) / total) * 52, 'split');
    if (mode === 'both' || mode === 'music') {
      const instFile = path.join(dir, `inst${i}.mp3`);
      let instOk = false;
      try {
        const wavPart = path.join(dir, `p${i}.wav`);
        const wavV = path.join(dir, `v${i}.wav`);
        const wavI = path.join(dir, `i${i}.wav`);
        await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', partMp3, '-vn', '-ar', '32000', '-ac', '2', '-c:a', 'pcm_s16le', wavPart]);
        await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', vocal, '-vn', '-ar', '32000', '-ac', '2', '-c:a', 'pcm_s16le', wavV]);
        await pyRun([path.join(__dirname, 'vocalcut.py'), wavPart, wavV, wavI]);
        await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', wavI, '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', instFile]);
        instOk = true;
      } catch (e) {
        console.error(`Stems instrumental xato (${i}):`, e.message);
      }
      if (!instOk) {
        await ffRun([
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', partMp3, '-i', vocal,
          '-filter_complex', '[1:a]volume=-1[inv];[0:a][inv]amix=inputs=2:normalize=0:duration=first[out]',
          '-map', '[out]', '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', instFile,
        ], 300000);
      }
      instParts.push(instFile);
    }
    webJobUpdate(job, 12 + ((i + 1) / total) * 52, 'split');
  }
  webJobUpdate(job, 68, 'encode');
  if (mode === 'both' || mode === 'vocals') {
    const allV = await webConcatMp3(dir, vocalParts, 'vocal-all.mp3');
    files.vocals = webStoreAudioFile(fs.readFileSync(allV), 'audio/mpeg', `vokal-${base}.mp3`);
  }
  if (mode === 'both' || mode === 'music') {
    const allI = await webConcatMp3(dir, instParts, 'inst-all.mp3');
    files.music = webStoreAudioFile(fs.readFileSync(allI), 'audio/mpeg', `musiqa-${base}.mp3`);
  }
  webJobUpdate(job, 80, 'encode');
}

// Bepul (lokal) ajratish: markaziy kanal usuli
async function webStemsLocal(job, dir, wavO, mode, base, files) {
  webJobUpdate(job, 22, 'split');
  const wavV = path.join(dir, 'voc.wav');
  const wavM = path.join(dir, 'mus.wav');
  await pyRunProgress([path.join(__dirname, 'stemsplit.py'), wavO, wavV, wavM], (p) => webJobUpdate(job, 22 + p * 0.56, 'split'), 600000);
  webJobUpdate(job, 80, 'encode');
  const parts = [['vocals', wavV, 'vokal'], ['music', wavM, 'musiqa']];
  const active = parts.filter(([key]) => mode === 'both' || mode === key);
  let n = 0;
  for (const [key, wav, label] of active) {
    const mp3 = path.join(dir, key + '.mp3');
    await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', wav, '-vn', '-ar', '44100', '-b:a', '192k', mp3], 300000);
    files[key] = webStoreAudioFile(fs.readFileSync(mp3), 'audio/mpeg', `${label}-${base}.mp3`);
    n++;
    webJobUpdate(job, 82 + (n / Math.max(1, active.length)) * 14, 'encode');
  }
}

// Mini App cover: foydalanuvchi ovozini aniqlash
function webResolveCoverVoice(uid, rawVoice) {
  const id = String(rawVoice || '');
  if (id.startsWith('builtin:')) {
    const g = GENDERS.find((x) => x.id === id.slice('builtin:'.length));
    if (g) return { id: g.voiceId, name: builtinVoiceLabel(g), builtin: true, gender: g.id };
  } else if (id) {
    const v = userVoices(uid).find((x) => x.id === id);
    if (v) return { id: v.id, name: v.name, sample: v.sample || null };
  }
  const s = getSettings(uid);
  const g = GENDERS.find((x) => x.id === s.gender) || GENDERS[1];
  return { id: g.voiceId, name: builtinVoiceLabel(g), builtin: true, gender: g.id };
}

async function webRunCoverJob(job, uid, buf, voice, mode, refund) {
  try {
    job.status = 'processing';
    webJobUpdate(job, 3, 'probe');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcover-'));
    try {
      const src = path.join(dir, 'input');
      fs.writeFileSync(src, buf);
      const dur = await probeDurSafe(src);
      if (!dur) throw Object.assign(new Error('bad_audio'), { code: 'bad_audio' });
      if (dur < 3) throw Object.assign(new Error('short'), { code: 'short' });
      if (dur > COVER_MAX_SEC) throw Object.assign(new Error('long'), { code: 'long' });
      const choice = mode === 'voice' ? 1 : mode === 'mix' ? 2 : 3;
      const onProgress = (frac, stage) => webJobUpdate(job, 5 + Math.max(0, Math.min(1, frac)) * 90, stage || 'Ovoz almashtirilmoqda...');
      const { voiceBuf, mixBuf } = await coverConvert(uid, buf, voice, choice, onProgress);
      webJobUpdate(job, 96, 'encode');
      const safe = String(voice.name || 'ovoz').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'ovoz';
      const files = {};
      if (choice === 1 || choice === 3) {
        if (!voiceBuf) throw Object.assign(new Error('voice_missing'), { code: 'vocal' });
        files.voice = webStoreAudioFile(voiceBuf, 'audio/mpeg', `ovoz-${safe}.mp3`);
      }
      if (choice === 2 || choice === 3) {
        if (!mixBuf) throw Object.assign(new Error('mix_missing'), { code: 'vocal' });
        files.mix = webStoreAudioFile(mixBuf, 'audio/mpeg', `musiqa-bilan-${safe}.mp3`);
      }
      job.files = files;
      job.duration = Math.round(dur * 10) / 10;
      addUsage(uid, 'voice_cover', voice.name);
      scheduleSave();
      webJobDone(job, {
        voiceName: voice.name,
        duration: job.duration,
        trialsLeft: coverTrialLeft(uid),
        credits: coverCredits.get(uid) || 0,
        free: coverIsFree(uid),
        mode,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (e) {
    console.error('Mini App cover xato:', e.message);
    if (refund && refund.type === 'credit') {
      coverCredits.set(uid, (coverCredits.get(uid) || 0) + 1);
      scheduleSave();
    } else if (refund && refund.type === 'trial') {
      const used = coverTrials.get(uid) || 0;
      if (used > 1) coverTrials.set(uid, used - 1);
      else coverTrials.delete(uid);
      scheduleSave();
    }
    const extra = refund ? (refund.type === 'trial' ? ' Bepul sinovingiz saqlanib qoldi.' : " To'lovingiz saqlanib qoldi.") : '';
    webJobFail(job, (e && e.code) || 'cover', coverErrorText(e) + extra);
  } finally {
    webCoverBusy.delete(uid);
  }
}

async function webRunTtsJob(job, uid, p) {
  try {
    job.status = 'processing';
    webJobUpdate(job, 8, 'generate');
    const audio = await textToSpeech(p.text, uid, p.voiceOverride, { speed: p.speed, character: p.character }, (frac) => {
      webJobUpdate(job, 8 + Math.round(Math.min(1, frac) * 50), 'generate');
    });
    webJobUpdate(job, 62, 'convert');
    // Telegram WebView'da ogg ba'zi qurilmalarda ijrolanmaydi: barcha qurilmada ishlashi uchun MP3 ga aylantiramiz
    let outBuf = audio;
    let isOgg = audio.length > 4 && audio.slice(0, 4).toString('latin1') === 'OggS';
    if (isOgg) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-tts-'));
      try {
        const src = path.join(dir, 'in.ogg');
        const dst = path.join(dir, 'out.mp3');
        fs.writeFileSync(src, audio);
        await ffRun(['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vn', '-ar', '44100', '-b:a', '128k', dst], 120000);
        const mp3 = fs.readFileSync(dst);
        if (mp3.length > 512) {
          outBuf = mp3;
          isOgg = false;
        }
      } catch (e) {
        console.error('WebApp TTS mp3 xato:', e.message);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    webJobUpdate(job, 92, 'encode');
    chargeTtsExtra(uid, p.over);
    addHistory(uid, { t: Date.now(), text: p.text, s: { ...getSettings(uid), speed: p.speed, character: p.character } });
    addUsage(uid, 'tts', p.text.slice(0, 120));
    scheduleSave();
    const fname = isOgg ? 'ovoz.ogg' : 'ovoz.mp3';
    const token = webStoreFile(outBuf, isOgg ? 'audio/ogg' : 'audio/mpeg', fname);
    webJobDone(job, {
      url: '/api/app/file/' + token,
      filename: fname,
      used: p.len,
      over: p.over,
      extraLeft: ttsExtraChars.get(uid) || 0,
      limit: ttsLimitFor(uid),
    });
  } catch (e) {
    console.error('WebApp TTS xato:', e.message);
    const quota = /quota_exceeded|quota|credits|limit/i.test(e.message || '');
    webJobFail(job, quota ? 'quota' : 'tts', quota ? "Ovoz xizmatining limiti tugagan. Keyinroq urinib ko'ring." : "Ovoz tayyorlanmadi. Qayta urinib ko'ring.");
  } finally {
    webTtsBusy.delete(uid);
  }
}

function webStemBaseName(name) {
  const base = String(name || '')
    .replace(/\.[a-z0-9]{1,6}$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  return base || 'qoshiq';
}

// Ajratish ishi: bitta vaqtda bitta ish bajariladi (Render bepul CPU xotirasi uchun)
async function webRunStemsJob(job, buf, origName, opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stems-'));
  try {
    job.status = 'processing';
    webJobUpdate(job, 4, 'probe');
    const src = path.join(dir, 'input');
    fs.writeFileSync(src, buf);
    const dur = await probeDurSafe(src);
    if (!dur) throw Object.assign(new Error('bad_audio'), { code: 'bad_audio' });
    let start = Number(opts.start);
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (start >= dur - 3) start = 0;
    let end = Number(opts.end);
    if (!Number.isFinite(end) || end <= 0 || end > dur) end = dur;
    if (end - start < 3) throw Object.assign(new Error('short'), { code: 'short' });
    if (end - start > WEB_STEMS_MAX_SEC) end = start + WEB_STEMS_MAX_SEC;
    const len = end - start;
    const mode = ['both', 'vocals', 'music'].includes(opts.mode) ? opts.mode : 'both';
    const base = webStemBaseName(origName);
    webJobUpdate(job, 10, 'cut');
    const wavO = path.join(dir, 'orig.wav');
    // Har qanday audio (mono ham) stereo 44.1 kHz wav ga keltiriladi
    await ffRun([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-ss', start.toFixed(3), '-t', len.toFixed(3), '-i', src,
      '-vn', '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', wavO,
    ], 600000);
    const files = {};
    let method = 'free';
    let note = '';
    if (ELEVEN_KEY) {
      try {
        await webStemsAI(job, dir, wavO, len, mode, base, files);
        method = 'ai';
      } catch (e) {
        console.error("Stems AI xato, bepul usulga o'tamiz:", e.message);
        note = e.code === 'quota' || e.code === 'auth'
          ? 'AI limiti tugagan, bepul usul ishlatildi.'
          : 'Bepul usul ishlatildi.';
        for (const k of Object.keys(files)) delete files[k];
      }
    }
    if (method !== 'ai') {
      await webStemsLocal(job, dir, wavO, mode, base, files);
      webJobUpdate(job, 95, 'encode');
    }
    job.files = files;
    job.duration = Math.round(len * 10) / 10;
    job.result = { method, note };
    addUsage(job.uid, 'stems', `${base} — ${Math.round(len)} soniya`);
    scheduleSave();
    webJobDone(job, job.result);
  } catch (e) {
    console.error('Stems xato:', e.message);
    webJobFail(job, (e && e.code) || 'stems', webStemsErrorText(e));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Mini App: admin panel (faqat egasi va ruxsatli adminlar) ----------
function webUserLabel(id) {
  const u = users.get(Number(id));
  return u ? userLabel(u) : `ID: ${id}`;
}

function webPendingList() {
  const out = [];
  for (const d of accountDeposits) {
    if (d.status === 'pending') {
      out.push({
        kind: 'deposit',
        t: Number(d.t),
        uid: Number(d.uid),
        amount: Number(d.amount) || 0,
        account: d.account || '',
        who: webUserLabel(d.uid),
        title: "Hisobni to'ldirish",
        method: d.method || 'card',
      });
    }
  }
  for (const p of ttsPurchases) {
    if (p.status === 'pending') {
      out.push({
        kind: 'tts',
        t: Number(p.t),
        uid: Number(p.uid),
        amount: Number(p.price) || 0,
        chars: Number(p.chars) || 0,
        who: webUserLabel(p.uid),
        title: `TTS paket — ${p.chars} belgi`,
        method: p.method || 'card',
      });
    }
  }
  for (const p of coverPurchases) {
    if (p.status === 'pending') {
      out.push({
        kind: 'cover',
        t: Number(p.t),
        uid: Number(p.uid),
        amount: Number(p.price) || 0,
        who: webUserLabel(p.uid),
        title: "Ovoz almashtirish — 1 qo'shiq",
        method: p.method || 'card',
      });
    }
  }
  out.sort((a, b) => b.t - a.t);
  return out;
}

function webAdminPayload(uid) {
  const sup = isSuper(uid);
  const isAdm = isAdmin(uid);
  const perms = {};
  for (const p of PERMS) perms[p.id] = sup ? true : hasPerm(uid, p.id);
  const notices = adminNotices.get(Number(uid)) || [];
  return {
    isAdmin: isAdm,
    isSuper: sup,
    perms,
    permsList: PERMS.map((p) => ({
      id: p.id,
      label: p.label,
      granted: !!perms[p.id],
      superOnly: ADMIN_PERMS_SUPER_ONLY.includes(p.id),
    })),
    pendingCount: isAdm ? webPendingList().length : 0,
    noticeUnread: notices.filter((n) => !n.read).length,
    notices: notices.slice(-20).reverse(),
  };
}

async function webAdminBroadcast(byUid, text, ids) {
  let ok = 0;
  let fail = 0;
  for (const id of ids) {
    try {
      await bot.sendMessage(id, text);
      ok++;
    } catch (e) {
      fail++;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  try {
    await bot.sendMessage(byUid, `📢 E'lon yuborildi.\n\nYetkazildi: ${ok} ta\nXato: ${fail} ta`);
  } catch (e) { /* e'tiborsiz */ }
}

function webAdminAccProfile(targetUid) {
  const id = Number(targetUid);
  const u = users.get(id);
  let last = null;
  for (const d of accountDeposits) {
    if (Number(d.uid) === id && d.status === 'approved' && !d.wd) {
      const t = Number(d.t) || 0;
      if (!last || t > last.t) last = { t, amount: Number(d.amount) || 0 };
    }
  }
  for (const tr of accountTransfers) {
    if (Number(tr.uid) === id && !tr.wd) {
      const t = Number(tr.t) || 0;
      if (!last || t > last.t) last = { t, amount: Number(tr.amount) || 0 };
    }
  }
  return {
    uid: id,
    name: u ? u.first_name || 'Nomsiz' : 'Nomsiz',
    username: (u && u.username) || '',
    no: accountNos.get(id) || '',
    balance: accountBalance(id),
    referral: availableBalance(id),
    blocked: accountBlocked.has(id),
    last,
  };
}

async function webHandleAdminApi(req, res, url, uid) {
  const p = url.pathname;
  const method = req.method || 'GET';
  const gate = (perm) => {
    if (!isAdmin(uid)) {
      webJson(res, 403, { ok: false, error: 'forbidden', message: "Bu bo'lim faqat adminlar uchun." });
      return false;
    }
    if (perm && !hasPerm(uid, perm)) {
      webJson(res, 403, { ok: false, error: 'perm', message: "⛔ Sizda bu amal uchun ruxsat yo'q." });
      return false;
    }
    return true;
  };

  // --- Kutilayotgan to'lov so'rovlari (istalgan admin) ---
  if (p === '/api/app/admin/pending' && method === 'GET') {
    if (!gate()) return;
    return webJson(res, 200, { ok: true, items: webPendingList() });
  }
  if (p === '/api/app/admin/pending' && method === 'POST') {
    if (!gate()) return;
    const body = await webJsonBody(req);
    const kind = String(body.kind || '');
    const t = Number(body.t);
    const approve = !!body.approve;
    if (kind === 'deposit') {
      const d = accountDeposits.find((x) => Number(x.t) === t);
      if (!d) return webJson(res, 404, { ok: false, error: 'not_found', message: "So'rov topilmadi." });
      if (d.status !== 'pending') return webJson(res, 400, { ok: false, error: 'done', message: "Bu so'rov allaqachon ko'rib chiqilgan." });
      if (approve && accountBlocked.has(Number(d.uid))) {
        return webJson(res, 400, { ok: false, error: 'blocked', message: '🚫 Hisob raqami bloklangan. Avval blokdan chiqaring.' });
      }
      d.status = approve ? 'approved' : 'rejected';
      saveData();
      if (approve) {
        bot
          .sendMessage(
            d.uid,
            `✅ To'lovingiz tasdiqlandi!\n\n💰 Hisobingizga +${fmtSom(d.amount)} so'm tushdi.\n💵 Hisob raqamidagi pul: ${fmtSom(accountBalance(d.uid))} so'm\n\nHisobingizni «${BTN_ACCOUNT}» bo'limida ko'ring.`,
            mainKeyboardFor(d.uid)
          )
          .catch(() => {});
      } else {
        bot.sendMessage(d.uid, "❌ Hisobni to'ldirish to'lovi rad etildi.\n\nSavol bo'lsa, adminlarga murojaat qiling.").catch(() => {});
      }
      return webJson(res, 200, {
        ok: true,
        message: approve ? `✅ Tasdiqlandi: +${fmtSom(d.amount)} so'm` : '❌ So\'rov rad etildi.',
      });
    }
    if (kind === 'tts') {
      const item = ttsPurchases.find((x) => Number(x.t) === t);
      if (!item) return webJson(res, 404, { ok: false, error: 'not_found', message: "So'rov topilmadi." });
      if (item.status !== 'pending') return webJson(res, 400, { ok: false, error: 'done', message: "Bu so'rov allaqachon ko'rib chiqilgan." });
      item.status = approve ? 'approved' : 'rejected';
      if (approve) {
        const tu = Number(item.uid);
        ttsExtraChars.set(tu, (ttsExtraChars.get(tu) || 0) + item.chars);
      }
      saveData();
      if (approve) {
        bot
          .sendMessage(item.uid, `✅ Limit oshirildi!\n\n📦 +${item.chars} belgi qo'shildi.\nEndi bir martada ${ttsLimitFor(item.uid)} belgigacha matn yuborishingiz mumkin.`)
          .catch(() => {});
      } else {
        bot.sendMessage(item.uid, "❌ Limit sotib olish so'rovingiz rad etildi.\n\nSavol bo'lsa, adminlarga murojaat qiling.").catch(() => {});
      }
      return webJson(res, 200, {
        ok: true,
        message: approve ? `✅ Tasdiqlandi: +${item.chars} belgi` : '❌ So\'rov rad etildi.',
      });
    }
    if (kind === 'cover') {
      const item = coverPurchases.find((x) => Number(x.t) === t);
      if (!item) return webJson(res, 404, { ok: false, error: 'not_found', message: "So'rov topilmadi." });
      if (item.status !== 'pending') return webJson(res, 400, { ok: false, error: 'done', message: "Bu so'rov allaqachon ko'rib chiqilgan." });
      item.status = approve ? 'approved' : 'rejected';
      if (approve) {
        const cu = Number(item.uid);
        coverCredits.set(cu, (coverCredits.get(cu) || 0) + 1);
      }
      saveData();
      if (approve) {
        mode.set(Number(item.uid), 'cover');
        bot
          .sendMessage(item.uid, "✅ To'lovingiz tasdiqlandi!\n\n🎵 Endi qo'shiqni MP3 fayl qilib shu chatga yuboring. Ohang va cho'zilishlar saqlanadi.")
          .catch(() => {});
      } else {
        bot.sendMessage(item.uid, "❌ Ovoz almashtirish to'lovi rad etildi.\n\nSavol bo'lsa, adminlarga murojaat qiling.").catch(() => {});
      }
      return webJson(res, 200, { ok: true, message: approve ? '✅ Tasdiqlandi: +1 ta ovoz almashtirish' : '❌ So\'rov rad etildi.' });
    }
    return webJson(res, 400, { ok: false, error: 'kind', message: "So'rov turi noto'g'ri." });
  }

  // --- Admindan xabar (istalgan admin) ---
  if (p === '/api/app/admin/notices' && method === 'GET') {
    if (!gate()) return;
    const arr = (adminNotices.get(Number(uid)) || []).slice().reverse();
    return webJson(res, 200, { ok: true, notices: arr });
  }
  if (p === '/api/app/admin/notices/read' && method === 'POST') {
    if (!gate()) return;
    const arr = adminNotices.get(Number(uid)) || [];
    let n = 0;
    for (const x of arr) {
      if (!x.read) {
        x.read = true;
        n++;
      }
    }
    if (n) scheduleSave();
    return webJson(res, 200, { ok: true, read: n });
  }

  // --- Foydalanuvchilar ---
  if (p === '/api/app/admin/users' && method === 'GET') {
    if (!gate()) return;
    if (!hasPerm(uid, 'users') && !hasPerm(uid, 'message')) {
      return webJson(res, 403, { ok: false, error: 'perm', message: "⛔ Sizda bu amal uchun ruxsat yo'q." });
    }
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const pageSize = 20;
    let list = sortedUsers();
    if (q) {
      const qq = q.replace(/^@/, '');
      list = list.filter(
        (u) =>
          String(u.id) === qq ||
          String(u.username || '').toLowerCase().includes(qq) ||
          String(u.first_name || '').toLowerCase().includes(qq)
      );
    }
    const pages = Math.max(1, Math.ceil(list.length / pageSize));
    const page = Math.max(0, Math.min(Number(url.searchParams.get('page')) || 0, pages - 1));
    const slice = list.slice(page * pageSize, page * pageSize + pageSize);
    return webJson(res, 200, {
      ok: true,
      total: list.length,
      all: users.size,
      page,
      pages,
      users: slice.map((u) => ({
        id: u.id,
        first_name: u.first_name || '',
        username: u.username || '',
        admin: admins.has(u.id),
        super: isSuper(u.id),
        blocked: blockedUsers.has(u.id),
        left: leftUsers.has(u.id),
        exempt: exemptUsers.has(u.id),
      })),
    });
  }
  if (p === '/api/app/admin/user' && method === 'GET') {
    if (!gate('users')) return;
    const id = Number(url.searchParams.get('id'));
    const u = users.get(id);
    if (!u) return webJson(res, 404, { ok: false, error: 'not_found', message: 'Foydalanuvchi topilmadi.' });
    const a = admins.get(id);
    const out = {
      ok: true,
      user: {
        id: u.id,
        first_name: u.first_name || '',
        username: u.username || '',
        firstSeen: u.firstSeen || 0,
        lastSeen: u.lastSeen || 0,
        admin: !!a,
        super: isSuper(id),
        blocked: blockedUsers.has(id),
        left: leftUsers.has(id),
        exempt: exemptUsers.has(id),
      },
      account: {
        no: accountNos.get(id) || '',
        balance: accountBalance(id),
        referral: availableBalance(id),
        blocked: accountBlocked.has(id),
      },
      texts: [],
      usage: [],
      perms: null,
    };
    if (hasPerm(uid, 'stats')) {
      out.texts = (history.get(id) || [])
        .slice(-30)
        .reverse()
        .map((h) => ({ t: h.t, text: h.text }));
      out.usage = (usage.get(id) || [])
        .slice(-40)
        .reverse()
        .map((e) => ({ t: e.t, label: usageLabel(e.f), d: e.d || '' }));
    }
    if (hasPerm(uid, 'permissions') && a) {
      out.perms = PERMS.map((x) => ({
        id: x.id,
        label: x.label,
        granted: !!(a.perms && a.perms[x.id]),
        superOnly: ADMIN_PERMS_SUPER_ONLY.includes(x.id),
      }));
    }
    return webJson(res, 200, out);
  }
  if (p === '/api/app/admin/user' && method === 'POST') {
    if (!gate('users')) return;
    const body = await webJsonBody(req);
    const id = Number(body.id);
    const action = String(body.action || '');
    const u = users.get(id);
    if (!u) return webJson(res, 404, { ok: false, error: 'not_found', message: 'Foydalanuvchi topilmadi.' });
    if (isSuper(id)) return webJson(res, 403, { ok: false, error: 'super', message: "Bosh adminni o'zgartirib bo'lmaydi." });
    let message = '';
    const now = Date.now();
    if (action === 'block') {
      if (!blockedUsers.has(id)) {
        blockedUsers.add(id);
        addEvent({ t: now, id, type: 'out', reason: 'admin' });
      }
      message = '🚫 Foydalanuvchi bloklandi.';
    } else if (action === 'unblock') {
      blockedUsers.delete(id);
      message = '✅ Foydalanuvchi blokdan chiqarildi.';
    } else if (action === 'admin_add') {
      if (!admins.has(id)) {
        blockedUsers.delete(id);
        admins.set(id, { perms: { ...ALL_PERMS, voicecover: false, accountops: false, limits: false } });
        saveData();
        notifyAdminAppointed(id, uid).catch(() => {});
      }
      message = '🛡 Foydalanuvchi admin etib tayinlandi.';
    } else if (action === 'admin_remove') {
      admins.delete(id);
      message = "👑 Foydalanuvchi adminlikdan bo'shatildi.";
    } else if (action === 'exempt_on') {
      exemptUsers.add(id);
      message = '🕊 Majburiy obunalardan xalos qilindi.';
    } else if (action === 'exempt_off') {
      exemptUsers.delete(id);
      message = '📌 Majburiy obunalar tiklandi.';
    } else {
      return webJson(res, 400, { ok: false, error: 'action', message: "Amal noto'g'ri." });
    }
    saveData();
    return webJson(res, 200, { ok: true, message });
  }

  // --- Xabar yozish ---
  if (p === '/api/app/admin/message' && method === 'POST') {
    if (!gate('message')) return;
    const body = await webJsonBody(req);
    const id = Number(body.id);
    const text = String(body.text || '').trim();
    if (!text) return webJson(res, 400, { ok: false, error: 'empty', message: "Xabar matni bo'sh." });
    if (text.length > 4000) return webJson(res, 400, { ok: false, error: 'long', message: 'Xabar juda uzun (4000 belgigacha).' });
    const u = users.get(id);
    if (!u) return webJson(res, 404, { ok: false, error: 'not_found', message: 'Foydalanuvchi topilmadi.' });
    try {
      await bot.sendMessage(id, text);
    } catch (e) {
      return webJson(res, 502, { ok: false, error: 'send', message: "Xabarni yuborib bo'lmadi. Foydalanuvchi botni bloklagan bo'lishi mumkin." });
    }
    return webJson(res, 200, { ok: true, message: `✅ Xabar yuborildi: ${userLabel(u)}` });
  }

  // --- Barchaga e'lon ---
  if (p === '/api/app/admin/broadcast' && method === 'POST') {
    if (!gate('broadcast')) return;
    const body = await webJsonBody(req);
    const text = String(body.text || '').trim();
    if (!text) return webJson(res, 400, { ok: false, error: 'empty', message: "E'lon matni bo'sh." });
    if (text.length > 4000) return webJson(res, 400, { ok: false, error: 'long', message: "E'lon juda uzun (4000 belgigacha)." });
    const ids = [...users.keys()];
    webAdminBroadcast(uid, text, ids).catch(() => {});
    return webJson(res, 200, { ok: true, message: `📢 E'lon yuborilmoqda: ${ids.length} ta foydalanuvchi. Natija botga xabar qilib yuboriladi.` });
  }

  // --- Statistika ---
  if (p === '/api/app/admin/stats' && method === 'GET') {
    if (!gate('stats')) return;
    const totals = usageTotals().map((x) => ({ f: x.f, label: usageLabel(x.f), n: x.n, users: x.users }));
    return webJson(res, 200, {
      ok: true,
      summary: statsSummaryLines(),
      events: events.slice(-30).reverse().map(eventLine),
      totals,
      totalUsage: totalUsageCount(),
    });
  }
  if (p === '/api/app/admin/usage' && method === 'GET') {
    if (!gate('stats')) return;
    return webJson(res, 200, {
      ok: true,
      total: totalUsageCount(),
      totals: usageTotals().map((x) => ({ f: x.f, label: usageLabel(x.f), n: x.n, users: x.users })),
      recent: recentUsage(25).map(recentUsageLine),
    });
  }

  // --- Limitlar ---
  if (p === '/api/app/admin/limits' && method === 'GET') {
    if (!gate('limits')) return;
    const c = await limitsContent(url.searchParams.get('force') === '1');
    return webJson(res, 200, { ok: true, text: c.text, updated: Date.now() });
  }

  // --- Admin ruxsatlari ---
  if (p === '/api/app/admin/admins' && method === 'GET') {
    if (!gate('permissions')) return;
    const list = [...admins.entries()].map(([id, a]) => {
      const u = users.get(id);
      return {
        id,
        name: u ? userLabel(u) : String(id),
        perms: PERMS.map((x) => ({
          id: x.id,
          label: x.label,
          granted: !!(a.perms && a.perms[x.id]),
          superOnly: ADMIN_PERMS_SUPER_ONLY.includes(x.id),
        })),
      };
    });
    return webJson(res, 200, { ok: true, admins: list });
  }
  if (p === '/api/app/admin/perms' && method === 'POST') {
    if (!gate('permissions')) return;
    const body = await webJsonBody(req);
    const targetId = Number(body.id);
    const perm = String(body.perm || '');
    const grant = !!body.grant;
    const a = admins.get(targetId);
    if (!a || !PERMS.some((x) => x.id === perm)) return webJson(res, 404, { ok: false, error: 'not_found', message: 'Admin yoki ruxsat topilmadi.' });
    if (ADMIN_PERMS_SUPER_ONLY.includes(perm) && !isSuper(uid)) {
      return webJson(res, 403, { ok: false, error: 'super', message: 'Bu ruxsatni faqat bosh admin bera oladi.' });
    }
    const was = !!(a.perms && a.perms[perm]);
    a.perms[perm] = grant;
    saveData();
    if (grant && !was) notifyAdminNewPerm(targetId, perm, uid).catch(() => {});
    return webJson(res, 200, {
      ok: true,
      message: grant
        ? was ? 'Ruxsat allaqachon yoqilgan.' : `✅ Ruxsat yoqildi: ${adminPermLabel(perm)}`
        : `Ruxsat o'chirildi: ${adminPermLabel(perm)}`,
      granted: grant,
      changed: was !== grant,
    });
  }

  // --- To'lov sozlamalari ---
  if (p === '/api/app/admin/pay' && method === 'GET') {
    if (!gate('payment')) return;
    return webJson(res, 200, {
      ok: true,
      card: paymentCard,
      coverPrice,
      packs: ttsPacks.map((x, i) => ({ idx: i, chars: x.chars, price: x.price })),
    });
  }
  if (p === '/api/app/admin/pay' && method === 'POST') {
    if (!gate('payment')) return;
    const body = await webJsonBody(req);
    const action = String(body.action || '');
    if (action === 'card') {
      const card = normalizePayCard(body.card);
      if (!card) {
        return webJson(res, 400, { ok: false, error: 'card', message: "Karta raqami 16 xonali bo'lishi kerak. Namuna: 8600 1234 5678 9012" });
      }
      paymentCard = card;
      saveData();
      return webJson(res, 200, { ok: true, message: `✅ To'lov kartasi saqlandi: ${card}`, card });
    }
    if (action === 'pack_add') {
      const chars = Math.floor(Number(String(body.chars ?? '').replace(/\D/g, '')));
      const price = Math.floor(Number(String(body.price ?? '').replace(/\D/g, '')));
      if (!(chars >= 1 && chars <= 1000000) || !(price >= 100 && price <= 100000000)) {
        return webJson(res, 400, { ok: false, error: 'pack', message: "Belgi soni (1–1 000 000) va narxni (100 so'mdan) to'g'ri kiriting." });
      }
      ttsPacks.push({ chars, price });
      saveData();
      return webJson(res, 200, { ok: true, message: `✅ Paket qo'shildi: ${chars} belgi — ${fmtSom(price)} so'm` });
    }
    if (action === 'pack_del') {
      const idx = Number(body.idx);
      if (ttsPacks.length <= 1) return webJson(res, 400, { ok: false, error: 'pack', message: 'Kamida bitta paket qolishi kerak.' });
      if (!Number.isInteger(idx) || idx < 0 || idx >= ttsPacks.length) {
        return webJson(res, 404, { ok: false, error: 'not_found', message: 'Paket topilmadi.' });
      }
      const rem = ttsPacks.splice(idx, 1)[0];
      ttsPick.clear();
      saveData();
      return webJson(res, 200, { ok: true, message: `🗑 Paket o'chirildi: ${rem.chars} belgi — ${fmtSom(rem.price)} so'm` });
    }
    if (action === 'cover_price') {
      const price = Math.floor(Number(String(body.price ?? '').replace(/\D/g, '')));
      if (!(price >= 100 && price <= 100000000)) {
        return webJson(res, 400, { ok: false, error: 'price', message: "Narx noto'g'ri. 100 so'mdan katta raqam kiriting." });
      }
      coverPrice = price;
      saveData();
      return webJson(res, 200, { ok: true, message: `✅ Ovoz almashtirish narxi saqlandi: ${fmtSom(coverPrice)} so'm` });
    }
    return webJson(res, 400, { ok: false, error: 'action', message: "Amal noto'g'ri." });
  }

  // --- Majburiy obunalar ---
  if (p === '/api/app/admin/channels' && method === 'GET') {
    if (!gate('mandatory')) return;
    return webJson(res, 200, {
      ok: true,
      channels: channels.map((c, i) => ({ idx: i, title: c.title || c.link, link: c.link, ref: c.ref })),
    });
  }
  if (p === '/api/app/admin/channels' && method === 'POST') {
    if (!gate('mandatory')) return;
    const body = await webJsonBody(req);
    const action = String(body.action || '');
    if (action === 'add') {
      const parsed = parseChannelInput(body.link);
      if (!parsed) return webJson(res, 400, { ok: false, error: 'link', message: "Link noto'g'ri. Namuna: https://t.me/kanal_nomi" });
      if (parsed.invite) {
        return webJson(res, 400, { ok: false, error: 'link', message: "Maxfiy (invite) havolani tekshirib bo'lmaydi. Ochiq kanal havolasini (https://t.me/nomi) yuboring." });
      }
      if (channels.some((c) => c.ref.toLowerCase() === parsed.ref.toLowerCase())) {
        return webJson(res, 400, { ok: false, error: 'exists', message: "Bu kanal allaqachon majburiy obunalar ro'yxatida bor." });
      }
      try {
        const chat = await bot.getChat(parsed.ref);
        const botId = await getBotId();
        const mem = await bot.getChatMember(parsed.ref, botId);
        if (!['creator', 'administrator'].includes(mem.status)) {
          return webJson(res, 400, { ok: false, error: 'not_admin', message: "Bot bu kanalda admin emas. Botni kanal yoki guruhga admin qilib qo'shing." });
        }
        const title = chat.title || parsed.link;
        const link = /^https?:\/\//i.test(parsed.link) ? parsed.link : chat.username ? 'https://t.me/' + chat.username : parsed.link;
        channels.push({ ref: parsed.ref, link, title });
        saveData();
        return webJson(res, 200, { ok: true, message: `✅ Majburiy obuna qo'shildi: ${title}` });
      } catch (e) {
        return webJson(res, 400, { ok: false, error: 'chat', message: 'Kanal topilmadi yoki bot u yerda admin emas.' });
      }
    }
    if (action === 'del') {
      const idx = Number(body.idx);
      const c = channels[idx];
      if (!c) return webJson(res, 404, { ok: false, error: 'not_found', message: 'Kanal topilmadi.' });
      channels.splice(idx, 1);
      saveData();
      return webJson(res, 200, { ok: true, message: `✅ Kanal olib tashlandi: ${c.title || c.link}` });
    }
    return webJson(res, 400, { ok: false, error: 'action', message: "Amal noto'g'ri." });
  }

  // --- Hisob raqam orqali boshqarish ---
  if (p === '/api/app/admin/account' && method === 'GET') {
    if (!gate('accountops')) return;
    const no = String(url.searchParams.get('no') || '').replace(/\D/g, '');
    if (!no) return webJson(res, 400, { ok: false, error: 'no', message: 'Hisob raqamini kiriting.' });
    const target = accAdminUidByNo(no);
    if (!target) return webJson(res, 404, { ok: false, error: 'not_found', message: 'Bu hisob raqami topilmadi.' });
    return webJson(res, 200, { ok: true, profile: webAdminAccProfile(target) });
  }
  if (p === '/api/app/admin/account' && method === 'POST') {
    if (!gate('accountops')) return;
    const body = await webJsonBody(req);
    const target = Number(body.uid);
    const action = String(body.action || '');
    if (!target || !accountNos.has(target)) return webJson(res, 404, { ok: false, error: 'not_found', message: 'Hisob raqami topilmadi.' });
    if (action === 'add') {
      if (accountBlocked.has(target)) return webJson(res, 400, { ok: false, error: 'blocked', message: 'Hisob raqami bloklangan. Avval blokdan chiqaring.' });
      const amount = Math.floor(Number(String(body.amount ?? '').replace(/\D/g, '')));
      if (!(amount >= 100 && amount <= 100000000)) return webJson(res, 400, { ok: false, error: 'amount', message: "Summa noto'g'ri. Namuna: 50000" });
      accountDeposits.push({
        t: Date.now(),
        uid: target,
        account: accountNoFor(target),
        amount,
        status: 'approved',
        method: 'admin',
        by: Number(uid),
      });
      accountDeposits.sort((a, b) => a.t - b.t);
      if (accountDeposits.length > 5000) accountDeposits.splice(0, accountDeposits.length - 5000);
      saveData();
      bot
        .sendMessage(target, `✅ Hisobingizga ${fmtSom(amount)} so'm pul o'tkazildi.\n\n💵 Hisob raqamidagi pul: ${fmtSom(accountBalance(target))} so'm`, mainKeyboardFor(target))
        .catch(() => {});
      return webJson(res, 200, {
        ok: true,
        message: `✅ Hisob raqamga ${fmtSom(amount)} so'm o'tkazildi.`,
        profile: webAdminAccProfile(target),
      });
    }
    if (action === 'block') {
      const was = accountBlocked.has(target);
      if (was) accountBlocked.delete(target);
      else accountBlocked.add(target);
      saveData();
      bot
        .sendMessage(
          target,
          was
            ? "✅ Hisob raqamingiz blokdan chiqarildi. Endi pul tushirish va o'tkazmalar ishlaydi."
            : "🚫 Hisob raqamingiz vaqtincha bloklangan. Administrator bilan bog'laning.",
          mainKeyboardFor(target)
        )
        .catch(() => {});
      return webJson(res, 200, {
        ok: true,
        message: was ? '✅ Hisob raqami blokdan chiqarildi.' : '🚫 Hisob raqami vaqtincha bloklandi.',
        profile: webAdminAccProfile(target),
      });
    }
    if (action === 'withdraw') {
      if (accountBlocked.has(target)) return webJson(res, 400, { ok: false, error: 'blocked', message: 'Hisob raqami bloklangan. Avval blokdan chiqaring.' });
      const bal = accountBalance(target);
      if (bal <= 0) return webJson(res, 400, { ok: false, error: 'empty', message: "Hisob raqamida pul yo'q." });
      const items = [];
      for (const d of accountDeposits) {
        if (Number(d.uid) === target && d.status === 'approved' && !d.wd) {
          items.push({ t: Number(d.t) || 0, amount: Number(d.amount) || 0, rec: d });
        }
      }
      for (const tr of accountTransfers) {
        if (Number(tr.uid) === target && !tr.wd) {
          items.push({ t: Number(tr.t) || 0, amount: Number(tr.amount) || 0, rec: tr });
        }
      }
      items.sort((a, b) => b.t - a.t);
      if (!items.length) {
        return webJson(res, 400, { ok: false, error: 'empty', message: 'Yechib olish uchun tushirilgan pul topilmadi.' });
      }
      const last = items[0];
      const amount = Math.min(last.amount, bal);
      last.rec.wd = true;
      accountWithdrawals.push({ t: Date.now(), uid: target, amount, by: Number(uid), refT: last.t });
      if (accountWithdrawals.length > 5000) accountWithdrawals.splice(0, accountWithdrawals.length - 5000);
      saveData();
      bot
        .sendMessage(target, `ℹ️ Hisob raqamingizdan ${fmtSom(amount)} so'm yechib olindi.\n\n💵 Hisob raqamidagi pul: ${fmtSom(accountBalance(target))} so'm`, mainKeyboardFor(target))
        .catch(() => {});
      return webJson(res, 200, {
        ok: true,
        message: `✅ Hisob raqamdan ${fmtSom(amount)} so'm yechib olindi.`,
        profile: webAdminAccProfile(target),
      });
    }
    return webJson(res, 400, { ok: false, error: 'action', message: "Amal noto'g'ri." });
  }

  return webJson(res, 404, { ok: false, error: 'not_found', message: 'Admin bo\'limi topilmadi.' });
}

async function webHandleApi(req, res, url) {
  const p = url.pathname;
  if (p.startsWith('/api/app/file/') && req.method === 'GET') {
    return webServeFile(req, res, p.slice('/api/app/file/'.length));
  }
  const auth = await webAuth(req);
  if (!auth) {
    return webJson(res, 401, { ok: false, error: 'auth', message: "Ilovani Telegram orqali oching." });
  }
  const uid = auth.uid;
  if (isBlocked(uid)) {
    return webJson(res, 403, { ok: false, error: 'blocked', message: 'Siz botdan bloklangansiz.' });
  }

  try {
    // --- Admin panel (faqat ruxsatli adminlar uchun) ---
    if (p.startsWith('/api/app/admin/')) {
      return await webHandleAdminApi(req, res, url, uid);
    }

    // --- Profil va hisob ma'lumotlari ---
    if (p === '/api/app/me' && req.method === 'GET') {
      return webJson(res, 200, webAccountPayload(uid, auth.user));
    }

    // --- Umumiy ish holati (barcha xizmatlar uchun jarayon foizi) ---
    if (p.startsWith('/api/app/job/') && req.method === 'GET') {
      const job = webJobs.get(p.slice('/api/app/job/'.length));
      if (!job || job.uid !== uid) {
        return webJson(res, 404, { ok: false, error: 'job', message: 'Ish topilmadi. Qayta yuboring.' });
      }
      return webJson(res, 200, webJobPayload(job));
    }

    // --- Matndan ovozga (TTS) ---
    if (p === '/api/app/tts' && req.method === 'POST') {
      if (!(await webRequireSubscribed(res, uid))) return;
      const body = await webJsonBody(req, 100000);
      const text = String(body.text || '').trim();
      if (!text) return webJson(res, 400, { ok: false, error: 'empty', message: "Matn bo'sh. Matn yozing." });
      if (ttsCharCount(text) > 5000) {
        return webJson(res, 400, { ok: false, error: 'long', message: 'Matn juda uzun. 5 000 belgigacha yozing.' });
      }
      const len = ttsCharCount(text);
      const extra = ttsExtraChars.get(uid) || 0;
      if (len > TTS_FREE_CHARS + extra) {
        return webJson(res, 402, {
          ok: false,
          error: 'limit',
          message: `Matn ${len} belgi. Limit: ${ttsLimitFor(uid)} belgi. Paket sotib oling yoki matnni qisqartiring.`,
          len,
          free: TTS_FREE_CHARS,
          extra,
          limit: ttsLimitFor(uid),
        });
      }
      const voiceReq = String(body.voice || '');
      let voiceOverride = null;
      if (voiceReq.startsWith('builtin:')) {
        const g = GENDERS.find((x) => x.id === voiceReq.slice('builtin:'.length));
        if (!g) return webJson(res, 400, { ok: false, error: 'voice', message: 'Ovoz topilmadi.' });
        voiceOverride = g.voiceId;
      } else if (voiceReq) {
        const v = userVoices(uid).find((x) => x.id === voiceReq);
        if (!v) return webJson(res, 400, { ok: false, error: 'voice', message: 'Bu ovoz sizda topilmadi.' });
        voiceOverride = v.id;
      }
      const cur = getSettings(uid);
      const speed = SPEEDS.some((x) => x.id === body.speed) ? body.speed : cur.speed;
      const character = CHARACTERS.some((x) => x.id === body.character) ? body.character : cur.character;
      if (webTtsBusy.has(uid)) {
        return webJson(res, 409, { ok: false, error: 'busy', message: 'Oldingi ovoz tayyorlanmoqda. Biroz kuting.' });
      }
      webTtsBusy.add(uid);
      const job = webNewJob(uid, 'tts');
      const over = Math.max(0, len - TTS_FREE_CHARS);
      webRunTtsJob(job, uid, { text, len, over, voiceOverride, speed, character }).catch(() => {});
      return webJson(res, 200, { ok: true, jobId: job.id });
    }

    // --- TTS paketini hisob raqamidagi puldan sotib olish ---
    if (p === '/api/app/buy/tts' && req.method === 'POST') {
      const body = await webJsonBody(req);
      if (accountBlocked.has(uid)) {
        return webJson(res, 403, { ok: false, error: 'blocked_account', message: 'Hisob raqamingiz vaqtincha bloklangan.' });
      }
      const pack = ttsPackAt(body.idx);
      const acc = accountBalance(uid);
      if (acc < pack.price) {
        return webJson(res, 402, {
          ok: false,
          error: 'balance',
          message: `Hisobingizda yetarli pul yo'q. Hisob: ${fmtSom(acc)} so'm, paket narxi: ${fmtSom(pack.price)} so'm.`,
          balance: acc,
        });
      }
      const w = { t: Date.now(), uid, chars: pack.chars, price: pack.price, status: 'approved', method: 'account' };
      ttsPurchases.push(w);
      if (ttsPurchases.length > 5000) ttsPurchases.splice(0, ttsPurchases.length - 5000);
      ttsExtraChars.set(uid, (ttsExtraChars.get(uid) || 0) + pack.chars);
      scheduleSave();
      const balLeft = accountBalance(uid);
      const bu = users.get(uid);
      notifyPaymentAdmins(
        `💵 Hisobdan paket sotib olindi (Mini App)\n\n` +
          `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
          `🆔 ID: ${uid}\n` +
          `📦 Paket: ${pack.chars} belgi — ${fmtSom(pack.price)} so'm\n` +
          `💵 Hisobdan ayrildi: ${fmtSom(pack.price)} so'm\n` +
          `📊 Qolgan hisob: ${fmtSom(balLeft)} so'm\n` +
          `🕒 Vaqt: ${fmtUz(w.t)}`
      ).catch(() => {});
      return webJson(res, 200, {
        ok: true,
        message: `+${pack.chars} belgi qo'shildi.`,
        extraLeft: ttsExtraChars.get(uid) || 0,
        limit: ttsLimitFor(uid),
        balance: balLeft,
      });
    }

    // --- Ovoz almashtirishni hisobdan sotib olish ---
    if (p === '/api/app/buy/cover' && req.method === 'POST') {
      if (accountBlocked.has(uid)) {
        return webJson(res, 403, { ok: false, error: 'blocked_account', message: 'Hisob raqamingiz vaqtincha bloklangan.' });
      }
      const acc = accountBalance(uid);
      if (acc < coverPrice) {
        return webJson(res, 402, {
          ok: false,
          error: 'balance',
          message: `Hisobingizda yetarli pul yo'q. Hisob: ${fmtSom(acc)} so'm, narx: ${fmtSom(coverPrice)} so'm.`,
          balance: acc,
        });
      }
      const w = { t: Date.now(), uid, price: coverPrice, status: 'approved', method: 'account' };
      coverPurchases.push(w);
      if (coverPurchases.length > 5000) coverPurchases.splice(0, coverPurchases.length - 5000);
      coverCredits.set(uid, (coverCredits.get(uid) || 0) + 1);
      scheduleSave();
      const balLeft = accountBalance(uid);
      const bu = users.get(uid);
      notifyPaymentAdmins(
        `💵 Hisobdan ovoz almashtirish sotib olindi (Mini App)\n\n` +
          `👤 Kimdan: ${bu ? userLabel(bu) : 'Nomsiz'}\n` +
          `🆔 ID: ${uid}\n` +
          `🎵 Xizmat: Ovoz almashtirish — 1 qo'shiq\n` +
          `💵 Hisobdan ayrildi: ${fmtSom(w.price)} so'm\n` +
          `📊 Qolgan hisob: ${fmtSom(balLeft)} so'm\n` +
          `🕒 Vaqt: ${fmtUz(w.t)}`
      ).catch(() => {});
      return webJson(res, 200, {
        ok: true,
        message: '+1 ta ovoz almashtirish qo\'shildi. Botda «🎵 Ovoz almashtirish» bo\'limidan foydalaning.',
        credits: coverCredits.get(uid) || 0,
        balance: balLeft,
      });
    }

    // --- Hisobni to'ldirish: chekni Mini App ichida yuborish ---
    if (p === '/api/app/topup' && req.method === 'POST') {
      const boundary = webMultipartBoundary(req);
      if (!boundary) return webJson(res, 400, { ok: false, error: 'format', message: "So'rov formati noto'g'ri." });
      const raw = await webReadBody(req, WEB_TOPUP_MAX_BYTES);
      const { fields, files } = parseMultipart(raw, boundary);
      const amount = Math.floor(Number(String(fields.amount || '').replace(/\D/g, '')));
      if (!amount || amount < 1000 || amount > 50000000) {
        return webJson(res, 400, { ok: false, error: 'amount', message: "Summa noto'g'ri. Kamida 1 000 so'm kiriting." });
      }
      if (accountBlocked.has(uid)) {
        return webJson(res, 403, { ok: false, error: 'blocked_account', message: 'Hisob raqamingiz vaqtincha bloklangan.' });
      }
      if (!paymentCard) {
        return webJson(res, 400, { ok: false, error: 'card', message: "To'lov kartasi hali qo'shilmagan. Admin bilan bog'laning." });
      }
      const img = files.find((f) => f.field === 'receipt' || f.data.length > 0);
      if (!img || !img.data.length) {
        return webJson(res, 400, { ok: false, error: 'receipt', message: "To'lov chekini rasm qilib yuklang." });
      }
      const kind = webImageKind(img.data);
      if (!kind) {
        return webJson(res, 400, { ok: false, error: 'receipt', message: "Chek rasmi JPG yoki PNG bo'lsin." });
      }
      if (img.data.length > WEB_IMG_MAX_BYTES) {
        return webJson(res, 400, { ok: false, error: 'receipt', message: 'Chek rasmi juda katta (15 MB gacha).' });
      }
      const now = Date.now();
      const w = { t: now, uid, account: accountNoFor(uid), amount, status: 'pending', method: 'card' };
      mergeAccountDeposit(w);
      scheduleSave();
      const u = users.get(uid);
      const cap =
        `💳 To'lov cheki (Mini App)\n\n` +
        `👤 Kimdan: ${u ? userLabel(u) : 'Nomsiz'}\n` +
        `🆔 ID: ${uid}\n` +
        `💳 Hisob raqami: ${w.account}\n` +
        `💰 Nima uchun: Hisob raqamini to'ldirish\n` +
        `💵 Summa: ${fmtSom(w.amount)} so'm\n` +
        `🕒 Vaqt: ${fmtUz(w.t)}`;
      const markup = {
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Tasdiqlash', callback_data: `depok:${w.t}` },
            { text: '❌ Rad etish', callback_data: `deprej:${w.t}` },
          ]],
        },
      };
      const adminIds = new Set([SUPER_ADMIN, ...admins.keys()]);
      for (const aid of adminIds) {
        if (Number(aid) === uid) continue;
        try {
          await bot.sendPhoto(aid, img.data, { caption: cap, ...markup }, { filename: 'chek.' + kind.ext, contentType: kind.mime });
        } catch (e) {
          console.error('Mini App chek yuborish xato:', aid, e.message);
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      return webJson(res, 200, {
        ok: true,
        message: "Chek adminlarga yuborildi. Tasdiqlangach balansingiz to'ladi.",
        deposit: { t: w.t, amount: w.amount, account: w.account, status: 'pending' },
      });
    }

    // --- Qo'shiq ovozini almashtirish (Mini App) ---
    if (p === '/api/app/cover' && req.method === 'POST') {
      if (!(await webRequireSubscribed(res, uid))) return;
      const boundary = webMultipartBoundary(req);
      if (!boundary) return webJson(res, 400, { ok: false, error: 'format', message: "So'rov formati noto'g'ri." });
      let raw;
      try {
        raw = await webReadBody(req, COVER_MAX_MB * 1024 * 1024 + 1024 * 1024);
      } catch (e) {
        if (e.code === 'big') return webJson(res, 413, { ok: false, error: 'big', message: `Fayl juda katta. ${COVER_MAX_MB} MB dan kichik audio yuklang.` });
        throw e;
      }
      const { fields, files } = parseMultipart(raw, boundary);
      const audio = files.find((f) => f.field === 'audio') || files[0];
      if (!audio || !audio.data.length) {
        return webJson(res, 400, { ok: false, error: 'no_audio', message: 'Audio fayl yuklang.' });
      }
      if (audio.data.length > COVER_MAX_MB * 1024 * 1024) {
        return webJson(res, 413, { ok: false, error: 'big', message: `Fayl juda katta. ${COVER_MAX_MB} MB dan kichik audio yuklang.` });
      }
      const free = coverIsFree(uid);
      const cred = coverCredits.get(uid) || 0;
      const trialLeft = coverTrialLeft(uid);
      if (!free && cred <= 0 && trialLeft <= 0) {
        return webJson(res, 402, {
          ok: false,
          error: 'cover_pay',
          message: `Bepul sinovlaringiz tugadi (${COVER_FREE_TRIALS}/${COVER_FREE_TRIALS}). Narx: ${fmtSom(coverPrice)} so'm.`,
          price: coverPrice,
        });
      }
      if (webCoverBusy.has(uid)) {
        return webJson(res, 409, { ok: false, error: 'busy', message: "Oldingi qo'shiq hali ishlanmoqda. U tugagach, yana urinib ko'ring." });
      }
      const mode = ['voice', 'mix', 'both'].includes(fields.mode) ? fields.mode : 'both';
      const voice = webResolveCoverVoice(uid, fields.voice);
      let refund = null;
      if (!free) {
        if (cred > 0) {
          if (cred <= 1) coverCredits.delete(uid);
          else coverCredits.set(uid, cred - 1);
          refund = { type: 'credit' };
        } else {
          coverTrials.set(uid, (coverTrials.get(uid) || 0) + 1);
          refund = { type: 'trial' };
        }
        scheduleSave();
      }
      webCoverBusy.add(uid);
      const job = webNewJob(uid, 'cover');
      const payload = audio.data;
      const run = () => webRunCoverJob(job, uid, payload, voice, mode, refund);
      webCoverChain = webCoverChain.then(run, run).then(() => {}, () => {});
      return webJson(res, 200, { ok: true, jobId: job.id });
    }

    // --- Qo'shiqdan vokal va musiqani ajratish (Mini App) ---
    if (p === '/api/app/stems' && req.method === 'POST') {
      if (!(await webRequireSubscribed(res, uid))) return;
      const boundary = webMultipartBoundary(req);
      if (!boundary) return webJson(res, 400, { ok: false, error: 'format', message: "So'rov formati noto'g'ri." });
      let raw;
      try {
        raw = await webReadBody(req, WEB_AUDIO_MAX_BYTES + 1024 * 1024);
      } catch (e) {
        if (e.code === 'big') return webJson(res, 413, { ok: false, error: 'big', message: 'Fayl juda katta. 30 MB dan kichik audio yuklang.' });
        throw e;
      }
      const { fields, files } = parseMultipart(raw, boundary);
      const audio = files.find((f) => f.field === 'audio') || files[0];
      if (!audio || !audio.data.length) {
        return webJson(res, 400, { ok: false, error: 'no_audio', message: 'Audio fayl yuklang.' });
      }
      if (audio.data.length > WEB_AUDIO_MAX_BYTES) {
        return webJson(res, 413, { ok: false, error: 'big', message: 'Fayl juda katta. 30 MB dan kichik audio yuklang.' });
      }
      const job = webNewJob(uid, 'stems');
      const payload = audio.data;
      const fname = audio.filename;
      const opts = { start: fields.start, end: fields.end, mode: fields.mode };
      const run = () => webRunStemsJob(job, payload, fname, opts);
      webStemsChain = webStemsChain.then(run, run).then(() => {}, () => {});
      return webJson(res, 200, { ok: true, jobId: job.id });
    }

    if (p.startsWith('/api/app/stems/') && req.method === 'GET') {
      const id = p.slice('/api/app/stems/'.length);
      const job = webJobs.get(id);
      if (!job || job.uid !== uid) {
        return webJson(res, 404, { ok: false, error: 'job', message: 'Ish topilmadi. Qayta yuboring.' });
      }
      return webJson(res, 200, webJobPayload(job));
    }

    // --- Rasmlarni PDF ga aylantirish ---
    if (p === '/api/app/pdf/images' && req.method === 'POST') {
      if (!(await webRequireSubscribed(res, uid))) return;
      const boundary = webMultipartBoundary(req);
      if (!boundary) return webJson(res, 400, { ok: false, error: 'format', message: "So'rov formati noto'g'ri." });
      let raw;
      try {
        raw = await webReadBody(req, WEB_PDF_MAX_BYTES + 1024 * 1024);
      } catch (e) {
        if (e.code === 'big') return webJson(res, 413, { ok: false, error: 'big', message: 'Rasmlar juda katta. 30 MB gacha yuklang.' });
        throw e;
      }
      const { fields, files } = parseMultipart(raw, boundary);
      const imgs = files.filter((f) => f.field === 'images' || f.field === 'image' || f.field === 'files');
      if (!imgs.length) return webJson(res, 400, { ok: false, error: 'no_images', message: 'Kamida bitta rasm yuklang.' });
      if (imgs.length > PDF_MAX_PAGES) {
        return webJson(res, 400, { ok: false, error: 'many', message: `Bir PDF ga eng ko'pi ${PDF_MAX_PAGES} ta rasm yuklash mumkin.` });
      }
      const pages = [];
      for (const f of imgs) {
        const kind = webImageKind(f.data);
        if (!kind) return webJson(res, 400, { ok: false, error: 'image', message: 'Faqat JPG yoki PNG rasmlar qabul qilinadi.' });
        if (f.data.length > WEB_IMG_MAX_BYTES) {
          return webJson(res, 400, { ok: false, error: 'image', message: 'Bitta rasm 15 MB dan kichik bo\'lsin.' });
        }
        pages.push({ buf: f.data, mime: kind.mime });
      }
      const name = cleanPdfName(fields.title) || 'Hujjat';
      let pdf;
      try {
        pdf = await buildImagePdf(pages, name);
      } catch (e) {
        console.error('WebApp PDF xato:', e.message);
        return webJson(res, 500, { ok: false, error: 'pdf', message: "PDF tayyorlab bo'lmadi. Qayta urinib ko'ring." });
      }
      const fname = `${name}.pdf`;
      const token = webStoreFile(pdf, 'application/pdf', fname);
      addUsage(uid, 'pdf', `${fname} — ${pages.length} bet (Mini App)`);
      scheduleSave();
      return webJson(res, 200, {
        ok: true,
        url: '/api/app/file/' + token,
        filename: fname,
        pages: pages.length,
        size: pdf.length,
      });
    }

    // --- Matnni PDF ga aylantirish ---
    if (p === '/api/app/pdf/text' && req.method === 'POST') {
      if (!(await webRequireSubscribed(res, uid))) return;
      const body = await webJsonBody(req, 300000);
      const text = normalizeApostrophes(String(body.text || '')).replace(/\r\n?/g, '\n').trim();
      if (!text) return webJson(res, 400, { ok: false, error: 'empty', message: "Matn bo'sh. Matn yozing." });
      if (text.length > 30000) {
        return webJson(res, 400, { ok: false, error: 'long', message: 'Matn juda uzun. 30 000 belgigacha yozing.' });
      }
      const name = cleanPdfName(body.title) || 'Matn';
      let pdf;
      try {
        pdf = await buildPdf([text], name);
      } catch (e) {
        console.error('WebApp matn PDF xato:', e.message);
        return webJson(res, 500, { ok: false, error: 'pdf', message: "PDF tayyorlab bo'lmadi. Qayta urinib ko'ring." });
      }
      const pageCount = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length || 1;
      const fname = `${name}.pdf`;
      const token = webStoreFile(pdf, 'application/pdf', fname);
      addUsage(uid, 'pdf', `${fname} — ${pageCount} bet (Mini App, matn)`);
      scheduleSave();
      return webJson(res, 200, { ok: true, url: '/api/app/file/' + token, filename: fname, pages: pageCount, size: pdf.length });
    }

    return webJson(res, 404, { ok: false, error: 'not_found', message: 'Topilmadi.' });
  } catch (e) {
    console.error('WebApp API xato:', e.message);
    if (e && e.code === 'big') {
      return webJson(res, 413, { ok: false, error: 'big', message: 'Fayl juda katta.' });
    }
    if (!res.headersSent) {
      return webJson(res, 500, { ok: false, error: 'server', message: "Server xatosi. Qayta urinib ko'ring." });
    }
  }
}

const WEB_STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app': ['index.html', 'text/html; charset=utf-8'],
  '/app/': ['index.html', 'text/html; charset=utf-8'],
  '/app/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

async function webHandleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch (e) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('bad');
    return;
  }
  const p = url.pathname;
  try {
    if (p.startsWith('/seedvc/job/')) {
      await seedvcGhHandleHttp(req, res, p);
      return;
    }
    if (p.startsWith('/uztts/pool/')) {
      await uzTtsPoolHandleHttp(req, res, p);
      return;
    }
    if (p.startsWith('/api/app/')) {
      await webHandleApi(req, res, url);
      return;
    }
    const st = WEB_STATIC[p];
    if (st && (req.method === 'GET' || req.method === 'HEAD')) {
      await webServeStatic(res, st[0], st[1]);
      return;
    }
    // Boshqa yo'llar (healthz va h.k.) — avvalgidek "ok" javobi
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  } catch (e) {
    console.error('HTTP xato:', e.message);
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('error');
    }
  }
}

// Render kabi bepul hostinglar uchun kichik HTTP server: xizmat uxlab qolmasligi uchun
const PORT = Number(process.env.PORT) || 0;
if (PORT) {
  http
    .createServer((req, res) => {
      webHandleRequest(req, res);
    })
    .listen(PORT, '0.0.0.0', () => console.log('HTTP server port:', PORT));
  const selfUrl = process.env.RENDER_EXTERNAL_URL;
  if (selfUrl) {
    setInterval(() => {
      fetch(selfUrl + '/healthz', { signal: AbortSignal.timeout(20000) })
        .then((r) => console.log('Keepalive:', r.status))
        .catch(() => {});
    }, 5 * 60 * 1000);
  }
}

await initCloud();
console.log('Bot ishga tushdi');
console.log('YouTube cookies:', hasYtCookies() ? 'bor' : 'yo\'q');

// Ishga tushganda YouTube qidiruv va yuklash qaysi usulda ishlayotganini logga yozamiz
async function ytStartupProbe() {
  try {
    const t0 = Date.now();
    const s = await searchYouTubeFast('Doxxim Nafs').catch((e) => {
      console.error('Probe qidiruv xato:', e.message);
      return [];
    });
    console.log('YouTube probe qidiruv:', s.length ? `OK ${s.length} ta, ${Date.now() - t0}ms` : `ishlamadi, ${Date.now() - t0}ms`);
    const tApi = Date.now();
    const apiTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-api-'));
    try {
      const f = await downloadYouTubeDirect('hDOkcKL53bo', apiTmp, 9000);
      console.log('YouTube probe API:', f ? `OK ${Date.now() - tApi}ms` : 'xato');
    } catch (e) {
      console.log('YouTube probe API: xato', Date.now() - tApi + 'ms', e.message);
    } finally {
            fs.rmSync(apiTmp, { recursive: true, force: true });
    }
    if (hasYtCookies()) {
      const aytTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-ayt-'));
      const tAyt = Date.now();
      try {
        const f = await downloadYouTubeAuthYtdlp('hDOkcKL53bo', aytTmp, 150000);
        console.log('YouTube probe auth yt-dlp:', f ? `OK ${Date.now() - tAyt}ms` : 'xato');
      } catch (e) {
        console.log('YouTube probe auth yt-dlp: xato', Date.now() - tAyt + 'ms', e.message);
      } finally {
        fs.rmSync(aytTmp, { recursive: true, force: true });
      }
    }
  } catch (e) {
    console.error('Probe xato:', e.message);
  }
}
setTimeout(() => { ytStartupProbe().catch(() => {}); }, 6000);

pollLoop();
// Proxy'larni fonda doim yangilab turamiz
loadProxyCache();
proxyKeeperLoop().catch((e) => console.error('Proxy keeper xato:', e.message));
