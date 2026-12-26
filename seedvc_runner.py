#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Seed-VC GitHub Actions ishchisi.

Bot (Render) ishni GitHub Actions workflow orqali boshlaydi. Bu skript:
  1. Botdan qo'shiq va ovoz namunasini oladi.
  2. seedvc_cover.py --worker ni ishga tushirib, ovozni almashtiradi.
  3. Natija MP3 larni botga qaytaradi.
Har bir ish uchun bot yaratgan bir martalik token ishlatiladi.
"""
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

BASE = os.environ.get('BASE_URL', '').rstrip('/')
JOB = os.environ.get('JOB_ID', '')
TOK = os.environ.get('JOB_TOKEN', '')
MIX = os.environ.get('MIX', '1') == '1'
STEPS = int(os.environ.get('STEPS') or '25')
APP_DIR = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(APP_DIR, 'seedvc_cover.py')


def call(path, obj, timeout=120):
    data = json.dumps(obj).encode()
    req = urllib.request.Request(BASE + path, data=data, method='POST', headers={
        'Content-Type': 'application/json',
        'X-Seedvc-Job': JOB,
        'X-Seedvc-Token': TOK,
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read().decode()
    return json.loads(body) if body else {}


def report_error(msg):
    try:
        call('/seedvc/job/result', {'error': 'convert', 'message': str(msg)[:300]}, 60)
    except Exception as e:
        print("Xatoni yuborishmadi:", e)


def main():
    if not (BASE and JOB and TOK):
        print('BASE_URL, JOB_ID, JOB_TOKEN kerak')
        return 1
    if not os.environ.get('SEEDVC_HOME'):
        os.environ['SEEDVC_HOME'] = os.path.join(os.path.expanduser('~'), 'seedvc-models')
    try:
        inp = call('/seedvc/job/input', {})
    except Exception as e:
        print("Botdan ma'lumot olinmadi:", e)
        return 1
    work = tempfile.mkdtemp(prefix='ghseed-')
    try:
        in_path = os.path.join(work, 'qoshiq.mp3')
        tg_name = os.path.basename(str(inp.get('target_name') or 'namuna.ogg'))[:60] or 'namuna.ogg'
        tg_path = os.path.join(work, tg_name)
        with open(in_path, 'wb') as f:
            f.write(base64.b64decode(inp.get('input') or ''))
        with open(tg_path, 'wb') as f:
            f.write(base64.b64decode(inp.get('target') or ''))
        out_base = os.path.join(work, 'natija')
        try:
            proc = subprocess.Popen([sys.executable, SCRIPT, '--worker'], cwd=APP_DIR,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    text=True, bufsize=1)
        except Exception as e:
            report_error(f'worker ishga tushmadi: {e}')
            return 1
        rid = 1
        req = {'id': rid, 'cmd': 'convert', 'input': in_path, 'target': tg_path,
               'out_base': out_base, 'mix': MIX, 'vocal_only': False, 'steps': STEPS}
        proc.stdin.write(json.dumps(req) + '\n')
        proc.stdin.flush()
        res = None
        last_sent = 0.0
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if msg.get('id') != rid:
                continue
            if msg.get('ok') is None:
                now = time.time()
                if now - last_sent > 1.5:
                    last_sent = now
                    try:
                        call('/seedvc/job/progress',
                             {'progress': msg.get('progress') or 0, 'stage': msg.get('stage') or ''}, 15)
                    except Exception:
                        pass
                continue
            res = msg
            break
        try:
            proc.kill()
        except Exception:
            pass
        if not res or not res.get('ok'):
            report_error((res or {}).get('message') or 'Seed-VC xato')
            return 1
        voice = mix = None
        try:
            if res.get('voice') and os.path.isfile(res['voice']):
                voice = base64.b64encode(open(res['voice'], 'rb').read()).decode()
            if res.get('mix') and os.path.isfile(res['mix']):
                mix = base64.b64encode(open(res['mix'], 'rb').read()).decode()
        except Exception:
            voice = mix = None
        if not voice and not mix:
            report_error("Natija bo'sh")
            return 1
        try:
            call('/seedvc/job/result',
                 {'voice': voice, 'mix': mix, 'seconds': res.get('seconds')}, 300)
        except Exception as e:
            print('Natijani yuborishmadi:', e)
            return 1
        print('Tayyor:', res.get('seconds'), 'sek')
        return 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
