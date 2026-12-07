import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
import unittest
from unittest.mock import patch
import test_server as fixtures
from test_server import snapshot
from cartwatch.store import _iso


class OperationsHTTP(unittest.TestCase):
    setUp = fixtures.HttpIntegration.setUp
    request = fixtures.HttpIntegration.request
    roundtrip = fixtures.HttpIntegration.roundtrip

    def tearDown(self):
        self.scheduler.stop()
        fixtures.HttpIntegration.tearDown(self)

    def test_health_and_maintenance_are_authenticated(self):
        for path in ('/api/v1/health','/api/v1/maintenance'):
            self.assertEqual(self.request(path,auth=False)[0],401)
            self.assertEqual(self.request(path)[0],200)

    def test_new_mutations_require_auth_and_post(self):
        for path in ('/api/v1/backups/run','/api/v1/notifications/test'):
            self.assertEqual(self.request(path,'POST',{},auth=False)[0],401)
            self.assertEqual(self.request(path,'PATCH',{})[0],404)
            self.assertEqual(self.request(path)[0],404)

    def test_heartbeat_carries_approved_platforms_to_dashboard(self):
        self.request('/api/v1/jobs/claim','POST',{'worker_id':'health','protocol':3,'platforms':['jd']})
        status,data,_=self.request('/api/v1/state');self.assertEqual(status,200)
        self.assertTrue(data['health']['platforms']['jd']['accepted'])
        self.assertFalse(data['health']['platforms']['taobao']['accepted'])
        self.assertNotIn(self.cfg.get()['token'],json.dumps(data))
        self.assertEqual(data['health']['platforms']['taobao']['label'],'等待插件启用')
        extension_id = 'a' * 32
        for setup, label in [('login','需要确认登录'), ('check','需要验收采集规则'), ('review','需要核对采集样本')]:
            worker = {'worker_id':'health','protocol':3,'platforms':['taobao'],
                      'platform_setup':{'jd':setup},'extension_id':extension_id}
            self.assertEqual(self.request('/api/v1/jobs/claim','POST',worker)[0],200)
            health = self.request('/api/v1/state')[1]['health']
            self.assertEqual(health['extension']['extension_id'],extension_id)
            self.assertEqual((health['platforms']['jd']['setup'],health['platforms']['jd']['label']),(setup,label))

    def test_hourly_freshness_api(self):
        self.roundtrip(snapshot());self.cfg.update({'scan_interval_minutes':60})
        status,data,_=self.request('/api/v1/state')
        self.assertEqual(data['health']['freshness_minutes'],95)
        self.assertEqual(data['items'][0]['stale_after_minutes'],95)

    def test_jd_verification_hold_survives_partial_result_and_duplicate_delivery(self):
        task=self.request('/api/v1/scan','POST',{'platform':'jd'})[1]['job']
        worker='verification-fixture'
        claimed=self.request('/api/v1/jobs/claim','POST',{'worker_id':worker,'protocol':3,'platforms':['jd']})[1]['job']
        self.assertEqual(task['id'],claimed['id'])
        partial=snapshot()
        row=partial['items'][0]
        partial.update(status='partial',coverage='partial',expected_count=216,
                       items=[{**row,'product_id':str(n),'sku_id':str(n),'url':f'https://item.jd.com/{n}.html'}
                              for n in range(100001,100026)])
        signal={'job_id':task['id'],'event_id':partial['run_id'],'worker_id':worker,'status':'verification_required'}
        self.assertEqual(self.request('/api/v1/safety/jd/signal','POST',signal)[0],200)
        for _ in range(2):
            status,data,_=self.request('/api/v1/jobs/'+task['id']+'/result','POST',partial)
            self.assertEqual((status,data['coverage'],data['accepted']),(200,'partial',25))
        items=self.store.list_items()
        self.assertEqual(len(items),25)
        self.assertTrue(all(len(self.store.history(item['id']))==1 for item in items))
        self.assertTrue(self.store.safety_status()['jd']['manual_hold'])
        self.assertEqual(self.request('/api/v1/scan','POST',{'platform':'jd'})[0],429)
        self.assertEqual(self.request('/api/v1/safety/jd/resume','POST',{})[0],200)
        self.assertFalse(self.store.safety_status()['jd']['manual_hold'])

    def test_backup_request_produces_verified_archive(self):
        status,data,_=self.request('/api/v1/backups/run','POST',{})
        self.assertEqual(status,202);self.assertTrue(data['queued'])
        self.scheduler.maintenance_thread.join(5)
        status,data,_=self.request('/api/v1/maintenance')
        self.assertFalse(data['running']);self.assertTrue(data['last_backup']['verified'])
        self.assertTrue((self.cfg.data_dir/'backups'/data['last_backup']['name']).is_file())

    def test_backup_concurrent_request_returns_conflict(self):
        self.scheduler.maintenance_lock.acquire()
        try:self.assertEqual(self.request('/api/v1/backups/run','POST',{})[0],409)
        finally:self.scheduler.maintenance_lock.release()

    def test_notification_outcome_is_visible_not_claimed_delivered(self):
        with patch('cartwatch.runtime.notify_macos',return_value={'status':'failed','detail':'测试失败'}):
            status,data,_=self.request('/api/v1/notifications/test','POST',{})
        self.assertEqual(status,200);self.assertEqual(data['status'],'failed')
        state=self.request('/api/v1/state')[1]
        self.assertEqual(state['notices']['last_test']['status'],'failed')

    def test_settings_update_retains_existing_schedule_and_token(self):
        token=self.cfg.get()['token'];before=self.cfg.public()
        status,data,_=self.request('/api/v1/config','PATCH',{'maintenance':{'backup_keep':3},'notifications':{'enabled':False}})
        self.assertEqual(status,200);self.assertEqual(data['maintenance']['backup_keep'],3)
        self.assertEqual(data['reports'],before['reports']);self.assertEqual(self.cfg.get()['token'],token)
        self.assertEqual(self.request('/api/v1/config','PATCH',{'maintenance':{'backup_keep':0}})[0],400)

    def test_http_expired_taobao_lease_allows_manual_recovery_but_keeps_auto_deadline(self):
        now=[datetime(2026,11,14,12,tzinfo=timezone.utc)]
        with patch('cartwatch.store._utcnow',side_effect=lambda:now[0]):
            status,queued,_=self.request('/api/v1/scan','POST',{'platform':'taobao'})
            self.assertEqual(status,200)
            expired=queued['job']
            status,claim,_=self.request('/api/v1/jobs/claim','POST',{'worker_id':'taobao-worker-one','protocol':3,'platforms':['taobao']})
            self.assertEqual(status,200);self.assertEqual(claim['job']['id'],expired['id'])

            now[0]+=timedelta(seconds=181)
            guard=self.request('/api/v1/safety')[1]['taobao']
            self.assertFalse(guard['can_scan'])
            self.assertTrue(guard['can_scan_manually'])
            automatic_deadline=guard['next_allowed_at']
            deadline=datetime.fromisoformat(automatic_deadline.replace('Z','+00:00'))
            self.assertAlmostEqual((deadline-now[0]).total_seconds(),1800)
            status,check,_=self.request('/api/v1/scan','POST',{'platform':'taobao','mode':'check'})
            self.assertEqual(status,200);self.assertEqual(check['job']['reason'],'check')
            with self.assertRaises(ValueError):self.store.enqueue_job('taobao','scheduled')

            status,manual,_=self.request('/api/v1/scan','POST',{'platform':'taobao'})
            self.assertEqual(status,200);self.assertNotEqual(manual['job']['id'],expired['id'])
            self.assertEqual(manual['job']['reason'],'manual')
            status,manual_claim,_=self.request('/api/v1/jobs/claim','POST',{
                'worker_id':'taobao-worker-two','protocol':3,'platforms':['taobao']})
            self.assertEqual(status,200);self.assertEqual(manual_claim['job']['id'],manual['job']['id'])
            self.assertGreater(datetime.fromisoformat(manual_claim['job']['lease_until'].replace('Z','+00:00')),now[0])

            old_payload=snapshot();old_payload.update(platform='taobao',source_url='https://cart.taobao.com/cart.htm',captured_at=_iso(now[0]))
            old_payload['items'][0]['url']='https://item.taobao.com/item.htm?id=100001'
            self.assertEqual(self.request(f"/api/v1/jobs/{expired['id']}/result",'POST',old_payload)[0],400)

            fresh_payload=snapshot();fresh_payload.update(platform='taobao',source_url='https://cart.taobao.com/cart.htm',captured_at=_iso(now[0]))
            fresh_payload['items'][0]['url']='https://item.taobao.com/item.htm?id=100001'
            status,result,_=self.request(f"/api/v1/jobs/{manual['job']['id']}/result",'POST',fresh_payload)
            self.assertEqual(status,200);self.assertEqual(result['accepted'],1)
            after=self.request('/api/v1/safety')[1]['taobao']
            self.assertEqual(after['next_allowed_at'],automatic_deadline)
            self.assertFalse(after['can_scan'])
            self.assertTrue(after['can_scan_manually'])
            self.assertEqual(self.request('/api/v1/scan','POST',{'platform':'taobao','mode':'check'})[0],200)
            with self.assertRaises(ValueError):self.store.enqueue_job('taobao','scheduled')


    def test_browser_session_requires_exact_origin_and_cannot_call_worker_routes(self):
        origin=f'http://127.0.0.1:{self.port}'
        token=self.cfg.get()['token']
        self.assertEqual(self.request('/api/v1/session','POST',{},auth=False,extra={'Origin':origin})[0],401)
        self.assertEqual(self.request('/api/v1/session','POST',{})[0],403)
        self.assertEqual(self.request('/api/v1/session','POST',{},extra={'Origin':'http://localhost:1'})[0],403)
        status,data,_=self.request('/api/v1/session','POST',{},extra={'Origin':origin})
        self.assertEqual(status,200)
        session=data['session']
        self.assertTrue(re.fullmatch(r'\d{10}\.[a-f0-9]{32}\.[a-f0-9]{64}',session))

        session_headers={'Authorization':'Session '+session,'Origin':origin}
        status,state,_=self.request('/api/v1/state',auth=False,extra=session_headers)
        self.assertEqual(status,200)
        self.assertFalse(token in json.dumps(state),'state must not echo the pairing credential')
        self.assertEqual(self.request('/api/v1/config',auth=False,extra=session_headers)[0],200)
        self.assertEqual(self.request('/api/v1/session','POST',{},auth=False,extra=session_headers)[0],401)
        self.assertEqual(self.request('/api/v1/jobs/claim','POST',{'worker_id':'session-only','protocol':3,'platforms':['taobao']},auth=False,extra=session_headers)[0],401)
        self.assertEqual(self.request('/api/v1/jobs/not-a-job/diagnostics','POST',{},auth=False,extra=session_headers)[0],401)
        self.assertEqual(self.request('/api/v1/safety/taobao/signal','POST',{},auth=False,extra=session_headers)[0],401)

        expiry=int(session.split('.')[0])
        tampered=session[:-1]+('0' if session[-1]!='0' else '1')
        with patch('cartwatch.server.time.time',return_value=expiry+1):
            self.assertEqual(self.request('/api/v1/state',auth=False,extra=session_headers)[0],401)
        self.assertEqual(self.request('/api/v1/state',auth=False,extra={'Authorization':'Session '+tampered,'Origin':origin})[0],401)
        self.assertEqual(self.request('/api/v1/state',auth=False,extra={'Authorization':'Session '+session,'Origin':'http://localhost:'+str(self.port)})[0],401)
        self.assertEqual(self.request('/api/v1/state',auth=False,extra={'Authorization':'Session '+session,'Origin':'https://foreign.example'})[0],403)
        self.assertEqual(self.request('/api/v1/session','POST',{'unexpected':True},extra={'Origin':origin})[0],400)

    def test_taobao_diagnostics_feed_one_partial_problem_log_entry(self):
        worker='diagnostics-worker'
        job=self.store.enqueue_job('taobao',reason='manual')
        status,claim,_=self.request('/api/v1/jobs/claim','POST',{'worker_id':worker,'protocol':3,'platforms':['taobao']})
        self.assertEqual(status,200)
        self.assertEqual(claim['job']['id'],job['id'])
        self.assertTrue(claim['job_diagnostics'])

        def sample(phase,elapsed,rows=28,verified=18):
            return {'phase':phase,'elapsed_ms':elapsed,'visibility':'hidden','rows':rows,'expected':265,
                    'verified':verified,'unavailable':8,'scroller':'list','position':'bottom','loading':True,
                    'scroll_top':1040,'scroll_max':1040,'async_requests':0}
        endpoint=f"/api/v1/jobs/{job['id']}/diagnostics"
        first=sample('first_sample',1200)
        waiting=sample('waiting_more',120000)
        self.assertEqual(self.request(endpoint,'POST',{'worker_id':worker,'sample':first})[0],200)
        self.assertEqual(self.request(endpoint,'POST',{'worker_id':worker,'sample':waiting})[0],200)
        older=sample('waiting_more',90000,rows=12,verified=8)
        self.assertEqual(self.request(endpoint,'POST',{'worker_id':worker,'sample':older})[0],200)
        invalid={**sample('deadline',150000),'raw_html':'<div>private</div>'}
        self.assertEqual(self.request(endpoint,'POST',{'worker_id':worker,'sample':invalid})[0],400)
        invalid_metrics=sample('deadline',150000);invalid_metrics['scroll_top']='1040'
        self.assertEqual(self.request(endpoint,'POST',{'worker_id':worker,'sample':invalid_metrics})[0],400)
        self.assertEqual(self.request(endpoint,'POST',{'worker_id':'another-worker','sample':first})[0],400)

        payload=snapshot(3950)
        payload.update(platform='taobao',source_url='https://cart.taobao.com/cart.htm',status='partial',coverage='unknown',expected_count=None,
                       errors=['只加载首批的合成诊断样本'])
        payload['items'][0].update(product_id='456',sku_id='456',url='https://item.taobao.com/item.htm?id=456')
        status,result,_=self.request(f"/api/v1/jobs/{job['id']}/result",'POST',payload)
        self.assertEqual(status,200);self.assertEqual(result['accepted'],1)

        problem_state=self.request('/api/v1/state')[1]
        matches=[entry for entry in problem_state['problem_log'] if entry['job_id']==job['id']]
        self.assertEqual(len(matches),1)
        problem=matches[0]
        self.assertEqual((problem['platform'],problem['reason'],problem['outcome']),('taobao','manual','partial'))
        self.assertEqual(problem['coverage'],'unknown');self.assertEqual(problem['verified'],1)
        self.assertEqual([entry['phase'] for entry in problem['samples']],['first_sample','waiting_more'])
        self.assertEqual(problem['samples'][1]['elapsed_ms'],120000)
        self.assertEqual(problem['samples'][1]['rows'],28)
        self.assertEqual(problem['samples'][1]['scroll_top'],1040)
        self.assertNotIn('private',json.dumps(problem))
        self.assertEqual(len([entry for entry in self.request('/api/v1/state')[1]['problem_log'] if entry['job_id']==job['id']]),1)

        check=self.store.enqueue_job('jd',reason='check')
        status,check_claim,_=self.request('/api/v1/jobs/claim','POST',{'worker_id':'check-worker','protocol':3,'platforms':[],'check_job_id':check['id']})
        self.assertEqual(status,200);self.assertEqual(check_claim['job']['id'],check['id'])
        check_payload=snapshot();check_payload.update(status='partial',coverage='unknown')
        self.assertEqual(self.request(f"/api/v1/jobs/{check['id']}/result",'POST',check_payload)[0],200)
        check_log=self.request('/api/v1/state')[1]['problem_log']
        self.assertFalse(any(entry['job_id']==check['id'] for entry in check_log),'completed check previews are excluded from issue history')

    def test_problem_log_distinguishes_unclaimed_and_expired_leases(self):
        pending=self.store.enqueue_job('jd',reason='manual')
        running=self.store.enqueue_job('taobao',reason='manual')
        worker='expired-worker'
        status,claim,_=self.request('/api/v1/jobs/claim','POST',{'worker_id':worker,'protocol':3,'platforms':['taobao']})
        self.assertEqual(status,200);self.assertEqual(claim['job']['id'],running['id'])
        past=_iso(datetime.now(timezone.utc)-timedelta(seconds=1))
        with self.store._connection(write=True) as conn:
            conn.execute('UPDATE jobs SET expires_at=? WHERE id=?',(past,pending['id']))
            conn.execute('UPDATE jobs SET lease_until=? WHERE id=?',(past,running['id']))
        state=self.request('/api/v1/state')[1]
        outcomes={entry['job_id']:entry['outcome'] for entry in state['problem_log']}
        self.assertEqual(outcomes[pending['id']],'unclaimed')
        self.assertEqual(outcomes[running['id']],'lease_expired')


if __name__ == '__main__':unittest.main()
