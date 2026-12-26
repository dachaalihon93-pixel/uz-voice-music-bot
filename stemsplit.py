#!/usr/bin/env python3
# Qo'shiqdan asl vokal va musiqani ajratadi (ElevenLabs kreditisiz).
# Usul: stereo markaz (center channel) ajratish — STFT fazasida chap/o'ng kanallar
# o'rtasidagi o'xshashlikka qarab "markazdagi" (odatda vokal) qismni ajratamiz.
# Ishlatilishi: python3 stemsplit.py orig.wav vocals.wav music.wav
# orig.wav — 16-bit PCM stereo wav (44.1 kHz). vocals.wav — mono, music.wav — stereo.
#
# Xotira tejash uchun audio 20 soniyalik bo'laklarga bo'lib olinadi (chetlarida zaxira bilan).
import sys
import wave

import numpy as np

N = 2048          # FFT oynasi
H = 1024          # qadam (50% qoplanish)
BS = 128          # bir urinishda ishlanadigan freymlar soni (xotira tejamkor)
SEG = 20          # bir bo'lak uzunligi (soniya)
MARGIN = 16384    # chetki zaxira (sample)
C0 = 0.45         # markaz ishonchi past chegarasi
C1 = 0.90         # to'liq markaz ishonchi


def read_slice(w, s, e):
    """[s, e) oralig'ini o'qiydi (sample)."""
    ch = w.getnchannels()
    w.setpos(max(0, s))
    n = max(0, e - max(0, s))
    raw = w.readframes(n)
    return np.frombuffer(raw, dtype='<i2').reshape(-1, ch).astype(np.float32) / 32768.0


def process(o):
    """o — orig (n, 2) stereo. Qaytaradi: (vokal (n,), musiqa (n, 2))."""
    n = len(o)
    if n < N:
        return np.zeros(n, np.float32), o.copy()

    win = (0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(N) / N)).astype(np.float32)
    pad = N - H
    total = n + pad + N
    nf = 1 + (total - N) // H
    out_v = np.zeros(total, np.float32)
    out_l = np.zeros(total, np.float32)
    out_r = np.zeros(total, np.float32)
    wsum = np.zeros(total, np.float32)
    freqs = np.arange(N)
    w2 = win * win

    left = o[:, 0]
    right = o[:, 1]

    for b0 in range(0, nf, BS):
        cnt = min(BS, nf - b0)
        starts = (np.arange(b0, b0 + cnt) * H - pad)[:, None]
        idx = starts + freqs[None, :]
        valid = (idx >= 0) & (idx < n)
        idxc = np.clip(idx, 0, n - 1)

        fl_t = left[idxc] * win
        fr_t = right[idxc] * win
        fl_t[~valid] = 0.0
        fr_t[~valid] = 0.0

        FL = np.fft.rfft(fl_t, axis=1)
        FR = np.fft.rfft(fr_t, axis=1)
        magL = np.abs(FL)
        magR = np.abs(FR)
        eL = magL * magL
        eR = magR * magR
        eps = 1e-8
        # Ikki kanal orasidagi kogerentlik (faza + balans)
        cross = (FL.real * FR.real + FL.imag * FR.imag)
        coh = (2.0 * cross) / (eL + eR + eps)
        bal = (2.0 * magL * magR) / (eL + eR + eps)
        mask = np.clip((coh - C0) / (C1 - C0), 0.0, 1.0) * np.clip(bal, 0.0, 1.0)
        # Vaqt bo'yicha yumshatish
        pm = np.pad(mask, ((2, 2), (0, 0)), mode='edge')
        mask = (pm[0:-4] + pm[1:-3] + pm[2:-2] + pm[3:-1] + pm[4:]) / 5.0
        # Chastota bo'yicha yumshatish
        pm = np.pad(mask, ((0, 0), (1, 1)), mode='edge')
        mask = (pm[:, 0:-2] + pm[:, 1:-1] + pm[:, 2:]) / 3.0
        mask = np.clip(mask, 0.0, 1.0).astype(np.float32)

        mid = (FL + FR) * 0.5
        VS = mid * mask
        # Vokal: markazdagi qism (mono)
        v_t = (np.fft.irfft(VS, n=N, axis=1) * win).astype(np.float32)
        # Musiqa: asl kanallardan markazdagi vokalni ayiramiz (stereo saqlanadi)
        ml_t = (np.fft.irfft(FL - VS, n=N, axis=1) * win).astype(np.float32)
        mr_t = (np.fft.irfft(FR - VS, n=N, axis=1) * win).astype(np.float32)

        for i in range(cnt):
            p = (b0 + i) * H
            wsum[p:p + N] += w2

        for i in range(cnt):
            p = (b0 + i) * H
            out_v[p:p + N] += v_t[i]
            out_l[p:p + N] += ml_t[i]
            out_r[p:p + N] += mr_t[i]

    ws = np.maximum(wsum[pad:pad + n], 1e-6)
    voc = out_v[pad:pad + n] / ws
    mus = np.stack([out_l[pad:pad + n] / ws, out_r[pad:pad + n] / ws], axis=1)
    return voc, mus


def to_i16(x):
    return (np.clip(x, -1.0, 1.0) * 32767.0).astype('<i2')


def main():
    if len(sys.argv) < 4:
        raise SystemExit('usage: stemsplit.py orig.wav vocals.wav music.wav')
    wo = wave.open(sys.argv[1], 'rb')
    if wo.getsampwidth() != 2:
        raise ValueError('16-bit PCM wav kerak')
    if wo.getnchannels() < 2:
        raise ValueError('stereo wav kerak')
    sr = wo.getframerate()
    n = wo.getnframes()
    seg = SEG * sr
    with wave.open(sys.argv[2], 'wb') as wv, wave.open(sys.argv[3], 'wb') as wm:
        wv.setnchannels(1)
        wv.setsampwidth(2)
        wv.setframerate(sr)
        wm.setnchannels(2)
        wm.setsampwidth(2)
        wm.setframerate(sr)
        for a in range(0, n, seg):
            b = min(n, a + seg)
            try:
                print('PROGRESS %d' % int(100 * b / max(1, n)), flush=True)
            except Exception:
                pass
            rs = max(0, a - MARGIN)
            re = min(n, b + MARGIN)
            o = read_slice(wo, rs, re)
            voc, mus = process(o)
            sl = slice(a - rs, a - rs + (b - a))
            wv.writeframes(to_i16(voc[sl]).tobytes())
            wm.writeframes(to_i16(mus[sl]).tobytes())
    wo.close()


if __name__ == '__main__':
    main()
