#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Gapiring v2 (Edge) — tayyor o'zbekcha erkak/ayol ovozi.

Model: islomov/gapi-uz-gapiring-v2 (CC BY 4.0, Kyutai Pocket TTS asosida; runtime MIT).
ONNX int8 (117 MB), CPU'da yaxshi ishlaydi, nutqi aniq va baland.
O'z ovozini klonlash uchun emas: bu faqat tayyor ikki ovoz (f1 — ayol, m1 — erkak).
"""
import os
import re
import sys
import time
import urllib.request

CACHE = os.environ.get('UZTTS_CACHE') or os.path.join(os.path.expanduser('~'), '.cache', 'uztts')
GAP_DIR = os.path.join(CACHE, 'gapiring')
GAP_REPO = 'https://huggingface.co/islomov/gapi-uz-gapiring-v2/resolve/main/edge/'
FILES = [
    'bundle.json',
    'tokenizer.json',
    'text_conditioner_int8.onnx',
    'flow_lm_main_int8.onnx',
    'flow_lm_flow_int8.onnx',
    'mimi_decoder_int8.onnx',
    'voices/f1.npy',
    'voices/m1.npy',
]
# Qisqa gaplar suhbatdosh ovozda (tabiiy), uzun matnlar hikoyachi ovozida o'qiladi
_LONG_TEXT_CHARS = 600
_DEFAULT_MANNER = {'narrator': 'book', 'assistant': 'warm'}
_ROLE_MANNERS = {
    'operator': ('neutral', 'warm', 'cheerful', 'empathetic', 'calm', 'dictation', 'persuasive', 'brisk', 'serious'),
    'assistant': ('neutral', 'warm', 'cheerful', 'empathetic', 'calm', 'dictation', 'soothing', 'serious'),
    'assistant_formal': ('neutral', 'warm', 'cheerful', 'empathetic', 'calm', 'dictation', 'soothing', 'serious'),
    'narrator': ('book', 'article', 'news', 'tale'),
    'emotional': ('angry', 'upset', 'irritated', 'worried', 'tired', 'sceptical', 'confused', 'hurried', 'joking', 'grateful', 'curious', 'friendly', 'calm', 'elderly'),
}


def log(*a):
    print(f'[{time.strftime("%H:%M:%S")}]', *a, flush=True)


def _download(url, dest):
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if os.path.exists(dest) and os.path.getsize(dest) > 1024:
        return
    tmp = dest + '.part'
    log('Yuklanmoqda:', os.path.basename(dest))
    req = urllib.request.Request(url, headers={'User-Agent': 'uztts/1.0'})
    with urllib.request.urlopen(req, timeout=180) as r, open(tmp, 'wb') as f:
        while True:
            chunk = r.read(1024 * 1024)
            if not chunk:
                break
            f.write(chunk)
    os.replace(tmp, dest)


def ensure_models():
    os.makedirs(GAP_DIR, exist_ok=True)
    for name in FILES:
        _download(GAP_REPO + name, os.path.join(GAP_DIR, name))
    return GAP_DIR


_gap = None


def get_gap(threads=None):
    global _gap
    if _gap is not None:
        return _gap
    ensure_models()
    runtime = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'gapiring', 'runtime')
    if runtime not in sys.path:
        sys.path.insert(0, runtime)
    from pocket_onnx import PocketONNX
    n = threads or int(os.environ.get('UZTTS_GAP_THREADS') or max(1, os.cpu_count() or 2))
    t0 = time.time()
    _gap = PocketONNX(GAP_DIR, threads=n, suffix='_int8', normalize='literary')
    log(f'Gapiring tayyor ({time.time() - t0:.1f}s, {n} thread)')
    return _gap


_TAG_MAP = {
    '[laughs]': '[laugh]',
    '[laughs loudly]': '[laugh]',
    '[chuckles]': '[laugh]',
    '[sighs]': '[sigh]',
}
_KEEP_TAGS = ('[laugh]', '[sigh]', '[pause]', '[breath]')


def sanitize_text(text):
    s = str(text or '')
    for a, b in (('\u02bb', "'"), ('\u02bc', "'"), ('\u2018', "'"), ('\u2019', "'"), ('`', "'"), ('\u00b4', "'")):
        s = s.replace(a, b)
    for a, b in _TAG_MAP.items():
        s = re.sub(re.escape(a), b, s, flags=re.I)
    s = re.sub(r'\[[^\]]{1,40}\]', lambda m: m.group(0).lower() if m.group(0).lower() in _KEEP_TAGS else ' ', s)
    s = re.sub(r'[ \t]+', ' ', s).strip()
    return s


def synthesize(text, gender='male', role=None, manner=None, seed=42, progress=None):
    """Matnni tayyor ovozda o'qiydi. Qaytadi: (float32 numpy array, 24000)."""
    import numpy as np
    clean = sanitize_text(text)
    if not clean:
        raise ValueError('empty_text')
    voice = 'f1' if str(gender).lower().startswith('f') else 'm1'
    if not role:
        role = 'narrator' if len(clean) > _LONG_TEXT_CHARS else 'assistant'
    gap = get_gap()
    if manner and manner not in _ROLE_MANNERS.get(role, ()):
        manner = None
    manner = manner or _DEFAULT_MANNER.get(role, 'neutral')
    gap.voice_state(voice)
    if progress:
        try:
            progress(0.1)
        except Exception:
            pass
    chunks = list(gap.speak(clean, voice=voice, role=role, manner=manner, seed=seed))
    audio = np.concatenate(chunks).astype(np.float32) if chunks else np.zeros(1, dtype=np.float32)
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak > 0.98:
        audio = audio * (0.98 / peak)
    if progress:
        try:
            progress(1.0)
        except Exception:
            pass
    return audio, 24000


if __name__ == '__main__':
    import argparse
    import soundfile as sf
    ap = argparse.ArgumentParser()
    ap.add_argument('--text', required=True)
    ap.add_argument('--gender', default='female')
    ap.add_argument('--out', default='gap.wav')
    args = ap.parse_args()
    audio, sr = synthesize(args.text, args.gender)
    sf.write(args.out, audio, sr)
    print('ok', round(len(audio) / sr, 2), 's ->', args.out)
