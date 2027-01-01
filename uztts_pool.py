#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""O'zbekcha TTS (Chatterbox) uchun GitHub Actions ishchisi (pool).

Model bir marta yuklanadi va botdan kelgan TTS ishlarini navbat bilan bajaradi:
  poll -> matn va ovoz namunasini oladi -> sintez -> natija WAV (base64) qaytaradi.
Ishlamaguncha kutadi; uzoq vaqt ish bo'lmasa yoki vaqt tugasa chiqadi.
"""
import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

BASE = os.environ.get('BASE_URL', 'https://uz-voice-music-bot.onrender.com').rstrip('/')
KEY = os.environ.get('POOL_KEY', '')
IDLE_EXIT_SEC = int(os.environ.get('UZTTS_IDLE_EXIT_SEC') or 15 * 60)
MAX_RUN_SEC = int(os.environ.get('UZTTS_MAX_RUN_SEC') or (5 * 3600 + 20 * 60))
POLL_INTERVAL = 0.4


def log(*a):
    print(f'[{time.strftime("%H:%M:%S")}]', *a, flush=True)


def call(path, obj, timeout=120):
    data = json.dumps(obj).encode()
    req = urllib.request.Request(BASE + path, data=data, method='POST', headers={
        'Content-Type': 'application/json',
        'X-Uztts-Key': KEY,
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read().decode()
    return json.loads(body) if body else {}


def to_ref_wav(src_path, dst_path):
    subprocess.run([
        'ffmpeg', '-y', '-hide_banner', '-loglevel', 'error', '-i', src_path,
        '-t', '10', '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', dst_path,
    ], check=True, timeout=120)


def encode_audio(wav_path, out_path, fmt, speed=1.0):
    """WAV -> OGG/Opus (Telegram) yoki MP3 (Mini App), balandlik -16 LUFS ga keltiriladi."""
    filters = []
    if abs(speed - 1.0) > 0.01:
        filters.append(f'atempo={speed:.2f}')
    filters += ['highpass=f=70', 'loudnorm=I=-16:TP=-1.5:LRA=11']
    if fmt == 'mp3':
        codec = ['-vn', '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k']
    else:
        codec = ['-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '64k', '-vbr', 'on', '-application', 'voip']
    subprocess.run([
        'ffmpeg', '-y', '-hide_banner', '-loglevel', 'error', '-i', wav_path,
        '-af', ','.join(filters), *codec, out_path,
    ], check=True, timeout=180)


def main():
    if not KEY:
        log('POOL_KEY yo\'q')
        return 1
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import uztts_engine

    import uztts_gap

    t0 = time.time()
    try:
        uztts_gap.get_gap()
    except Exception as e:
        log('Gapiring yuklanmadi:', repr(e))
        try:
            call('/uztts/pool/bye', {'error': str(e)[:200]}, 30)
        except Exception:
            pass
        return 1
    cb_state = {'ready': False, 'loading': False, 'failAt': 0}

    def _load_cb():
        try:
            uztts_engine.ensure_models()
            uztts_engine.get_engine()
            cb_state['ready'] = True
            log('Chatterbox tayyor (klon uchun)')
        except Exception as e:
            cb_state['failAt'] = time.time()
            log('Chatterbox yuklanmadi:', repr(e)[:300])
        finally:
            cb_state['loading'] = False

    log(f'Gapiring tayyor ({time.time() - t0:.0f}s), navbat kutilmoqda...')

    last_work = time.time()
    while True:
        if time.time() - t0 > MAX_RUN_SEC:
            log('Maksimal ish vaqti tugadi, chiqamiz')
            break
        if time.time() - last_work > IDLE_EXIT_SEC:
            log('Ish yo\'q, chiqamiz')
            break
        try:
            res = call('/uztts/pool/poll', {'ready': True}, 30)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404):
                log(f'Bot kalitni qabul qilmadi ({e.code}), chiqamiz')
                break
            log('poll xato:', repr(e)[:120])
            time.sleep(3)
            continue
        except Exception as e:
            log('poll xato:', repr(e)[:120])
            time.sleep(3)
            continue
        job = res.get('job') if isinstance(res, dict) else None
        if not job:
            # Bo'sh vaqtda klonlash modelini oldindan yuklab qo'yamiz (birinchi klon tez bo'lsin)
            if (not cb_state['ready'] and not cb_state['loading'] and time.time() - last_work > 30
                    and time.time() - cb_state['failAt'] > 120):
                cb_state['loading'] = True
                log('Chatterbox oldindan yuklanmoqda...')
                threading.Thread(target=_load_cb, daemon=True).start()
            time.sleep(POLL_INTERVAL)
            continue
        last_work = time.time()
        jid = job.get('id')
        work = tempfile.mkdtemp(prefix='uztts-')
        try:
            builtin = job.get('builtin')
            log(f'Job {jid}: {len(job.get("text") or "")} belgi, ' + (f'tayyor ovoz={builtin}' if builtin else f'klon={job.get("refName")}'))
            text = job.get('text') or ''
            t1 = time.time()
            last_prog = [0]

            def progress(frac):
                pct = int(frac * 100)
                if pct - last_prog[0] >= 10 or pct >= 100:
                    last_prog[0] = pct
                    try:
                        call('/uztts/pool/progress', {'id': jid, 'pct': pct}, 15)
                    except Exception:
                        pass

            if builtin:
                manner = job.get('manner') or None
                audio, sr = uztts_gap.synthesize(text, builtin, manner=manner, progress=progress)
            else:
                if not cb_state['ready']:
                    if cb_state['loading']:
                        log('Chatterbox yuklanishi kutilmoqda...')
                        while cb_state['loading']:
                            time.sleep(0.5)
                    if not cb_state['ready']:
                        log('Chatterbox yuklanmoqda (klon uchun)...')
                        uztts_engine.ensure_models()
                        uztts_engine.get_engine()
                        cb_state['ready'] = True
                ref_raw = os.path.join(work, 'ref_src')
                with open(ref_raw, 'wb') as f:
                    f.write(base64.b64decode(job.get('ref') or ''))
                ref_wav = os.path.join(work, 'ref.wav')
                to_ref_wav(ref_raw, ref_wav)
                exaggeration = float(job.get('exaggeration') or 0.5)
                audio, sr = uztts_engine.synthesize(text, ref_wav, exaggeration=exaggeration, progress=progress)
            out_wav = os.path.join(work, 'out.wav')
            uztts_engine.write_wav(out_wav, audio, sr)
            fmt = 'mp3' if job.get('format') == 'mp3' else 'ogg'
            speed = float(job.get('speed') or 1.0)
            out_file = os.path.join(work, 'out.mp3' if fmt == 'mp3' else 'out.ogg')
            encode_audio(out_wav, out_file, fmt, speed)
            with open(out_file, 'rb') as f:
                b64 = base64.b64encode(f.read()).decode()
            log(f'Job {jid} tayyor: {len(audio) / sr:.1f}s audio, {time.time() - t1:.1f}s, {fmt}')
            call('/uztts/pool/result', {'id': jid, 'ok': True, fmt: b64}, 120)
        except Exception as e:
            log(f'Job {jid} xato:', repr(e)[:300])
            try:
                call('/uztts/pool/result', {'id': jid, 'ok': False, 'error': str(e)[:300]}, 30)
            except Exception as e2:
                log('xatoni yuborishmadi:', repr(e2)[:120])
        finally:
            import shutil
            shutil.rmtree(work, ignore_errors=True)
    try:
        call('/uztts/pool/bye', {}, 15)
    except Exception:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
