#!/usr/bin/env python3
# Asl qo'shiqdan vokalni spektral niqoblash orqali olib tashlaydi (instrumental yasaydi).
# Ishlatilishi: python3 vocalcut.py orig.wav iso.wav out.wav
# orig.wav — asl qo'shiq (16-bit PCM), iso.wav — ElevenLabs ajratgan vokal (16-bit PCM),
# out.wav — musiqa (vokalsiz) natija.
#
# Xotira tejash uchun audio bo'laklarga (20 soniya) bo'lib olinadi; har bir bo'lak
# chetlarida qo'shimcha zaxira (M) bilan o'qiladi, natijadan faqat o'rtasi yoziladi.
# Shu sababli 10 daqiqalik qo'shiqda ham xotira ozgina bo'ladi.
import sys
import wave

import numpy as np

N = 2048          # FFT oynasi (42.7 ms @ 32 kHz)
H = 1024          # qadam (50% qoplanish)
BS = 128          # bir urinishda ishlanadigan freymlar soni (xotira tejamkor)
BETA = 1.0        # vokalni bosish kuchi
GMIN = 0.05       # minimal saqlanadigan qism
SEG = 20          # bir bo'lak uzunligi (soniya)
MARGIN = 16384    # chetki zaxira (sample) — to'liq hisobdagi natija bilan bir xil bo'ladi


def read_wav(path):
    with wave.open(path, 'rb') as w:
        ch = w.getnchannels()
        if w.getsampwidth() != 2:
            raise ValueError('16-bit PCM wav kerak')
        sr = w.getframerate()
        raw = w.readframes(w.getnframes())
    a = np.frombuffer(raw, dtype='<i2').reshape(-1, ch).astype(np.float32) / 32768.0
    return a, sr


def read_slice(w, s, e):
    """[s, e) oralig'ini o'qiydi (sample)."""
    ch = w.getnchannels()
    w.setpos(max(0, s))
    n = max(0, e - max(0, s))
    raw = w.readframes(n)
    return np.frombuffer(raw, dtype='<i2').reshape(-1, ch).astype(np.float32) / 32768.0


def process(o, v):
    """o — orig (n, och), v — vokal (n, vch). Vokalsiz orig (n, och) qaytaradi."""
    n = min(len(o), len(v))
    o = o[:n]
    v = v[:n]
    och = o.shape[1]
    vch = v.shape[1]
    if och == 0 or n < N:
        return o.copy()

    win = (0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(N) / N)).astype(np.float32)
    pad = N - H
    total = n + pad + N
    nf = 1 + (total - N) // H
    out = np.zeros((total, och), np.float32)
    wsum = np.zeros(total, np.float32)
    freqs = np.arange(N)
    w2 = win * win

    for b0 in range(0, nf, BS):
        cnt = min(BS, nf - b0)
        starts = (np.arange(b0, b0 + cnt) * H - pad)[:, None]
        idx = starts + freqs[None, :]
        valid = (idx >= 0) & (idx < n)
        idxc = np.clip(idx, 0, n - 1)

        fo = np.zeros((cnt, N), np.float32)
        for c in range(och):
            fo += o[idxc, c]
        fo *= win / och
        fo[~valid] = 0.0

        fv = np.zeros((cnt, N), np.float32)
        for c in range(vch):
            fv += v[idxc, c]
        fv *= win / vch
        fv[~valid] = 0.0

        mo = np.abs(np.fft.rfft(fo, axis=1))
        mv = np.abs(np.fft.rfft(fv, axis=1))

        # Vaqt bo'yicha yumshoq qilish (musiqa artifactlarini kamaytiradi)
        po = np.pad(mo, ((2, 2), (0, 0)), mode='edge')
        pv = np.pad(mv, ((2, 2), (0, 0)), mode='edge')
        mo = (po[0:-4] + po[1:-3] + po[2:-2] + po[3:-1] + po[4:]) / 5.0
        mv = (pv[0:-4] + pv[1:-3] + pv[2:-2] + pv[3:-1] + pv[4:]) / 5.0

        g = 1.0 - BETA * mv / (mo + 1e-4)
        np.clip(g, GMIN, 1.0, out=g)
        # Chastota bo'yicha ham biroz yumshatish
        pg = np.pad(g, ((0, 0), (1, 1)), mode='edge')
        g = (pg[:, 0:-2] + pg[:, 1:-1] + pg[:, 2:]) / 3.0

        for i in range(cnt):
            p = (b0 + i) * H
            wsum[p:p + N] += w2

        for c in range(och):
            fc = o[idxc, c] * win
            fc[~valid] = 0.0
            sp = np.fft.rfft(fc, axis=1) * g
            fr = (np.fft.irfft(sp, n=N, axis=1) * win).astype(np.float32)
            for i in range(cnt):
                p = (b0 + i) * H
                out[p:p + N, c] += fr[i]

    seg = out[pad:pad + n]
    ws = np.maximum(wsum[pad:pad + n], 1e-6)[:, None]
    return seg / ws


def main():
    if len(sys.argv) < 4:
        raise SystemExit('usage: vocalcut.py orig.wav iso.wav out.wav')
    wo = wave.open(sys.argv[1], 'rb')
    wv = wave.open(sys.argv[2], 'rb')
    if wo.getsampwidth() != 2 or wv.getsampwidth() != 2:
        raise ValueError('16-bit PCM wav kerak')
    sr = wo.getframerate()
    och = wo.getnchannels()
    n = min(wo.getnframes(), wv.getnframes())

    seg = SEG * sr
    with wave.open(sys.argv[3], 'wb') as outw:
        outw.setnchannels(och)
        outw.setsampwidth(2)
        outw.setframerate(sr)
        for a in range(0, n, seg):
            b = min(n, a + seg)
            rs = max(0, a - MARGIN)
            re = min(n, b + MARGIN)
            o = read_slice(wo, rs, re)
            v = read_slice(wv, rs, re)
            res = process(o, v)
            part = res[a - rs:a - rs + (b - a)]
            x = np.clip(part, -1.0, 1.0)
            x = (x * 32767.0).astype('<i2')
            outw.writeframes(x.tobytes())
    wo.close()
    wv.close()


if __name__ == '__main__':
    main()
