#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""O'zbekcha TTS dvigateli: Chatterbox TTS (tabiiy o'zbekcha nutq, bitta ovoz + klonlash).

Model: Abduqayum/uzbek-tts-natural-speech-chatterbox (MIT, ~30 soat o'zbekcha audiokitob)
Asos:  ResembleAI/chatterbox (MIT)
Ovoz klonlash: har qanday o'zbekcha namuna (wav) asosida zero-shot klonlash.

Bu fayl ham servis (uztts_pool.py), ham selftest rejimida ishlatiladi.
"""
import os
import sys
import time
import json
import hashlib
import urllib.request

CACHE = os.environ.get('UZTTS_CACHE') or os.path.join(os.path.expanduser('~'), '.cache', 'uztts')
TOOLKIT_DIR = os.path.join(CACHE, 'toolkit')
BASE_DIR = os.path.join(CACHE, 'pretrained_models')
UZ_DIR = os.path.join(CACHE, 'uzbek')

TOOLKIT_REPO = 'https://github.com/gokhaneraslan/chatterbox-finetuning.git'
UZ_REPO = 'https://huggingface.co/Abduqayum/uzbek-tts-natural-speech-chatterbox/resolve/main/'
CB_REPO = 'https://huggingface.co/ResembleAI/chatterbox/resolve/main/'

FILES = {
    os.path.join(BASE_DIR, 've.safetensors'): CB_REPO + 've.safetensors',
    os.path.join(BASE_DIR, 's3gen.safetensors'): CB_REPO + 's3gen.safetensors',
    os.path.join(BASE_DIR, 'conds.pt'): CB_REPO + 'conds.pt',
    os.path.join(BASE_DIR, 'tokenizer.json'): UZ_REPO + 'tokenizer.json',
    os.path.join(UZ_DIR, 't3_finetuned_merged.safetensors'): UZ_REPO + 't3_finetuned_merged.safetensors',
    os.path.join(UZ_DIR, 'reference_voice.wav'): UZ_REPO + 'reference_voice.wav',
}
NEW_VOCAB_SIZE = 2454


def log(*a):
    print(f'[{time.strftime("%H:%M:%S")}]', *a, flush=True)


def _download(url, dest):
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + '.part'
    if os.path.exists(dest) and os.path.getsize(dest) > 1024:
        return
    log('Yuklanmoqda:', os.path.basename(dest))
    t0 = time.time()
    req = urllib.request.Request(url, headers={'User-Agent': 'uztts/1.0'})
    with urllib.request.urlopen(req, timeout=120) as r, open(tmp, 'wb') as f:
        total = int(r.headers.get('Content-Length') or 0)
        done = 0
        last = 0
        while True:
            chunk = r.read(1024 * 1024)
            if not chunk:
                break
            f.write(chunk)
            done += len(chunk)
            if done - last > 100 * 1024 * 1024:
                last = done
                log(f'  {os.path.basename(dest)}: {done // (1024 * 1024)} MB / {total // (1024 * 1024)} MB')
    os.replace(tmp, dest)
    log(f'  tayyor: {os.path.basename(dest)} ({os.path.getsize(dest) // (1024 * 1024)} MB, {time.time() - t0:.0f}s)')


def ensure_models():
    os.makedirs(CACHE, exist_ok=True)
    if not os.path.isdir(os.path.join(TOOLKIT_DIR, 'src')):
        import subprocess
        log('chatterbox-finetuning klonlanmoqda...')
        subprocess.run(['git', 'clone', '--depth', '1', TOOLKIT_REPO, TOOLKIT_DIR], check=True)
    for dest, url in FILES.items():
        _download(url, dest)
    return TOOLKIT_DIR


_engine = None
_cond_cache = {}


def get_engine():
    global _engine
    if _engine is not None:
        return _engine
    ensure_models()
    if TOOLKIT_DIR not in sys.path:
        sys.path.insert(0, TOOLKIT_DIR)
    import torch
    from safetensors.torch import load_file
    from src.chatterbox_.tts import ChatterboxTTS, Conditionals
    from src.chatterbox_.models.t3.t3 import T3
    from src.chatterbox_.models.t3.modules.t3_config import T3Config
    from src.chatterbox_.models.s3gen import S3Gen
    from src.chatterbox_.models.voice_encoder import VoiceEncoder
    from src.chatterbox_.models.tokenizers import EnTokenizer

    torch.set_num_threads(int(os.environ.get('UZTTS_THREADS') or max(1, (os.cpu_count() or 2))))
    try:
        torch.set_num_interop_threads(1)
    except Exception:
        pass
    t0 = time.time()
    log('Model yuklanmoqda...')
    ve = VoiceEncoder()
    ve.load_state_dict(load_file(os.path.join(BASE_DIR, 've.safetensors')))
    ve.eval()

    s3gen = S3Gen()
    s3gen.load_state_dict(load_file(os.path.join(BASE_DIR, 's3gen.safetensors')), strict=False)
    s3gen.eval()

    # Birlashtirilgan (LoRA qo'shilgan) T3 og'irliklari: PEFT kerak emas
    t3 = T3(hp=T3Config.multilingual())
    state = load_file(os.path.join(UZ_DIR, 't3_finetuned_merged.safetensors'))
    missing, _ = t3.load_state_dict(state, strict=False)
    del state
    if missing:
        raise RuntimeError(f'TTS og\'irliklari to\'liq yuklanmadi: {missing[:5]}')
    t3.eval()

    tokenizer = EnTokenizer(os.path.join(BASE_DIR, 'tokenizer.json'))
    conds_path = os.path.join(BASE_DIR, 'conds.pt')
    conds = Conditionals.load(conds_path, map_location='cpu') if os.path.exists(conds_path) else None
    _engine = ChatterboxTTS(t3, s3gen, ve, tokenizer, 'cpu', conds=conds)
    log(f'Model tayyor ({time.time() - t0:.1f}s, {os.cpu_count()} CPU)')
    return _engine


def normalize_text(text):
    """O'zbek matnini TTS uchun tayyorlaydi: apostroflar, sonlar, ortiqcha belgilar."""
    import uz_normalize
    s = str(text or '')
    s = s.replace('\u02bb', "'").replace('\u02bc', "'").replace('\u2018', "'").replace('\u2019', "'")
    s = s.replace('`', "'").replace('\u00b4', "'")
    # TTS teglari ([laughs], [whisper], ...) va bot kalitlari (/kulgu) — olib tashlanadi
    import re
    s = re.sub(r'\[[^\]]{1,40}\]', ' ', s)
    try:
        s = uz_normalize.normalize_uz(s)
    except Exception as e:
        log('normalize xato:', e)
    s = re.sub(r'[ \t]+', ' ', s).strip()
    return s


def split_sentences(text, max_chars=140):
    import re

    def pack(parts, sep=' '):
        chunks, cur = [], ''
        for p in parts:
            p = p.strip()
            if not p:
                continue
            cand = (cur + sep + p).strip() if cur else p
            if len(cand) <= max_chars:
                cur = cand
            else:
                if cur:
                    chunks.append(cur)
                cur = p
        if cur:
            chunks.append(cur)
        return chunks

    text = text.strip()
    if not text:
        return []
    chunks = []
    for sent in re.split(r'(?<=[.!?…])\s+', text):
        sent = sent.strip()
        if not sent:
            continue
        if len(sent) <= max_chars:
            chunks.append(sent)
            continue
        for part in pack(re.split(r'(?<=[,;:])\s+', sent)):
            if len(part) <= max_chars:
                chunks.append(part)
            else:
                chunks.extend(pack(part.split()))
    return chunks or [text]


def _set_seed(seed):
    import random
    import numpy as np
    import torch
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)


def prepare_ref_wav(ref_wav, target_rms=0.1, max_sec=10.0):
    """Namuna ovozni tayyorlaydi: bosh/oxiridagi sukunat olib tashlanadi, balandlik -20 dBFS ga keltiriladi."""
    import numpy as np
    import soundfile as sf
    x, sr = sf.read(ref_wav, dtype='float32', always_2d=True)
    x = x.mean(axis=1)
    if sr != 24000:
        import librosa
        x = librosa.resample(x, orig_sr=sr, target_sr=24000).astype(np.float32)
        sr = 24000
    x = x[: int(max_sec * sr)]
    win = int(0.02 * sr)
    n = len(x) // win
    if n > 2:
        e = np.sqrt((x[: n * win].reshape(n, win) ** 2).mean(axis=1))
        thr = max(0.004, float(e.max()) * 0.04)
        idx = np.where(e > thr)[0]
        if len(idx):
            a = max(0, int(idx[0]) - 2) * win
            b = min(len(x), (int(idx[-1]) + 3) * win)
            x = x[a:b]
    x = x - x.mean()
    rms = float(np.sqrt((x ** 2).mean())) if x.size else 0.0
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    if rms > 1e-5:
        gain = min(target_rms / rms, 0.89 / peak if peak > 0 else 1e9)
        x = x * gain
    out_dir = os.path.join(CACHE, 'refnorm')
    os.makedirs(out_dir, exist_ok=True)
    h = hashlib.sha1((os.path.abspath(ref_wav) + f'|{os.path.getmtime(ref_wav)}').encode()).hexdigest()[:20]
    out = os.path.join(out_dir, h + '.wav')
    if not os.path.exists(out):
        sf.write(out, x.astype(np.float32), sr)
    return out


def synthesize(text, ref_wav, exaggeration=0.5, cfg_weight=0.5, repetition_penalty=2.0,
               temperature=0.8, seed=42, progress=None):
    """Matnni ref_wav ovozida o'giradi. Qaytadi: (float32 numpy array, sample_rate)."""
    import numpy as np
    import torch
    engine = get_engine()
    norm = normalize_text(text)
    if not norm:
        raise ValueError('empty_text')
    chunks = split_sentences(norm)
    ref_prep = prepare_ref_wav(ref_wav)
    ref_key = hashlib.sha1((ref_prep + f'|{os.path.getmtime(ref_prep)}|{exaggeration}').encode()).hexdigest()
    if ref_key not in _cond_cache:
        if len(_cond_cache) >= 8:
            _cond_cache.clear()
        engine.prepare_conditionals(ref_prep, exaggeration=exaggeration)
        _cond_cache[ref_key] = True
    sr = engine.sr
    gap = np.zeros(int(0.15 * sr), dtype=np.float32)
    pieces = []
    for i, chunk in enumerate(chunks):
        _set_seed(seed + i)
        with torch.inference_mode():
            wav = engine.generate(
                text=chunk,
                exaggeration=exaggeration,
                cfg_weight=cfg_weight,
                repetition_penalty=repetition_penalty,
                temperature=temperature,
            )
        if isinstance(wav, tuple):
            wav = wav[0]
        wav_np = wav.squeeze().cpu().numpy().astype(np.float32)
        pieces.append(wav_np)
        pieces.append(gap)
        if progress:
            try:
                progress((i + 1) / len(chunks))
            except Exception:
                pass
    audio = np.concatenate(pieces[:-1]) if pieces else np.zeros(1, dtype=np.float32)
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak > 0.98:
        audio = audio * (0.98 / peak)
    return audio, sr


def write_wav(path, audio, sr):
    import soundfile as sf
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    sf.write(path, audio, sr)


TEST_TEXTS = [
    "Assalomu alaykum! Bugun havo juda chiroyli.",
    "O'zbekiston Respublikasi — Sharqning durdonasi. G'ayrat va shijoat bilan o'qing, do'stlar!",
    "Kitob o'qish insonning dunyoqarashini kengaytiradi. Choy ichamizmi, do'stim?",
    "1991-yil 31-avgustda soat 9 da mustaqillik e'lon qilindi.",
    "To'g'ri va chiroyli o'qish uchun tinish belgilariga e'tibor bering: vergul, nuqta va savol belgisi.",
]


def selftest(outdir):
    import numpy as np
    ensure_models()
    t0 = time.time()
    get_engine()
    log(f'load: {time.time() - t0:.1f}s')
    results = []
    ref_train = os.path.join(UZ_DIR, 'reference_voice.wav')
    ref_clone = os.environ.get('UZTTS_CLONE_REF') or ''
    if not os.path.exists(ref_train):
        ref_train = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'assets', 'uztts', 'male_ref.wav')
    cases = [(f'fixed_{i + 1}', ref_train, t) for i, t in enumerate(TEST_TEXTS[:3])]
    cases.append(('fixed_numbers', ref_train, TEST_TEXTS[3]))
    cases.append(('fixed_punct', ref_train, TEST_TEXTS[4]))
    if ref_clone and os.path.exists(ref_clone):
        cases.append(('clone_1', ref_clone, "Salom, do'stim! Bu mening ovozim bilan aytilgan sinov gap."))
        cases.append(('clone_2', ref_clone, "O'zbek tili bizning g'ururimiz, uni asrab-avaylaylik."))
    for name, ref, text in cases:
        t1 = time.time()
        audio, sr = synthesize(text, ref)
        write_wav(os.path.join(outdir, name + '.wav'), audio, sr)
        dur = len(audio) / sr
        el = time.time() - t1
        log(f'{name}: {dur:.2f}s audio, {el:.1f}s ishlash, RTF={el / max(dur, 0.01):.1f}')
        results.append({'name': name, 'text': text, 'audio_sec': round(dur, 2), 'elapsed_sec': round(el, 1)})
    try:
        import uztts_gap
        for g in ('female', 'male'):
            t1 = time.time()
            audio, sr = uztts_gap.synthesize(TEST_TEXTS[1], g)
            write_wav(os.path.join(outdir, f'gap_{g}.wav'), audio, sr)
            log(f'gap_{g}: {len(audio) / sr:.2f}s audio, {time.time() - t1:.1f}s ishlash')
    except Exception as e:
        log('gap selftest xato:', repr(e))
    with open(os.path.join(outdir, 'results.json'), 'w') as f:
        json.dump(results, f, ensure_ascii=False, indent=1)


if __name__ == '__main__':
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument('--selftest', action='store_true')
    ap.add_argument('--outdir', default='uztts-out')
    args = ap.parse_args()
    if args.selftest:
        selftest(args.outdir)
    else:
        print('Foydalanish: --selftest --outdir DIR')
