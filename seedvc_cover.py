#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Qo'shiq ovozini almashtirish — Seed-VC Singing Voice Conversion (bepul, lokal model).
ElevenLabs API ishlatilmaydi va kredit ketmaydi.

Ishlash tartibi:
  1. FFmpeg — qo'shiqni 44.1 kHz stereo WAV ga aylantiradi.
  2. Demucs (htdemucs) — vokalni instrumental musiqadan ajratadi.
  3. Seed-VC (DiT seed-uvit-whisper-base-f0-44k, rasmiy repo 51383efd) — vokalni
     foydalanuvchining saqlangan ovoz namunasiga (target) almashtiradi.
  4. FFmpeg — yangi vokalni instrumental bilan birlashtiradi va MP3 qiladi.

Model bir marta yuklanadi va jarayon ishlaguncha xotirada turadi (har so'rovda
qayta yuklanmaydi). GPU bo'lsa CUDA ishlatiladi, bo'lmasa CPU.

Rejimlar:
  --worker            stdin/stdout orqali JSON-lines xizmat (Node botdan chaqiriladi)
  --input ... --target ... --output ... [--mix] [--vocal-only]  bir martalik CLI
  --stage STAGE WORK  bosqichma-bosqich rejim (kam xotirali CPU uchun, ichki)

Muhit o'zgaruvchilari:
  SEEDVC_HOME     modellar papkasi (default: ./seedvc-models yoki /tmp/seedvc-models)
  SEEDVC_STEPS    diffusion qadamlari (default 16; kam = tez)
  SEEDVC_LOWMEM   1 = har bir bosqich alohida jarayonda (xotira kam, sekinroq)
  SEEDVC_MAX_SEQ  transformer ketma-ketlik chegarasi (default 3072)
  SEEDVC_THREADS  CPU oqimlari soni
"""
import os
import sys
import json
import time
import gc
import shutil
import tempfile
import subprocess
import argparse
import warnings

warnings.simplefilter('ignore')

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SEEDVC_DIR = os.path.join(BASE_DIR, 'seedvc')
if SEEDVC_DIR not in sys.path:
    sys.path.insert(0, SEEDVC_DIR)


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def _mem_mb():
    try:
        with open('/proc/self/statm') as f:
            return int(f.read().split()[1]) * 4096 // 1048576
    except Exception:
        return 0


def _norm_wave(x, target_rms=0.1):
    """Ovoz balandligini bir xil darajaga keltiradi (cho'kib ketmasin, qirqilmasin)."""
    import numpy as np
    x = np.asarray(x, dtype=np.float32)
    rms = float(np.sqrt((x ** 2).mean())) if x.size else 0.0
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    if rms > 1e-5:
        gain = min(target_rms / rms, (0.95 / peak) if peak > 0 else 1e9)
        x = x * gain
    return x


def _trim_silence(x, sr):
    """Bosh va oxirdagi sukunatni olib tashlaydi."""
    import numpy as np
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
    return x


def _trim():
    """Bo'shagan xotirani operatsion tizimga qaytarish (glibc)."""
    gc.collect()
    try:
        import ctypes
        ctypes.CDLL('libc.so.6').malloc_trim(0)
    except Exception:
        pass


def find_models_dir():
    cands = [
        os.environ.get('SEEDVC_HOME'),
        os.path.join(BASE_DIR, 'seedvc-models'),
        '/tmp/seedvc-models',
    ]
    for c in cands:
        if c and os.path.isdir(c):
            return c
    d = os.environ.get('SEEDVC_HOME') or os.path.join(BASE_DIR, 'seedvc-models')
    os.makedirs(d, exist_ok=True)
    return d


MODELS_DIR = find_models_dir()
CFG_NAME = 'config_dit_mel_seed_uvit_whisper_base_f0_44k.yml'
DIT_NAME = 'DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth'
RMVPE_NAME = 'rmvpe.pt'
CAMPP_NAME = 'campplus_cn_common.bin'

DIT_PATH = os.path.join(MODELS_DIR, DIT_NAME)
CFG_PATH = os.path.join(MODELS_DIR, CFG_NAME)
RMVPE_PATH = os.path.join(MODELS_DIR, RMVPE_NAME)
CAMPP_PATH = os.path.join(MODELS_DIR, CAMPP_NAME)
HF_CACHE = os.path.join(MODELS_DIR, 'hf')
DIT_FP16_PATH = os.path.join(MODELS_DIR, 'DiT_seed_v2_uvit_whisper_base_f0_44k.fp16.pt')
VOC_FP16_PATH = os.path.join(MODELS_DIR, 'bigvgan_v2_44khz_128band_512x.fp16.pt')

HF_FILES = [
    ('Plachta/Seed-VC', DIT_NAME, DIT_PATH),
    ('Plachta/Seed-VC', CFG_NAME, CFG_PATH),
    ('lj1995/VoiceConversionWebUI', RMVPE_NAME, RMVPE_PATH),
    ('funasr/campplus', CAMPP_NAME, CAMPP_PATH),
]
HF_SNAPSHOTS = [
    'openai/whisper-small',
    'nvidia/bigvgan_v2_44khz_128band_512x',
]


def ensure_models():
    """Modellarni (yo'q bo'lsa) yuklab oladi. Birinchi ishga tushirishda internet kerak."""
    os.makedirs(MODELS_DIR, exist_ok=True)
    os.makedirs(HF_CACHE, exist_ok=True)
    os.environ['HF_HOME'] = HF_CACHE
    missing = [f for f in HF_FILES if not (os.path.isfile(f[2]) and os.path.getsize(f[2]) > 1000)]
    snaps = [s for s in HF_SNAPSHOTS if not os.path.isdir(os.path.join(HF_CACHE, 'models--' + s.replace('/', '--')))]
    if not missing and not snaps:
        return
    offline = os.environ.get('HF_HUB_OFFLINE')
    os.environ['HF_HUB_OFFLINE'] = '0'
    try:
        from huggingface_hub import hf_hub_download, snapshot_download
        for repo, name, dest in missing:
            log('Model yuklanmoqda:', repo, name)
            hf_hub_download(repo_id=repo, filename=name, local_dir=MODELS_DIR)
            if not os.path.isfile(dest):
                cached = os.path.join(MODELS_DIR, name)
                if os.path.isfile(cached):
                    os.replace(cached, dest)
        for s in snaps:
            log('Model yuklanmoqda:', s)
            if s == 'openai/whisper-small':
                for fn in ['config.json', 'preprocessor_config.json', 'model.safetensors', 'tokenizer.json']:
                    hf_hub_download(repo_id=s, filename=fn, cache_dir=HF_CACHE)
            else:
                for fn in ['config.json', 'bigvgan_generator.pt']:
                    hf_hub_download(repo_id=s, filename=fn, cache_dir=HF_CACHE)
    finally:
        if offline is not None:
            os.environ['HF_HUB_OFFLINE'] = offline


def ffmpeg(args, timeout=900):
    p = subprocess.run(['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error'] + args,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if p.returncode != 0:
        raise RuntimeError('ffmpeg xato: ' + p.stderr.decode('utf-8', 'ignore')[-300:])


def probe_duration(path):
    p = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
                        '-of', 'csv=p=0', path], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        return float(p.stdout.decode().strip())
    except Exception:
        return 0.0


# ---------------------------------------------------------------------------
# Demucs: vokalni instrumental musiqadan ajratish (alohida jarayonda ishlaydi)
# ---------------------------------------------------------------------------
def _stub_dora():
    """Demucs faqat dora.log (chiqish uchun) ga tayanadi. dora bo'lmasa kichik
    o'rinbosar qo'yamiz — qo'shimcha paket kerak bo'lmaydi."""
    try:
        import dora.log  # noqa: F401
        return
    except Exception:
        pass
    import types
    dora = types.ModuleType('dora')
    dora.__path__ = []
    log_mod = types.ModuleType('dora.log')
    log_mod.fatal = lambda msg: (_ for _ in ()).throw(RuntimeError(str(msg)))
    log_mod.bold = lambda msg: str(msg)

    class LogProgress:
        def __init__(self, iterable=None, *a, **k):
            self.iterable = iterable

        def __iter__(self):
            return iter(self.iterable or [])

        def update(self, *a, **k):
            pass

        def close(self):
            pass

    log_mod.LogProgress = LogProgress
    dist_mod = types.ModuleType('dora.distrib')
    dist_mod.rank = lambda: 0
    dist_mod.world_size = lambda: 1
    dist_mod.init = lambda *a, **k: None
    utils_mod = types.ModuleType('dora.utils')
    utils_mod.write_and_rename = lambda *a, **k: None
    dora.log = log_mod
    dora.distrib = dist_mod
    dora.utils = utils_mod
    dora.get_xp = lambda *a, **k: None
    sys.modules['dora'] = dora
    sys.modules['dora.log'] = log_mod
    sys.modules['dora.distrib'] = dist_mod
    sys.modules['dora.utils'] = utils_mod


def separate_vocals_cli(track, out_dir):
    _stub_dora()
    import torch
    from demucs.pretrained import get_model
    from demucs.apply import apply_model
    from demucs.audio import AudioFile, save_audio

    model = get_model('htdemucs')
    model.eval()
    wav = AudioFile(track).read(streams=0, samplerate=model.samplerate, channels=model.audio_channels)
    ref = wav.mean(0)
    wav = (wav - ref.mean()) / (ref.std() + 1e-8)
    with torch.no_grad():
        sources = apply_model(model, wav[None], device='cpu', shifts=0, split=True, overlap=0.1, progress=False)[0]
    sources = sources * ref.std() + ref.mean()
    out = {}
    vi = model.sources.index('vocals')
    vpath = os.path.join(out_dir, 'vocals.wav')
    save_audio(sources[vi].cpu(), vpath, model.samplerate)
    out['vocals'] = vpath
    # Instrumental = qolgan barcha stemlar yig'indisi (drums + bass + other)
    inst = sum(sources[i] for i in range(len(model.sources)) if i != vi)
    ipath = os.path.join(out_dir, 'no_vocals.wav')
    save_audio(inst.cpu(), ipath, model.samplerate)
    out['no_vocals'] = ipath
    return out


def separate_vocals(track, out_dir):
    """Demucs ni alohida Python jarayonida ishga tushiradi (xotira bo'shaydi)."""
    p = subprocess.run([sys.executable, os.path.abspath(__file__), '--separate-vocals', track, out_dir],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3600)
    if p.returncode != 0:
        raise RuntimeError('Demucs xato: ' + p.stderr.decode('utf-8', 'ignore')[-400:])
    return {'vocals': os.path.join(out_dir, 'vocals.wav'),
            'no_vocals': os.path.join(out_dir, 'no_vocals.wav')}


# ---------------------------------------------------------------------------
# fp16 nusxalar (xotira va tezlik uchun)
# ---------------------------------------------------------------------------
def _to_fp16_copy(src, dst, state_key=None):
    if os.path.isfile(dst) and os.path.getsize(dst) > 1000:
        return dst
    import torch
    log('fp16 nusxa tayyorlanmoqda:', os.path.basename(dst))
    sd = torch.load(src, map_location='cpu', mmap=True, weights_only=True)
    state = sd[state_key] if state_key else sd
    out = {}
    for k, v in state.items():
        if isinstance(v, dict):
            out[k] = {k2: (v2.half().clone() if hasattr(v2, 'is_floating_point') and v2.is_floating_point() else v2)
                      for k2, v2 in v.items()}
        elif hasattr(v, 'is_floating_point') and v.is_floating_point():
            out[k] = v.half().clone()
        else:
            out[k] = v.clone() if hasattr(v, 'clone') else v
    del sd, state
    tmp = dst + '.part'
    torch.save(out, tmp)
    os.replace(tmp, dst)
    del out
    _trim()
    return dst


def _load_bigvgan(name, half=False):
    """BigVGAN vokoderini yuklaydi: GPU da fp16, CPU da fp32 (tezroq)."""
    import json
    import torch
    from huggingface_hub import hf_hub_download
    from modules.bigvgan import bigvgan
    cfg_file = hf_hub_download(repo_id=name, filename='config.json', cache_dir=HF_CACHE, local_files_only=True)
    ckpt = hf_hub_download(repo_id=name, filename='bigvgan_generator.pt', cache_dir=HF_CACHE, local_files_only=True)
    if half:
        ckpt = _to_fp16_copy(ckpt, VOC_FP16_PATH, 'generator')
    h = bigvgan.AttrDict(json.load(open(cfg_file, 'r')))
    prev = torch.get_default_dtype()
    torch.set_default_dtype(torch.float16 if half else torch.float32)
    try:
        model = bigvgan.BigVGAN(h, use_cuda_kernel=False)
    finally:
        torch.set_default_dtype(prev)
    _trim()
    sd = torch.load(ckpt, map_location='cpu', mmap=True, weights_only=True)
    state = sd['generator'] if 'generator' in sd else sd
    model.load_state_dict(state, strict=True)
    del sd, state
    _trim()
    model.remove_weight_norm()
    _trim()
    return model


def _load_whisper_encoder(name, dtype=None):
    """Whisper kichik enkoderini faqat kerakli qismini yuklaydi (CPU da float32, GPU da float16)."""
    import torch
    if dtype is None:
        dtype = torch.float16 if torch.cuda.is_available() else torch.float32
    from safetensors import safe_open
    from huggingface_hub import hf_hub_download
    from transformers.models.whisper.configuration_whisper import WhisperConfig
    from transformers.models.whisper.modeling_whisper import WhisperEncoder
    from transformers.models.whisper.feature_extraction_whisper import WhisperFeatureExtractor
    wconf = WhisperConfig.from_pretrained(name, cache_dir=HF_CACHE, local_files_only=True)
    wfile = hf_hub_download(repo_id=name, filename='model.safetensors', cache_dir=HF_CACHE, local_files_only=True)
    prev = torch.get_default_dtype()
    torch.set_default_dtype(dtype)
    try:
        enc = WhisperEncoder(wconf)
    finally:
        torch.set_default_dtype(prev)
    state = {}
    with safe_open(wfile, framework='pt', device='cpu') as f:
        for k in f.keys():
            if k.startswith('model.encoder.'):
                state[k[len('model.encoder.'):]] = f.get_tensor(k).to(dtype)
            elif k.startswith('encoder.'):
                state[k[len('encoder.'):]] = f.get_tensor(k).to(dtype)
    missing, unexpected = enc.load_state_dict(state, strict=False)
    del state
    if missing:
        log('Whisper enkoder yetishmayotgan kalitlar:', len(missing), missing[:3])
    enc = enc.eval()
    fe = WhisperFeatureExtractor.from_pretrained(name, cache_dir=HF_CACHE, local_files_only=True)
    _trim()
    return enc, fe


# ---------------------------------------------------------------------------
# Seed-VC modeli
# ---------------------------------------------------------------------------
class SeedVC:
    def __init__(self):
        self.loaded = False
        self.device = None
        self.sr = 44100
        self.hop = 512
        self.f0_condition = True
        self.model = None
        self.to_mel = None
        self.vocoder = None
        self.semantic_fn = None
        self.f0_fn = None
        self.campplus = None
        self.parts = set()

    def _base(self):
        import torch
        os.environ['HF_HOME'] = HF_CACHE
        os.environ['HF_HUB_OFFLINE'] = '1'
        ensure_models()
        threads = int(os.environ.get('SEEDVC_THREADS') or max(1, os.cpu_count() or 4))
        torch.set_num_threads(threads)
        try:
            torch.set_num_interop_threads(1)
        except Exception:
            pass
        self.device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
        if not self.parts:
            import yaml
            self.config = yaml.safe_load(open(CFG_PATH, 'r'))
            self.sr = self.config['preprocess_params']['sr']
            self.hop = self.config['preprocess_params']['spect_params']['hop_length']
            self.f0_condition = bool(self.config['model_params']['length_regulator'].get('f0_condition', True))
            from modules.audio import mel_spectrogram
            sp = self.config['preprocess_params']['spect_params']
            mel_args = {
                'n_fft': sp['n_fft'], 'win_size': sp['win_length'], 'hop_size': sp['hop_length'],
                'num_mels': sp['n_mels'], 'sampling_rate': self.sr,
                'fmin': sp.get('fmin', 0),
                'fmax': None if sp.get('fmax', 'None') == 'None' else 8000,
                'center': False,
            }
            self.mel_args = mel_args
            self.to_mel = lambda x: mel_spectrogram(x, **mel_args)
        return torch

    def load_dit(self):
        if 'dit' in self.parts:
            return
        torch = self._base()
        import yaml
        from munch import Munch
        from modules.commons import build_model

        def rmunch(d):
            if isinstance(d, dict):
                return Munch((k, rmunch(v)) for k, v in d.items())
            if isinstance(d, list):
                return [rmunch(v) for v in d]
            return d

        mp = rmunch(self.config['model_params'])
        mp.dit_type = 'DiT'
        t0 = time.time()
        half = self.device.type == 'cuda'
        ckpt_path = _to_fp16_copy(DIT_PATH, DIT_FP16_PATH, 'net') if half else DIT_PATH
        prev = torch.get_default_dtype()
        torch.set_default_dtype(torch.float16 if half else torch.float32)
        try:
            model = build_model(mp, stage='DiT')
        finally:
            torch.set_default_dtype(prev)
        for key in model:
            model[key].eval().to(self.device)
        _trim()
        sd = torch.load(ckpt_path, map_location='cpu', mmap=True, weights_only=True)
        for key in list(model.keys()):
            if key not in sd:
                continue
            src = sd[key]
            dst = model[key].state_dict()
            filtered = {}
            for k, v in src.items():
                k2 = k[len('module.'):] if k.startswith('module.') else k
                if k2 in dst and v.shape == dst[k2].shape:
                    filtered[k2] = v
            model[key].load_state_dict(filtered, strict=False)
            del filtered, dst
            sd[key] = None
        del sd
        _trim()
        max_seq = int(os.environ.get('SEEDVC_MAX_SEQ') or 3072)
        model.cfm.estimator.setup_caches(max_batch_size=1, max_seq_length=max_seq)
        self.model = model
        self.parts.add('dit')
        log(f'Seed-VC DiT yuklandi ({time.time() - t0:.1f}s, {_mem_mb()} MB)')

    def load_campplus(self):
        if 'campplus' in self.parts:
            return
        torch = self._base()
        from modules.campplus.DTDNN import CAMPPlus
        campplus = CAMPPlus(feat_dim=80, embedding_size=192)
        campplus.load_state_dict(torch.load(CAMPP_PATH, map_location='cpu', weights_only=True))
        campplus.eval().to(self.device)
        self.campplus = campplus
        self.parts.add('campplus')
        _trim()

    def load_vocoder(self):
        if 'vocoder' in self.parts:
            return
        torch = self._base()
        half = self.device.type == 'cuda'
        vocoder = _load_bigvgan(self.config['model_params']['vocoder']['name'], half=half)
        self.vocoder = vocoder.eval().to(self.device)
        self.parts.add('vocoder')
        _trim()
        log(f'Seed-VC vokoder yuklandi ({_mem_mb()} MB)')

    def load_semantic(self):
        if 'semantic' in self.parts:
            return
        torch = self._base()
        wname = self.config['model_params']['speech_tokenizer']['name']
        enc, fe = _load_whisper_encoder(wname, torch.float16 if self.device.type == 'cuda' else torch.float32)
        enc = enc.to(self.device)

        def semantic_fn(waves_16k):
            inputs = fe([waves_16k.squeeze(0).cpu().numpy()], return_tensors='pt',
                        return_attention_mask=True, sampling_rate=16000)
            feats = inputs.input_features.to(device=enc.device, dtype=enc.dtype)
            with torch.no_grad():
                out = enc(feats, head_mask=None, output_attentions=False,
                          output_hidden_states=False, return_dict=True)
            S = out.last_hidden_state.to(torch.float32)
            return S[:, :waves_16k.size(-1) // 320 + 1]

        self.semantic_fn = semantic_fn
        self.parts.add('semantic')
        log(f'Seed-VC Whisper yuklandi ({_mem_mb()} MB)')

    def load_f0(self):
        if 'f0' in self.parts:
            return
        torch = self._base()
        from modules.rmvpe import RMVPE
        f0_model = RMVPE(RMVPE_PATH, is_half=False, device=self.device)
        self.f0_fn = f0_model.infer_from_audio
        self.parts.add('f0')
        log(f'Seed-VC RMVPE yuklandi ({_mem_mb()} MB)')

    def load(self):
        if self.loaded:
            return
        self.load_semantic()
        self.load_f0()
        self.load_campplus()
        self.load_vocoder()
        self.load_dit()
        self.loaded = True
        _trim()
        log(f'Seed-VC tayyor ({_mem_mb()} MB)')

    # ---- 1-bosqich: semantik tokenlar, f0, mel, uslub ----
    def features(self, vocal_path, target_path, work, steps=25):
        torch = self._base()
        import numpy as np
        import torchaudio
        import librosa
        self.load_semantic()
        self.load_f0()
        self.load_campplus()
        sr, hop = self.sr, self.hop
        # Target ovoz namunasi har qanday formatda (ogg/opus/mp3/wav) bo'lishi mumkin
        if not target_path.lower().endswith('.wav'):
            tw = os.path.join(work, 'target.wav')
            ffmpeg(['-i', target_path, '-vn', '-ar', str(sr), '-ac', '1', '-c:a', 'pcm_s16le', tw])
            target_path = tw
        with torch.no_grad():
            src = librosa.load(vocal_path, sr=sr, mono=True)[0]
            ref = librosa.load(target_path, sr=sr, mono=True)[0]
            src = _norm_wave(src)
            ref = _norm_wave(_trim_silence(ref, sr))
            src_t = torch.tensor(src).unsqueeze(0).float().to(self.device)
            ref_t = torch.tensor(ref[:sr * 25]).unsqueeze(0).float().to(self.device)
            conv16 = torchaudio.functional.resample(src_t, sr, 16000)
            if conv16.size(-1) <= 16000 * 30:
                S_alt = self.semantic_fn(conv16)
            else:
                ov = 5
                S_list = []
                buffer = None
                traversed = 0
                while traversed < conv16.size(-1):
                    if buffer is None:
                        chunk = conv16[:, traversed:traversed + 16000 * 30]
                    else:
                        chunk = torch.cat([buffer, conv16[:, traversed:traversed + 16000 * (30 - ov)]], dim=-1)
                    S = self.semantic_fn(chunk)
                    S_list.append(S if traversed == 0 else S[:, 50 * ov:])
                    buffer = chunk[:, -16000 * ov:]
                    traversed += 30 * 16000 if traversed == 0 else chunk.size(-1) - 16000 * ov
                S_alt = torch.cat(S_list, dim=1)
            ori16 = torchaudio.functional.resample(ref_t, sr, 16000)
            S_ori = self.semantic_fn(ori16)
            mel = self.to_mel(src_t.float()).cpu()
            mel2 = self.to_mel(ref_t.float()).cpu()
            feat2 = torchaudio.compliance.kaldi.fbank(ori16, num_mel_bins=80, dither=0, sample_frequency=16000)
            feat2 = feat2 - feat2.mean(dim=0, keepdim=True)
            style2 = self.campplus(feat2.unsqueeze(0)).cpu()
            F0_alt = F0_ori = None
            if self.f0_condition:
                F0_alt = torch.from_numpy(np.asarray(self.f0_fn(conv16[0], thred=0.03))).unsqueeze(0)
                F0_ori = torch.from_numpy(np.asarray(self.f0_fn(ori16[0], thred=0.03))).unsqueeze(0)
        meta = {
            'S_alt': S_alt.cpu(), 'S_ori': S_ori.cpu(), 'style2': style2,
            'mel': mel, 'mel2': mel2, 'F0_alt': F0_alt, 'F0_ori': F0_ori,
            'sr': sr, 'hop': hop, 'steps': steps, 'f0_condition': self.f0_condition,
        }
        torch.save(meta, os.path.join(work, 'feats.pt'))
        log(f'Seed-VC xususiyatlar tayyor ({_mem_mb()} MB)')

    # ---- 2-bosqich: diffusion (mel generatsiya) ----
    def synth(self, work, steps=None, inference_cfg_rate=0.7):
        torch = self._base()
        import numpy as np
        self.load_dit()
        meta = torch.load(os.path.join(work, 'feats.pt'), map_location='cpu', weights_only=False)
        sr, hop = meta['sr'], meta['hop']
        mel2 = meta['mel2'].to(self.device)
        target_lengths = torch.LongTensor([meta['mel'].size(2)]).to(self.device)
        target2_lengths = torch.LongTensor([mel2.size(2)]).to(self.device)
        style2 = meta['style2'].to(self.device)
        half = torch.float16
        with torch.no_grad():
            S_alt = meta['S_alt'].to(self.device)
            S_ori = meta['S_ori'].to(self.device)
            F0_alt = meta['F0_alt'].to(self.device) if meta['F0_alt'] is not None else None
            F0_ori = meta['F0_ori'].to(self.device) if meta['F0_ori'] is not None else None
            lr_dtype = torch.float16 if self.device.type == 'cuda' else torch.float32
            cond, _, _, _, _ = self.model.length_regulator(S_alt.to(lr_dtype), ylens=target_lengths, n_quantizers=3, f0=F0_alt)
            prompt_cond, _, _, _, _ = self.model.length_regulator(S_ori.to(lr_dtype), ylens=target2_lengths, n_quantizers=3, f0=F0_ori)
            max_context_window = sr // hop * 30
            overlap_frame_len = 16
            max_source_window = max_context_window - mel2.size(2)
            n_steps = int(steps or meta.get('steps') or 25)
            processed = 0
            chunks = []
            prev = None
            t0 = time.time()
            while processed < cond.size(1):
                chunk_cond = cond[:, processed:processed + max_source_window]
                is_last = processed + max_source_window >= cond.size(1)
                cat = torch.cat([prompt_cond, chunk_cond], dim=1)
                x_lens = torch.LongTensor([cat.size(1)]).to(mel2.device)
                if self.device.type == 'cuda':
                    vc_target = self._cfm_inference_half(cat.to(half), x_lens, mel2.to(half), style2, n_steps, inference_cfg_rate)
                else:
                    vc_target = self.model.cfm.inference(cat, x_lens, mel2, style2, None, n_steps, inference_cfg_rate)
                vc_target = vc_target[:, :, mel2.size(-1):]
                chunks.append(vc_target.cpu())
                processed += max_source_window if not is_last else vc_target.size(2) - overlap_frame_len
                total_frames = max(1, cond.size(1))
                _report(0.24 + 0.62 * min(1.0, processed / total_frames), 'synth')
                log(f'Seed-VC diffusion: {processed}/{cond.size(1)} kadr ({time.time() - t0:.0f}s)')
                if is_last:
                    break
            out = torch.cat(chunks, dim=2) if len(chunks) > 1 else chunks[0]
            torch.save({'mel_out': out}, os.path.join(work, 'mel_out.pt'))
            dur = out.size(2) * hop / sr
            log(f'Seed-VC mel tayyor: {dur:.1f}s, RTF={(time.time() - t0) / max(dur, 0.01):.2f}, steps={n_steps}')

    def _cfm_inference_half(self, mu, x_lens, prompt, style, n_timesteps, cfg_rate):
        """Seed-VC CFM.inference (solve_euler) mantiqi, float16 uchun."""
        import torch
        est = self.model.cfm.estimator
        half = torch.float16
        B, T = mu.size(0), mu.size(1)
        x = torch.randn([B, est.in_channels, T], device=mu.device).to(half)
        t_span = torch.linspace(0, 1, n_timesteps + 1, device=mu.device)
        mu = mu.to(half)
        prompt = prompt.to(half)
        style = style.to(half)
        prompt_len = prompt.size(-1)
        prompt_x = torch.zeros_like(x)
        prompt_x[..., :prompt_len] = prompt[..., :prompt_len]
        x[..., :prompt_len] = 0
        for step in range(1, len(t_span)):
            dt = (t_span[step] - t_span[step - 1]).to(half)
            if cfg_rate > 0:
                stacked_prompt_x = torch.cat([prompt_x, torch.zeros_like(prompt_x)], dim=0)
                stacked_style = torch.cat([style, torch.zeros_like(style)], dim=0)
                stacked_mu = torch.cat([mu, torch.zeros_like(mu)], dim=0)
                stacked_x = torch.cat([x, x], dim=0)
                t0 = t_span[step - 1].repeat(2).to(half)
                out = est(stacked_x, stacked_prompt_x, x_lens, t0, stacked_style, stacked_mu)
                dphi, cfg = out.chunk(2, dim=0)
                dphi = (1.0 + cfg_rate) * dphi - cfg_rate * cfg
            else:
                t0 = t_span[step - 1].view(1).to(half)
                dphi = est(x, prompt_x, x_lens, t0, style, mu)
            x = x + dt * dphi
            x[:, :, :prompt_len] = 0
            del stacked_x, stacked_prompt_x, stacked_style, stacked_mu, out, dphi
        return x.float()

    # ---- 3-bosqich: vokoder (mel -> tovush) ----
    def vocode(self, work):
        torch = self._base()
        import torchaudio
        self.load_vocoder()
        mel_out = torch.load(os.path.join(work, 'mel_out.pt'), map_location='cpu', weights_only=False)['mel_out']
        vdtype = torch.float16 if self.device.type == 'cuda' else torch.float32
        with torch.no_grad():
            wave = self.vocoder(mel_out.to(self.device).to(vdtype)).squeeze().float()
        torchaudio.save(os.path.join(work, 'converted.wav'), wave.cpu()[None, :], self.sr)
        log(f'Seed-VC vokal tayyor: {wave.size(-1) / self.sr:.1f}s ({_mem_mb()} MB)')

    def convert(self, source_path, target_path, out_wav, diffusion_steps=25, inference_cfg_rate=0.7):
        """To'liq konversiya bitta jarayonda (model xotirada qoladi)."""
        self.load()
        tmp = tempfile.mkdtemp(prefix='seedvc-c-')
        try:
            self.features(source_path, target_path, tmp, steps=diffusion_steps)
            self.synth(tmp, steps=diffusion_steps, inference_cfg_rate=inference_cfg_rate)
            self.vocode(tmp)
            shutil.move(os.path.join(tmp, 'converted.wav'), out_wav)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        return out_wav


SINGER = SeedVC()
_PROGRESS = None


def _report(frac, stage):
    """Worker rejimida jarayon foizini xabardor qiladi."""
    cb = _PROGRESS
    if cb is None:
        return
    try:
        cb(max(0, min(100, int(round(frac * 100)))), stage)
    except Exception:
        pass


def _run_stage(stage, work, steps=25):
    """Kam xotirali rejim: bosqich alohida jarayonda ishlaydi."""
    p = subprocess.run([sys.executable, os.path.abspath(__file__), '--stage', stage, work,
                        '--steps', str(steps)],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=7200)
    if p.returncode != 0:
        err = p.stderr.decode('utf-8', 'ignore')
        log(err[-800:])
        raise RuntimeError(f'Seed-VC {stage} xato')


def cover_song(input_path, target_wav, out_base, mix=True, vocal_only_input=False, steps=25):
    """To'liq jarayon: qo'shiq -> (Demucs) -> Seed-VC -> (FFmpeg) -> MP3 lar."""
    work = tempfile.mkdtemp(prefix='seedvc-')
    lowmem = os.environ.get('SEEDVC_LOWMEM') == '1'
    try:
        _report(0.02, 'separate')
        song_wav = os.path.join(work, 'song.wav')
        ffmpeg(['-i', input_path, '-vn', '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', song_wav])
        dur = probe_duration(song_wav)
        if not dur or dur < 1:
            raise ValueError('bad_audio')
        if vocal_only_input:
            vocal = song_wav
            inst = None
        else:
            _report(0.05, 'separate')
            sep = separate_vocals(song_wav, work)
            vocal = sep['vocals']
            inst = sep['no_vocals']
        _report(0.22, 'features')
        converted = os.path.join(work, 'converted.wav')
        if lowmem:
            job = {'vocal': vocal, 'target': target_wav}
            with open(os.path.join(work, 'job.json'), 'w') as f:
                json.dump(job, f)
            _run_stage('features', work, steps)
            _run_stage('synth', work, steps)
            _run_stage('vocode', work, steps)
        else:
            SINGER.convert(vocal, target_wav, converted, diffusion_steps=steps)

        _report(0.9, 'encode')
        voice_mp3 = os.path.join(work, 'voice.mp3')
        ffmpeg(['-i', converted, '-vn', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
                '-ar', '44100', '-ac', '2', '-b:a', '192k', voice_mp3])
        voice_out = _keep(voice_mp3, out_base + '-ovoz.mp3')
        result = {'voice': voice_out, 'mix': None, 'duration': dur}
        if mix:
            if inst:
                mix_mp3 = os.path.join(work, 'mix.mp3')
                ffmpeg(['-i', converted, '-i', inst, '-filter_complex',
                        '[0:a]volume=1.0[v];[1:a]volume=0.6[m];[v][m]amix=inputs=2:normalize=0:duration=longest,loudnorm=I=-14:TP=-1.5:LRA=11[out]',
                        '-map', '[out]', '-vn', '-ar', '44100', '-ac', '2', '-b:a', '192k', mix_mp3])
                result['mix'] = _keep(mix_mp3, out_base + '-musiqa-bilan.mp3')
            else:
                result['mix'] = voice_out
        return result
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _keep(src, dst):
    d = os.path.dirname(os.path.abspath(dst))
    if d:
        os.makedirs(d, exist_ok=True)
    shutil.move(src, dst)
    return dst


def worker_loop():
    """JSON-lines xizmat: model jarayon ishlaguncha xotirada qoladi.
    Kutubxonalarning print() yozuvlari stderr ga yo'naltiriladi, stdout faqat JSON."""
    real_out = sys.stdout
    sys.stdout = sys.stderr

    def emit(obj):
        real_out.write(json.dumps(obj, ensure_ascii=False) + '\n')
        real_out.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            emit({'ok': False, 'error': 'bad_json', 'message': str(e)})
            continue
        rid = req.get('id')
        cmd = req.get('cmd') or 'convert'
        if cmd == 'ping':
            emit({'id': rid, 'ok': True, 'ready': True, 'loaded': SINGER.loaded, 'parts': sorted(SINGER.parts)})
            continue
        if cmd == 'preload':
            try:
                SINGER.load()
                emit({'id': rid, 'ok': True, 'parts': sorted(SINGER.parts)})
            except Exception as e:
                log('Seed-VC preload xato:', repr(e))
                emit({'id': rid, 'ok': False, 'error': 'preload', 'message': str(e)[:300]})
            continue
        if cmd == 'shutdown':
            emit({'id': rid, 'ok': True})
            break
        if cmd == 'convert':
            global _PROGRESS
            _PROGRESS = lambda pct, stage: emit({'id': rid, 'progress': pct, 'stage': stage})
            try:
                t0 = time.time()
                res = cover_song(
                    req['input'], req['target'], req['out_base'],
                    mix=bool(req.get('mix', True)),
                    vocal_only_input=bool(req.get('vocal_only', False)),
                    steps=int(req.get('steps') or os.environ.get('SEEDVC_STEPS') or 16),
                )
                emit({'id': rid, 'ok': True, 'voice': res['voice'], 'mix': res['mix'],
                      'duration': res['duration'], 'seconds': round(time.time() - t0, 1)})
            except Exception as e:
                log('Seed-VC xato:', repr(e))
                emit({'id': rid, 'ok': False, 'error': 'convert', 'message': str(e)[:300]})
            finally:
                _PROGRESS = None
            continue
        emit({'id': rid, 'ok': False, 'error': 'unknown_cmd'})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--worker', action='store_true')
    ap.add_argument('--preload', action='store_true')
    ap.add_argument('--separate-vocals', nargs=2, metavar=('IN', 'OUTDIR'))
    ap.add_argument('--stage', nargs=2, metavar=('STAGE', 'WORK'))
    ap.add_argument('--input')
    ap.add_argument('--target')
    ap.add_argument('--output')
    ap.add_argument('--mix', action='store_true')
    ap.add_argument('--vocal-only', action='store_true')
    ap.add_argument('--steps', type=int, default=int(os.environ.get('SEEDVC_STEPS') or 16))
    a = ap.parse_args()
    if a.separate_vocals:
        track, out_dir = a.separate_vocals
        os.makedirs(out_dir, exist_ok=True)
        separate_vocals_cli(track, out_dir)
        return
    if a.stage:
        stage, work = a.stage
        if stage == 'features':
            job = json.load(open(os.path.join(work, 'job.json')))
            SINGER.features(job['vocal'], job['target'], work, steps=a.steps)
        elif stage == 'synth':
            SINGER.synth(work, steps=a.steps)
        elif stage == 'vocode':
            SINGER.vocode(work)
        else:
            ap.error('noma\'lum stage')
        return
    if a.preload:
        SINGER.load()
        print(json.dumps({'ok': True, 'parts': sorted(SINGER.parts), 'device': str(SINGER.device)}))
        return
    if a.worker:
        worker_loop()
        return
    if not (a.input and a.target and a.output):
        ap.error('--input, --target va --output kerak')
    ensure_models()
    res = cover_song(a.input, a.target, a.output, mix=a.mix, vocal_only_input=a.vocal_only, steps=a.steps)
    print(json.dumps(res, ensure_ascii=False))


if __name__ == '__main__':
    main()
