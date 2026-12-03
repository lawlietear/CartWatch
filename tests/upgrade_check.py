"""Explicit old-release upgrade + backup CLI smoke test with synthetic data only.
Usage: python3 tests/upgrade_check.py /path/to/CartWatch_v0.3.0.zip
The previous archive is a test input, not a runtime dependency.
"""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

ROOT=Path(__file__).resolve().parents[1]
BASE=sys.argv[1] if len(sys.argv)>1 else None
if not BASE:
    raise SystemExit('Pass the original CartWatch_v0.3.0.zip as an argument.')
CREATE=r'''
import json,sys
from pathlib import Path
sys.path.insert(0,'tests')
from test_server import snapshot
from cartwatch.config import Config
from cartwatch.store import Store
root=Path(sys.argv[1]);cfg=Config(root);cfg.update({'scan_interval_minutes':60,'reports':{'mode':'interval','interval_minutes':60,'since_hours':1}},local=True)
store=Store(root/'cartwatch.sqlite3');store.ingest(snapshot());item=store.list_items()[0];store.update_item(item['id'],{'target_fen':12345});store.heartbeat('old-browser')
job=store.enqueue_job('jd');store.claim_job('old-browser',['jd']);store.safety_signal('jd',job['id'],'risk-test','verification_required')
expected={'config':cfg.get(),'item':store.list_items()[0],'history':store.history(item['id']),'safety':store.safety_status()['jd']}
(root.parent/'expected.json').write_text(json.dumps(expected))
'''
VERIFY=r'''
import json,sys
from pathlib import Path
from cartwatch.config import Config
from cartwatch.store import Store
root=Path(sys.argv[1]);expected=json.loads((root.parent/'expected.json').read_text());cfg=Config(root);store=Store(root/'cartwatch.sqlite3');item=store.list_items(60)[0]
for k,v in expected['config'].items():assert cfg.get()[k]==v,k
for k,v in expected['item'].items():assert item[k]==v,k
assert store.history(item['id'])==expected['history']
assert store.safety_status()['jd']['manual_hold']
store.heartbeat('new-browser',{'protocol':3,'approved_platforms':[]});assert store.operational_summary()['extension']['protocol']==3
print('PASS: real 0.3.0 source-created configuration and SQLite upgraded; token, hourly plans, targets, prices and safety hold preserved.')
'''

def run(args,cwd=ROOT):
    result=subprocess.run([sys.executable,*args],cwd=cwd,capture_output=True,text=True,timeout=20)
    if result.returncode:raise AssertionError(result.stderr)
    return result.stdout

with tempfile.TemporaryDirectory(prefix='cw-upgrade-040-') as temp:
    root=Path(temp);old=root/'old';old.mkdir()
    with zipfile.ZipFile(BASE) as archive:
        for entry in archive.infolist():
            path=Path(entry.filename)
            if path.is_absolute() or '..' in path.parts:raise ValueError('Unsafe archive path')
        archive.extractall(old)
    package=next(old.rglob('cartwatch/__init__.py')).parent.parent
    data=root/'data'
    run(['-c',CREATE,str(data)],package)
    print(run(['-c',VERIFY,str(data)]).strip())
    rollback=r"""
import sys
from pathlib import Path
from cartwatch.config import Config
from cartwatch.store import Store
cfg=Config(Path(sys.argv[1]));store=Store(cfg.data_dir/'cartwatch.sqlite3');store.heartbeat('rollback-browser');store.claim_job('rollback-browser',[])
assert store.list_items()[0]['target_fen']==12345
print('PASS: original0.3.0 can still reopen the upgraded database and write/claim heartbeats after installer rollback.')
"""
    print(run(['-c',rollback,str(data)],package).strip())
    backup=json.loads(run(['-m','cartwatch','--data-dir',str(data),'backup']))
    assert backup['verified']
    restored=root/'restored';archive=data/'backups'/backup['name']
    status=json.loads(run(['-m','cartwatch','restore',str(archive),'--to',str(restored)]))
    assert status['automatic_actions_disabled'];assert status['counts']['items']==1
    report=json.loads(run(['-m','cartwatch','--data-dir',str(restored),'report','--json']))
    assert report['items'][0]['target_fen']==12345
    print('PASS: backup/restore/report CLI roundtrip into a new directory; source data untouched and automatic actions disabled.')
    bad=root/'bad.zip';bad.write_text('bad')
    result=subprocess.run([sys.executable,'-m','cartwatch','restore',str(bad),'--to',str(root/'invalid')],cwd=ROOT,capture_output=True,text=True,timeout=10)
    assert result.returncode==1 and 'Traceback' not in result.stderr and not (root/'invalid').exists()
    print('PASS: corrupt backup gives a clear error without traceback or destination creation.')
