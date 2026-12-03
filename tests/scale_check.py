"""Optional local-only scale check. No platform traffic or personal data."""
import json,sys,tempfile,time,uuid
from pathlib import Path
from datetime import datetime,timedelta,timezone
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from cartwatch.store import Store
from cartwatch.agent import agent_view
now=datetime.now(timezone.utc)-timedelta(seconds=10)
with tempfile.TemporaryDirectory() as temp:
 s=Store(Path(temp)/'scale.sqlite3');started=time.perf_counter()
 for hour in range(24):
  rows=[]
  for i in range(1000):
   price=10000+i-hour
   rows.append({'product_id':str(100000+i),'sku_id':str(100000+i),'spec_text':'测试规格','title':f'合成样本{i}', 'shop':'测试店', 'url':f'https://item.jd.com/{100000+i}.html', 'quantity':1,'price_fen':price,'price_kind':'cart_display','price_text':f'¥{price/100:.2f}','promotion_text':'','region_key':'test','confidence':'high'})
  result=s.ingest({'schema_version':1,'run_id':str(uuid.uuid4()),'platform':'jd','account_key':'synthetic','captured_at':(now-timedelta(hours=23-hour)).isoformat(),'source_url':'https://cart.jd.com/cart_index','status':'ok','coverage':'complete','expected_count':1000,'errors':[],'items':rows})
  assert result['accepted']==1000
 ingest=time.perf_counter()-started
 start=time.perf_counter();report=s.build_report(24,expected_interval_minutes=60);duration=time.perf_counter()-start
 assert len(report['trends'])==1000 and all(t['sample_count']==24 and t['change_fen']==-23 for t in report['trends'])
 start=time.perf_counter();trend=s.trend(report['items'][0]['id'],hours=24,expected_interval_minutes=60);one=time.perf_counter()-start
 assert sum(b['sample_count'] for b in trend['buckets'])==24
 view=agent_view(report)
 print(json.dumps({'synthetic_items':1000,'observations':24000,'ingest_seconds':round(ingest,3),'report_seconds':round(duration,3),'single_trend_seconds':round(one,4),'correctness':'All 1000 trends have 24 samples and -23 fen net change; bucket counts conserved.','note':'Temporary local synthetic data only; no website load test; timings are environment-specific.'},ensure_ascii=False,indent=2))
