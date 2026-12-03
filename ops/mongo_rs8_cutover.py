#!/usr/bin/env python3
"""Chuyển MongoDB production của eWork từ `sc-mongodb` (6.0 standalone) sang `sc-mongodb8` (8.0.38, replica set rs0).

Dữ liệu chỉ đi bằng mongodump/mongorestore. Container và volume 6.0 (`scmager_mongodb_data`) KHÔNG bị xóa hay mở bằng 8.0,
nên quay lui luôn được. Không in giá trị bí mật (mật khẩu, URI) ra màn hình.

  python3 ops/mongo_rs8_cutover.py preflight   # chỉ kiểm tra
  python3 ops/mongo_rs8_cutover.py dry-run     # chạy thử toàn bộ trên container/volume tạm, không dừng gì của production
  python3 ops/mongo_rs8_cutover.py cutover [--mongo-bind 127.0.0.1|0.0.0.0] [--api-bind 127.0.0.1|keep]
  python3 ops/mongo_rs8_cutover.py rollback <thư-mục-state>
  python3 ops/mongo_rs8_cutover.py status

Cutover: dừng sc-api + sc-worker -> dump lần cuối từ 6.0 -> dừng sc-mongodb (restart=no) -> chạy sc-mongodb8 (alias `mongodb`)
-> rs.initiate -> restore -> so khớp số document + số index từng collection -> thử transaction -> tạo lại sc-api/sc-worker
với MONGO_URI mới (container cũ đổi tên *-pre-rs8 để quay lui) -> cập nhật MONGO_URI trong .env -> kiểm tra /api/ping.
Lỗi ở bất kỳ bước nào trước khi app mới chạy ổn -> tự quay lui (app chưa ghi gì vào DB mới nên không mất dữ liệu).
Xem _bmad-output/implementation-artifacts/mcp-release-runbook.md mục 1.2.
"""
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
ENV_FILE = REPO / '.env'
BACKUP_ROOT = REPO / 'backups' / 'mongo'
IMAGE = 'mongo:8.0.38@sha256:9441accde1ef1963cd2c03f8b375d0e68fd0eec1ee087fb5735a4a688023e4f4'
NETWORK = 'scmager_default'
OLD, OLD_PORT = 'sc-mongodb', 8000
NEW_PORT = 27017
APPS = ['sc-api', 'sc-worker']
PROD = {'name': 'sc-mongodb8', 'volume': 'scmager_mongodb_data_rs8', 'alias': 'mongodb'}
DRY = {'name': 'sc-mongodb8-dryrun', 'volume': 'scmager_mongodb_data_rs8_dryrun', 'alias': 'mongodb-rs8-dryrun'}
# Giống service `mongodb` của docker-compose.yml: keyFile lấy từ MONGO_REPLICA_KEY, không ghi ra volume.
MONGO_ENTRYPOINT = (
    'if [ -z "${MONGO_REPLICA_KEY:-}" ]; then echo "MONGO_REPLICA_KEY is required" >&2; exit 1; fi\n'
    "printf '%s' \"$MONGO_REPLICA_KEY\" > /tmp/mongo-replica.key\n"
    'chown mongodb:mongodb /tmp/mongo-replica.key\nchmod 400 /tmp/mongo-replica.key\nunset MONGO_REPLICA_KEY\n'
    'exec docker-entrypoint.sh "$@"'
)


def log(msg):
    print(f'[{datetime.now().strftime("%H:%M:%S")}] {msg}', flush=True)


def run(args, *, check=True, input_bytes=None, env=None, stdout=subprocess.PIPE):
    p = subprocess.run(args, input=input_bytes, stdout=stdout, stderr=subprocess.PIPE, env=env)
    if check and p.returncode != 0:
        raise RuntimeError(f'{" ".join(args[:4])}… thất bại ({p.returncode}): {p.stderr.decode(errors="replace")[-400:]}')
    return p.stdout.decode(errors='replace') if isinstance(p.stdout, bytes) else ''


def read_env():
    env = {}
    for line in ENV_FILE.read_text(encoding='utf-8').splitlines():
        if '=' in line and not line.lstrip().startswith('#'):
            k, v = line.split('=', 1)
            env[k.strip()] = v
    return env


def container_state(name):
    p = subprocess.run(['docker', 'inspect', name, '--format', '{{.State.Status}}'], capture_output=True, text=True)
    return p.stdout.strip() if p.returncode == 0 else None


def volume_exists(name):
    return subprocess.run(['docker', 'volume', 'inspect', name], capture_output=True).returncode == 0


def mongo_eval(container, port, js, db='admin'):
    """mongosh trong container, dùng tài khoản root của chính container đó (biến môi trường, không truyền qua argv)."""
    return run(['docker', 'exec', '-e', f'JS={js}', container, 'sh', '-c',
                f'mongosh --quiet --port {port} -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" '
                f'--authenticationDatabase admin {db} --eval "$JS"']).strip()


STATS_JS = ('const r={}; db.getCollectionNames().sort().forEach(c=>{const x=db.getCollection(c);'
            ' r[c]={docs:x.countDocuments(), indexes:x.getIndexes().length}}); print(JSON.stringify(r))')


def stats(container, port, db):
    return json.loads(mongo_eval(container, port, STATS_JS, db).splitlines()[-1])


def dump(container, port, db, out: Path):
    with open(out, 'wb') as f:
        run(['docker', 'exec', container, 'sh', '-c',
             f'mongodump --quiet --port {port} -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" '
             f'--authenticationDatabase admin --db {db} --archive --gzip'], stdout=f)
    if out.stat().st_size < 1024:
        raise RuntimeError(f'Bản dump {out} quá nhỏ ({out.stat().st_size} byte)')
    digest = run(['sha256sum', str(out)]).split()[0]
    out.with_suffix(out.suffix + '.sha256').write_text(f'{digest}  {out.name}\n')
    return digest


def restore(container, port, db, src: Path):
    with open(src, 'rb') as f:
        run(['docker', 'exec', '-i', container, 'sh', '-c',
             f'mongorestore --quiet --port {port} -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" '
             f"--authenticationDatabase admin --archive --gzip --nsInclude '{db}.*'"], input_bytes=f.read())


def start_new_mongo(target, env, publish):
    if container_state(target['name']) is not None:
        raise RuntimeError(f'Container {target["name"]} đã tồn tại; dừng lại để không ghi đè')
    if volume_exists(target['volume']):
        raise RuntimeError(f'Volume {target["volume"]} đã tồn tại; dừng lại để không ghi đè dữ liệu có sẵn')
    run(['docker', 'volume', 'create', target['volume']])
    args = ['docker', 'run', '-d', '--name', target['name'], '--network', NETWORK, '--network-alias', target['alias'],
            '-v', f'{target["volume"]}:/data/db',
            '-e', 'MONGO_INITDB_ROOT_USERNAME', '-e', 'MONGO_INITDB_ROOT_PASSWORD', '-e', 'MONGO_REPLICA_KEY',
            '--health-cmd', 'mongosh --quiet --eval "db.adminCommand({ ping: 1 }).ok"',
            '--health-interval', '10s', '--health-timeout', '5s', '--health-retries', '30', '--health-start-period', '30s']
    if publish:
        args += ['--restart', 'unless-stopped', '-p', f'{publish}:9006:{NEW_PORT}']
    args += ['--entrypoint', 'bash', IMAGE, '-ec', MONGO_ENTRYPOINT, 'mongodb-entrypoint',
             'mongod', '--replSet', 'rs0', '--bind_ip_all', '--keyFile', '/tmp/mongo-replica.key']
    child_env = dict(os.environ, MONGO_INITDB_ROOT_USERNAME=env['MONGO_INITDB_ROOT_USERNAME'],
                     MONGO_INITDB_ROOT_PASSWORD=env['MONGO_INITDB_ROOT_PASSWORD'], MONGO_REPLICA_KEY=env['MONGO_REPLICA_KEY'])
    run(args, env=child_env)
    for _ in range(90):
        try:
            if mongo_eval(target['name'], NEW_PORT, 'db.adminCommand({ping:1}).ok').endswith('1'):
                break
        except RuntimeError:
            pass
        time.sleep(2)
    else:
        raise RuntimeError(f'{target["name"]} không trả lời ping sau 180 giây: docker logs {target["name"]}')
    mongo_eval(target['name'], NEW_PORT,
               f'try {{ rs.status().ok }} catch (e) {{ rs.initiate({{_id:"rs0",members:[{{_id:0,host:"{target["alias"]}:{NEW_PORT}"}}]}}) }}')
    for _ in range(60):
        if mongo_eval(target['name'], NEW_PORT, 'rs.status().members[0].stateStr').endswith('PRIMARY'):
            break
        time.sleep(1)
    else:
        raise RuntimeError('Replica set không lên PRIMARY sau 60 giây')
    log(f'{target["name"]}: {mongo_eval(target["name"], NEW_PORT, "db.version()")} PRIMARY (rs0)')


def new_uri(old_uri, alias):
    uri = re.sub(r'@[^/]+/', f'@{alias}:{NEW_PORT}/', old_uri, count=1)
    if 'replicaSet=' not in uri:
        uri += ('&' if '?' in uri else '?') + 'replicaSet=rs0'
    return uri


def probe_transaction(uri):
    """Ghi/xóa trong một transaction bằng mongoose của chính repo (node:20 giống sc-api)."""
    js = ("const m=require('mongoose');(async()=>{await m.connect(process.env.PROBE_URI);"
          "const s=await m.startSession();const C=m.connection.db.collection('__rs8_cutover_probe');"
          "await s.withTransaction(async()=>{await C.insertOne({a:1},{session:s});await C.deleteMany({},{session:s});});"
          "await s.endSession();await C.drop().catch(()=>{});"
          "console.log('TX_OK',m.connection.getClient().topology.description.type);await m.disconnect();})()"
          ".catch(e=>{console.error('TX_FAIL',e.message);process.exit(1)})")
    out = run(['docker', 'run', '--rm', '--network', NETWORK, '-v', f'{REPO}:/app:ro', '-w', '/app/apps/api',
               '-e', 'PROBE_URI', 'node:20-slim', 'node', '-e', js], env=dict(os.environ, PROBE_URI=uri))
    if 'TX_OK ReplicaSetWithPrimary' not in out:
        raise RuntimeError(f'Thử transaction thất bại: {out[-300:]}')
    log('Transaction trên replica set: OK')


def compare(before, after):
    diff = {c: (before.get(c), after.get(c)) for c in set(before) | set(after) if before.get(c) != after.get(c)}
    if diff:
        raise RuntimeError(f'Dữ liệu sau restore KHÔNG khớp: {json.dumps(diff, ensure_ascii=False)[:800]}')
    log(f'Khớp: {len(after)} collection, {sum(v["docs"] for v in after.values())} document, '
        f'{sum(v["indexes"] for v in after.values())} index')


def recreate_app(name, uri, api_bind):
    info = json.loads(run(['docker', 'inspect', name]))[0]
    cfg, host = info['Config'], info['HostConfig']
    keys, child_env = [], dict(os.environ)
    for item in cfg['Env']:
        k, v = item.split('=', 1)
        if k in ('PATH', 'NODE_VERSION', 'YARN_VERSION'):
            continue
        child_env[k] = uri if k == 'MONGO_URI' else v
        keys += ['-e', k]
    args = ['docker', 'run', '-d', '--name', name, '--network', NETWORK, '-w', cfg['WorkingDir'],
            '--restart', host['RestartPolicy']['Name'] or 'no']
    for b in host.get('Binds') or []:
        args += ['-v', b]
    for cport, binds in (host.get('PortBindings') or {}).items():
        for bnd in binds:
            ip = '127.0.0.1' if api_bind == '127.0.0.1' else bnd.get('HostIp', '')
            args += ['-p', f'{ip + ":" if ip else ""}{bnd["HostPort"]}:{cport.split("/")[0]}']
    args += keys + [cfg['Image']] + cfg['Cmd']
    run(['docker', 'rename', name, f'{name}-pre-rs8'])
    try:
        run(args, env=child_env)
    except Exception:
        run(['docker', 'rm', '-f', name], check=False)  # docker run có thể đã tạo container dù không start được
        run(['docker', 'rename', f'{name}-pre-rs8', name])
        raise


def wait_api():
    for _ in range(60):
        p = subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', 'http://127.0.0.1:9010/api/ping'],
                           capture_output=True, text=True)
        if p.stdout == '200':
            log('sc-api: /api/ping 200')
            return
        time.sleep(2)
    raise RuntimeError('sc-api không trả /api/ping 200 sau 120 giây: docker logs sc-api')


def set_env_uri(uri, backup: Path):
    text = ENV_FILE.read_text(encoding='utf-8')
    backup.write_text(text, encoding='utf-8')
    os.chmod(backup, 0o600)
    lines = [f'MONGO_URI={uri}' if l.startswith('MONGO_URI=') else l for l in text.splitlines()]
    ENV_FILE.write_text('\n'.join(lines) + '\n', encoding='utf-8')


def preflight(env, for_cutover):
    for k in ('MONGO_INITDB_ROOT_USERNAME', 'MONGO_INITDB_ROOT_PASSWORD', 'MONGO_URI', 'MONGO_DB_NAME', 'MONGO_REPLICA_KEY'):
        if not env.get(k):
            raise RuntimeError(f'.env thiếu {k}')
    if not re.fullmatch(r'[A-Za-z0-9+/=]{6,1024}', env['MONGO_REPLICA_KEY']):
        raise RuntimeError('MONGO_REPLICA_KEY phải là 6–1024 ký tự base64')
    if container_state(OLD) != 'running':
        raise RuntimeError(f'{OLD} không chạy')
    if for_cutover:
        for c in APPS:
            if container_state(c) is None:
                raise RuntimeError(f'Không thấy container {c}')
            if container_state(f'{c}-pre-rs8') is not None:
                raise RuntimeError(f'{c}-pre-rs8 đã tồn tại (cutover cũ?); xử lý trước khi chạy lại')
        if container_state(PROD['name']) is not None or volume_exists(PROD['volume']):
            raise RuntimeError(f'{PROD["name"]} hoặc volume {PROD["volume"]} đã tồn tại')
    run(['docker', 'pull', '-q', IMAGE])
    free = int(run(['df', '--output=avail', '-B1', str(REPO)]).split()[-1])
    if free < 5 * 1024 ** 3:
        raise RuntimeError('Còn dưới 5 GB trống')
    log(f'Preflight OK: {OLD} {mongo_eval(OLD, OLD_PORT, "db.version()")}, ổ đĩa trống {free // 1024 ** 3} GB')


def state_dir(kind):
    d = BACKUP_ROOT / f'{kind}-{datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")}'
    d.mkdir(parents=True, exist_ok=False)
    os.chmod(d, 0o700)
    return d


def cmd_dry_run(env):
    preflight(env, False)
    d = state_dir('dryrun')
    try:
        before = stats(OLD, OLD_PORT, env['MONGO_DB_NAME'])
        dump(OLD, OLD_PORT, env['MONGO_DB_NAME'], d / 'dump.archive.gz')
        start_new_mongo(DRY, env, publish=None)
        restore(DRY['name'], NEW_PORT, env['MONGO_DB_NAME'], d / 'dump.archive.gz')
        compare(before, stats(DRY['name'], NEW_PORT, env['MONGO_DB_NAME']))
        probe_transaction(new_uri(env['MONGO_URI'], DRY['alias']))
        log('DRY-RUN THÀNH CÔNG (production không bị dừng hay thay đổi; số liệu có thể lệch nếu app ghi trong lúc dump)')
    finally:
        run(['docker', 'rm', '-f', DRY['name']], check=False)
        run(['docker', 'volume', 'rm', DRY['volume']], check=False)
        log('Đã dọn container/volume dry-run')


def cmd_cutover(env, mongo_bind, api_bind):
    preflight(env, True)
    d = state_dir('cutover')
    (d / 'mongo-bind').write_text(mongo_bind)
    old_restart = json.loads(run(['docker', 'inspect', OLD]))[0]['HostConfig']['RestartPolicy']['Name']
    (d / 'old-mongo-restart').write_text(old_restart)
    apps_created = False
    t0 = time.time()
    try:
        log('Dừng sc-api, sc-worker (bắt đầu downtime)')
        for c in APPS:
            run(['docker', 'stop', '-t', '30', c])
        before = stats(OLD, OLD_PORT, env['MONGO_DB_NAME'])
        (d / 'counts-before.json').write_text(json.dumps(before, indent=1))
        digest = dump(OLD, OLD_PORT, env['MONGO_DB_NAME'], d / 'final.archive.gz')
        log(f'Dump cuối: {d / "final.archive.gz"} sha256 {digest[:12]}…')
        run(['docker', 'update', '--restart', 'no', OLD])
        run(['docker', 'stop', '-t', '60', OLD])
        log(f'{OLD} đã dừng (giữ nguyên container + volume scmager_mongodb_data để quay lui)')
        start_new_mongo(PROD, env, publish=mongo_bind)
        restore(PROD['name'], NEW_PORT, env['MONGO_DB_NAME'], d / 'final.archive.gz')
        after = stats(PROD['name'], NEW_PORT, env['MONGO_DB_NAME'])
        (d / 'counts-after.json').write_text(json.dumps(after, indent=1))
        compare(before, after)
        uri = new_uri(env['MONGO_URI'], PROD['alias'])
        probe_transaction(uri)
        apps_created = True
        for c in APPS:
            recreate_app(c, uri, api_bind)
        wait_api()
        time.sleep(10)
        for c in APPS:
            if container_state(c) != 'running':
                raise RuntimeError(f'{c} không chạy sau khi tạo lại: docker logs {c}')
        set_env_uri(uri, d / 'env.before')
        log(f'CUTOVER XONG trong {int(time.time() - t0)} giây. State: {d}')
        log(f'Quay lui (mất mọi ghi mới vào DB 8.0): python3 ops/mongo_rs8_cutover.py rollback {d}')
    except Exception as e:
        log(f'LỖI: {e}')
        log('Tự quay lui (chưa có ghi nào của app vào DB mới)…')
        do_rollback(d, apps_created)
        raise SystemExit(1)


def do_rollback(d: Path, apps_created=True):
    for c in APPS:
        if container_state(f'{c}-pre-rs8') is not None:
            run(['docker', 'rm', '-f', c], check=False)
            run(['docker', 'rename', f'{c}-pre-rs8', c])
        run(['docker', 'stop', '-t', '30', c], check=False)
    if container_state(PROD['name']) is not None:
        run(['docker', 'stop', '-t', '60', PROD['name']], check=False)
        run(['docker', 'update', '--restart', 'no', PROD['name']], check=False)
        log(f'{PROD["name"]} đã dừng (volume {PROD["volume"]} giữ lại để điều tra; xóa tay khi chạy lại cutover)')
    restart = (d / 'old-mongo-restart').read_text() if (d / 'old-mongo-restart').exists() else 'unless-stopped'
    run(['docker', 'update', '--restart', restart, OLD])
    run(['docker', 'start', OLD])
    for _ in range(60):
        try:
            if mongo_eval(OLD, OLD_PORT, 'db.adminCommand({ping:1}).ok').endswith('1'):
                break
        except RuntimeError:
            pass
        time.sleep(2)
    if (d / 'env.before').exists():
        ENV_FILE.write_text((d / 'env.before').read_text(encoding='utf-8'), encoding='utf-8')
        log('.env: đã trả MONGO_URI cũ')
    for c in APPS:
        run(['docker', 'start', c])
    wait_api()
    log('ĐÃ QUAY LUI về sc-mongodb 6.0')


def cmd_status():
    for c in [OLD, PROD['name'], *APPS, *[f'{a}-pre-rs8' for a in APPS]]:
        print(f'{c:22} {container_state(c)}')
    print('volume', PROD['volume'], 'có' if volume_exists(PROD['volume']) else 'không')


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    cmd, rest = sys.argv[1], sys.argv[2:]

    def opt(name, default, allowed):
        v = rest[rest.index(name) + 1] if name in rest else default
        if v not in allowed:
            raise SystemExit(f'{name} phải là một trong {allowed}')
        return v

    if cmd == 'status':
        return cmd_status()
    env = read_env()
    if cmd == 'preflight':
        preflight(env, True)
    elif cmd == 'dry-run':
        cmd_dry_run(env)
    elif cmd == 'cutover':
        cmd_cutover(env, opt('--mongo-bind', '127.0.0.1', ('127.0.0.1', '0.0.0.0')),
                    opt('--api-bind', 'keep', ('127.0.0.1', 'keep')))
    elif cmd == 'rollback' and rest:
        do_rollback(Path(rest[0]))
    else:
        print(__doc__)
        sys.exit(2)


if __name__ == '__main__':
    main()
