#!/usr/bin/env python3
"""Capacity load driver for a Hale Preview (fake inbound door + capture transport).
Never prints secrets. Writes one JSONL event per line to OUT/events.jsonl.
usage: drive.py BASE N_FAMILIES START_SUFFIX [burst_seconds] [imessage]
"""
import json, sys, time, random, threading, urllib.request, urllib.error, os, datetime
OUT = '/workspace/capacity-2026-12-03/load'
BASE = sys.argv[1].rstrip('/')
N = int(sys.argv[2]); START = int(sys.argv[3])
BURST_S = float(sys.argv[4]) if len(sys.argv) > 4 else 90
IMSG = (sys.argv[5] == 'imessage') if len(sys.argv) > 5 else False
DOOR = open(f'{OUT}/.s/door').read().strip()
BYP = open('/workspace/.hale-bypass').read().strip()
lock = threading.Lock()
def ev(**k):
    k['t'] = time.time()
    with lock:
        with open(f'{OUT}/events.jsonl', 'a') as f: f.write(json.dumps(k) + '\n')
def http(method, url, body=None, timeout=330):
    h = {'x-vercel-protection-bypass': BYP, 'Authorization': f'Bearer {DOOR}'}
    data = None
    if body is not None:
        data = json.dumps(body).encode(); h['Content-Type'] = 'application/json'
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    t0 = time.time()
    try:
        r = urllib.request.urlopen(req, timeout=timeout); return r.status, r.read().decode(), time.time() - t0
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:300], time.time() - t0
    except Exception as e:
        return 0, repr(e)[:300], time.time() - t0
def captured(phone):
    s, t, _ = http('GET', f'{BASE}/api/channels/preview/captured?to={urllib.request.quote(phone)}', timeout=60)
    if s != 200: return None
    return json.loads(t).get('sends', [])
PERSONAS = [
  ("Hi! saw Hale in the EEMF newsletter. looking for a toddler swim class this winter", "M6G 2L7", "Ellie, she's 3", "I'm Maya", "can you remind me when city registration opens?"),
  ("hey, my friend said you help find kids activities? need a skating class for my son", "L9T 2X5", "Theo, he's 5", "Jordan", "what day does Milton winter registration open?"),
  ("Hello, we're looking for something to do with our 2 year old on weekends", "L6J 1A1", "her name is Nora, 2 in Jan", "Sam here", "anything indoors on Saturdays?"),
  ("bonjour! je cherche des cours de natation pour ma fille de 4 ans", "M4N 1A1", "Chloé, 4 ans", "Je m'appelle Julie", "c'est quand l'inscription d'hiver?"),
  ("hi, need a March break camp for my 7 year old", "L3R 0B1", "Aiden, 7", "Priya", "what's the price range usually?"),
  ("looking for a parent and tot music class near Leslieville", "M4M 1H1", "Leo, 18 months", "Alex", "mornings work best for us"),
  ("hi! i want to sign my daughter up for soccer this winter", "M5R 2E3", "Ava, 6", "Daniela", "indoor is fine"),
  ("Hey there, any good drop-in programs for a 3 year old this week?", "M6P 1A1", "Mila, 3", "Chris", "Bloor West area"),
]
def converse(i, phone, start_delay):
    time.sleep(start_delay)
    p = PERSONAS[i % len(PERSONAS)]
    texts = [p[0], p[1], p[2], p[3]] + ([p[4]] if random.random() < 0.5 else [])
    before = 0
    for k, text in enumerate(texts):
        sent = time.time()
        body = {'from': phone, 'text': text}
        if IMSG: body['imessage'] = True
        s, t, dur = http('POST', f'{BASE}/api/channels/preview/inbound', body)
        ev(kind='inbound', phone=phone, k=k, status=s, post_s=round(dur, 2), resp=t[:200])
        # wait for at least one new captured send, up to 6 min
        got = None; deadline = sent + 360
        while time.time() < deadline:
            sends = captured(phone)
            if sends is not None and len(sends) > before:
                got = sends; break
            time.sleep(4)
        if got is None:
            ev(kind='no_reply', phone=phone, k=k, waited_s=round(time.time() - sent, 1)); before = before
        else:
            # let the rest of the bubbles land
            time.sleep(8)
            sends = captured(phone) or got
            new = sends[before:]
            ev(kind='reply', phone=phone, k=k, first_after_s=round(time.time() - sent, 1), n=len(new),
               captured=[x.get('capturedAt') for x in new], sent_at=datetime.datetime.utcfromtimestamp(sent).isoformat() + 'Z',
               bodies=[(x.get('body') or x.get('text') or '')[:400] for x in new])
            before = len(sends)
        time.sleep(random.uniform(10, 30))  # parent reads, types
    ev(kind='done', phone=phone)
threads = []
for i in range(N):
    phone = f'+1437555{START + i:04d}'
    d = random.uniform(0, BURST_S)
    th = threading.Thread(target=converse, args=(i, phone, d)); th.start(); threads.append(th)
for th in threads: th.join()
print('done')
