#!/usr/bin/env python3
# 국내(KR) IPv4 대역표를 APNIC 할당표에서 받아 nginx geo 파일로 만든다.
# 관리자 기능은 국내 IP 에서만 쓰게 하려고 둔다(2026-12-14, 백엔드 utils.js/kr-guard.js).
# 두 서버(API·몰 화면)에 /usr/local/bin/update-kr-ip.py 로 깔고 매주 cron 으로 돈다.
# 받기·검사가 실패하면 기존 파일을 그대로 둔다(nginx -t 실패면 이전 파일로 되돌림).
#   사용: sudo python3 update-kr-ip.py [--no-reload]
import datetime, ipaddress, os, shutil, subprocess, sys, urllib.request

URL = 'https://ftp.apnic.net/stats/apnic/delegated-apnic-latest'
DIR = '/etc/nginx/geo'
OUT = DIR + '/kr-ipv4.conf'
ALLOW = DIR + '/kr-allow.conf'
MIN_RANGES = 1000  # 이보다 적으면 받은 파일이 잘못된 것으로 본다(2026-12 기준 약 2천 개)


def main():
    os.makedirs(DIR, exist_ok=True)
    if not os.path.exists(ALLOW):
        with open(ALLOW, 'w') as f:
            f.write('# 해외에서도 관리자 기능을 써야 하는 IP. 한 줄에 하나: 1.2.3.4 1;  (고친 뒤 sudo nginx -t && sudo systemctl reload nginx)\n')
    raw = urllib.request.urlopen(URL, timeout=60).read().decode('ascii', 'replace')
    ranges = []
    for line in raw.splitlines():
        p = line.split('|')
        if len(p) >= 7 and p[1] == 'KR' and p[2] == 'ipv4' and p[6] in ('allocated', 'assigned'):
            start = ipaddress.IPv4Address(p[3])
            end = start + int(p[4]) - 1
            ranges.append((int(start), f'{start}-{end} 1;'))
    if len(ranges) < MIN_RANGES:
        sys.exit(f'KR 대역이 너무 적다({len(ranges)}개) — 기존 파일 유지')
    ranges.sort()
    tmp = OUT + '.new'
    with open(tmp, 'w') as f:
        f.write(f'# APNIC KR IPv4 {len(ranges)}개 대역, {datetime.datetime.utcnow():%Y-%m-%d %H:%M} UTC 생성(update-kr-ip.py) — 손으로 고치지 말 것\n')
        f.write('\n'.join(r for _, r in ranges) + '\n')
    bak = OUT + '.bak'
    if os.path.exists(OUT):
        shutil.copy2(OUT, bak)
    os.replace(tmp, OUT)
    t = subprocess.run(['nginx', '-t'], capture_output=True, text=True)
    if t.returncode != 0:
        if os.path.exists(bak):
            os.replace(bak, OUT)
        sys.exit('nginx -t 실패 — 이전 파일로 되돌림: ' + t.stderr[-500:])
    if '--no-reload' not in sys.argv:
        subprocess.run(['systemctl', 'reload', 'nginx'], check=True)
    print(f'ok {len(ranges)}개 대역')


main()
