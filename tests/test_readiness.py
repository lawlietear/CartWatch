"""0.4.0 freshness, health, fault notices and recoverable backup regression."""
import copy
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import uuid
import zipfile

from cartwatch.config import Config, DEFAULTS, atomic_json
from cartwatch.store import Store
from cartwatch.trends import freshness_seconds, is_stale
from cartwatch.runtime import Runtime, health_snapshot, notify_macos
from cartwatch.maintenance import Maintenance, restore_backup, verify_backup, process_lock
from cartwatch.scheduler import Scheduler
from test_server import snapshot


class ReadinessTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.cfg = Config(self.root / 'data')
        self.cfg.update({'notifications': {'notify_macos': False}}, local=True)
        self.store = Store(self.cfg.data_dir / 'cartwatch.sqlite3', collection_limits={'min_gap_seconds': 0, 'global_gap_seconds': 0, 'daily_limit': 10000})
        self.now = datetime.now(timezone.utc)

    def tearDown(self):
        self.tmp.cleanup()

    def seed(self, age=0):
        t = self.now - timedelta(minutes=age)
        data = snapshot(); data['captured_at'] = t.isoformat()
        with patch('cartwatch.store._utcnow', return_value=t):
            self.store.ingest(data)
        return self.store.list_items()[0]

    def health(self, now=None, agent=None):
        return health_snapshot(self.store, self.cfg.get(), agent or {'status':'not_run'}, {}, {}, self.now.isoformat(), now or self.now)

    def connected(self, platforms=None):
        with patch('cartwatch.store._utcnow', return_value=self.now):
            self.store.heartbeat('test', {'protocol':3,'approved_platforms':platforms if platforms is not None else ['jd','taobao']})

    def test_shared_freshness_boundary(self):
        self.assertEqual(freshness_seconds(60), 5700)
        self.assertFalse(is_stale((self.now-timedelta(minutes=95)).isoformat(),self.now,60))
        self.assertTrue(is_stale((self.now-timedelta(minutes=95,seconds=1)).isoformat(),self.now,60))

    def test_freshness_invalid_and_future_times(self):
        self.assertTrue(is_stale('not-time',self.now,60))
        self.assertTrue(is_stale(None,self.now,60))
        self.assertTrue(is_stale((self.now+timedelta(hours=2)).isoformat(),self.now,60))
        for v in (True,0,14,1441,'60'):
            with self.assertRaises(ValueError): freshness_seconds(v)

    def test_hourly_list_report_and_trend_agree(self):
        item=self.seed(120)
        with patch('cartwatch.store._utcnow',return_value=self.now):
            self.assertTrue(self.store.list_items(60)[0]['stale'])
            report=self.store.build_report(1,expected_interval_minutes=60)
            self.assertEqual(report['summary']['stale_items'],1)
            self.assertTrue(report['trends'][0]['end_sample_stale'])
            self.assertEqual(report['collection']['stale_after_minutes'],95)
            self.assertIsNone(report['trends'][0]['change_fen'])
            self.assertFalse(self.store.list_items(120)[0]['stale'])

    def test_old_config_gets_additive_defaults(self):
        original=self.cfg.get(); token=original['token']
        for key in ('notifications','maintenance'): original.pop(key)
        atomic_json(self.cfg.path,original)
        newer=Config(self.cfg.data_dir)
        self.assertEqual(newer.get()['token'],token)
        self.assertEqual(newer.get()['maintenance']['backup_keep'],7)
        self.assertNotIn('token',newer.public())

    def test_new_settings_reject_invalid_values(self):
        for changes in ({'maintenance':{'backup_keep':True}}, {'maintenance':{'backup_keep':0}}, {'maintenance':{'report_keep_days':0}}, {'maintenance':{'report_max_count':23}}, {'notifications':{'enabled':'yes'}}, {'maintenance':{'unknown':True}}):
            with self.assertRaises(ValueError): self.cfg.update(changes)

    def test_old_two_column_heartbeat_migrates(self):
        path=self.root/'old.db';c=sqlite3.connect(path)
        c.execute('CREATE TABLE heartbeats(worker_id TEXT PRIMARY KEY,last_seen TEXT NOT NULL)')
        c.execute('INSERT INTO heartbeats VALUES (?,?)',('old',self.now.isoformat()));c.commit();c.close()
        upgraded=Store(path)
        upgraded.heartbeat('new',{'protocol':3,'approved_platforms':['jd']})
        upgraded.claim_job('new',[])
        self.assertEqual(upgraded.operational_summary()['extension']['approved_platforms'],['jd'])

    def test_legacy_heartbeat_insert_remains_valid_after_upgrade(self):
        self.store.heartbeat('new',{'protocol':3,'approved_platforms':['jd']})
        with self.store._connection(write=True) as conn:
            conn.execute('INSERT INTO heartbeats VALUES (?,?)',('legacy',self.now.isoformat()))
            self.assertEqual(len(conn.execute('PRAGMA table_info(heartbeats)').fetchall()),2)
        self.assertTrue(self.store.extension_last_seen())

    def test_metadata_rejects_unknown_platforms(self):
        for value in ('jd',['evil'],['jd']*4):
            with self.assertRaises(ValueError):self.store.heartbeat('x',{'approved_platforms':value})

    def test_health_no_data_is_not_ready(self):
        health=self.health()
        self.assertFalse(health['ready_for_observation'])
        self.assertEqual(health['platforms']['jd']['label'],'等待插件连接')
        self.assertEqual(health['issues'],[])

    def test_acceptance_is_unknown_when_plugin_offline(self):
        self.connected()
        health=self.health(self.now+timedelta(minutes=11))
        self.assertIsNone(health['platforms']['jd']['accepted'])
        self.assertIn('extension_offline',[x['key'] for x in health['issues']])

    def test_unaccepted_platform_visible(self):
        self.connected([])
        health=self.health()
        self.assertFalse(health['platforms']['jd']['accepted'])
        self.assertEqual(health['platforms']['jd']['label'],'等待插件启用')
        self.assertNotIn('jd_acceptance',[x['key'] for x in health['issues']])
        self.assertFalse(health['ready_for_observation'])

    def test_only_long_stale_focus_items_raise_an_alarm(self):
        self.cfg.update({'scan_interval_minutes':60})
        item=self.seed(120)
        self.connected()
        self.assertEqual(self.health()['platforms']['jd']['stale_watched'],1)
        for fields in ({'priority':True},{'priority':False,'target_fen':12000}):
            self.store.update_item(item['id'],fields)
            self.assertEqual(self.health()['issues'],[])
            health=self.health(self.now+timedelta(minutes=6))
            self.assertEqual([i['key'] for i in health['issues']],['jd_focus_stale'])
            self.assertIn('125 分钟',health['issues'][0]['detail'])
        self.store.update_item(item['id'],{'target_fen':None})
        self.assertEqual(self.health(self.now+timedelta(minutes=6))['issues'],[])

    def test_disabled_collection_does_not_emit_missed_sample_alarm(self):
        self.cfg.update({'scan_interval_minutes':60,'scan_enabled':False})
        item=self.seed(150)
        self.store.update_item(item['id'],{'priority':True})
        self.connected()
        self.assertNotIn('jd_focus_stale',[x['key'] for x in self.health()['issues']])
        self.assertTrue(self.store.list_items(60)[0]['stale'])

    def test_brief_heartbeat_gap_does_not_reopen_focus_alarm(self):
        self.cfg.update({'scan_interval_minutes':60,'notifications':{'notify_macos':True}})
        item=self.seed(150)
        self.store.update_item(item['id'],{'priority':True})
        self.connected()
        runtime=Runtime(self.cfg)
        offline=self.now+timedelta(minutes=10,seconds=1)
        online=offline+timedelta(seconds=15)
        with patch('cartwatch.runtime.notify_macos',return_value={'status':'requested'}) as notify:
            runtime.reconcile(self.health()['issues'],self.now)
            self.assertEqual([x['key'] for x in self.health(offline)['issues']],
                             ['extension_offline','jd_focus_stale'])
            runtime.reconcile(self.health(offline)['issues'],offline)
            with patch('cartwatch.store._utcnow',return_value=online):
                self.store.heartbeat('test',{'protocol':3,'approved_platforms':['jd','taobao']})
            Runtime(self.cfg).reconcile(self.health(online)['issues'],online)
            self.assertEqual(notify.call_count,1)

    def test_notice_thresholds_follow_state_across_restart(self):
        self.cfg.update({'notifications':{'notify_macos':True}})
        start=self.now
        offline={'key':'extension_offline','title':'插件离线','detail':'等待心跳'}
        failed={'key':'jd_failed','title':'采集未完成','detail':'请核查'}
        with patch('cartwatch.runtime.notify_macos',return_value={'status':'requested'}) as notify:
            runtime=Runtime(self.cfg)
            runtime.reconcile([offline,failed],start)
            runtime.reconcile([offline,failed],start+timedelta(seconds=60))
            runtime.reconcile([offline,failed],start+timedelta(seconds=119))
            notify.assert_not_called()
            runtime=Runtime(self.cfg)
            runtime.reconcile([offline,failed],start+timedelta(minutes=2))
            self.assertEqual(notify.call_count,1)
            runtime.reconcile([offline,failed],start+timedelta(minutes=3))
            runtime.reconcile([offline,failed],start+timedelta(minutes=4))
            runtime.reconcile([offline,failed],start+timedelta(minutes=5))
            self.assertEqual(notify.call_count,2)
            runtime.reconcile([failed],start+timedelta(minutes=6))
            runtime.reconcile([offline,failed],start+timedelta(minutes=6,seconds=15))
            self.assertEqual(notify.call_count,2)
            runtime.reconcile([failed],start+timedelta(minutes=7))
            runtime.reconcile([failed],start+timedelta(minutes=8))
            runtime.reconcile([failed],start+timedelta(minutes=9))
            self.assertEqual(notify.call_count,3)
            self.assertIn('已解除',notify.call_args.args[1])

    def test_missed_notice_checks_restart_grace_without_losing_history(self):
        self.cfg.update({'notifications':{'notify_macos':True}})
        offline={'key':'extension_offline','title':'插件离线','detail':'等待心跳'}
        with patch('cartwatch.runtime.notify_macos',return_value={'status':'requested'}) as notify:
            runtime=Runtime(self.cfg)
            earlier={'key':'backup_failed','title':'备份失败','detail':'需检查'}
            runtime.reconcile([earlier,offline],self.now)
            self.assertEqual(notify.call_count,1)
            later=self.now+timedelta(hours=1)
            runtime=Runtime(self.cfg)
            runtime.reconcile([earlier,offline],later)
            self.assertEqual(notify.call_count,1)
            runtime.reconcile([earlier,offline],later+timedelta(minutes=1))
            runtime.reconcile([earlier,offline],later+timedelta(minutes=2))
            self.assertEqual(notify.call_count,2)
            self.assertEqual([e['key'] for e in runtime.public()['events']],['extension_offline','backup_failed'])

    def test_task_expiring_unclaimed_during_disconnect_stays_in_history_after_reconnect(self):
        self.connected()
        with patch('cartwatch.store._utcnow',return_value=self.now):
            self.store.enqueue_job('jd',reason='scheduled')
        later=self.now+timedelta(minutes=16)
        with patch('cartwatch.store._utcnow',return_value=later):
            self.assertEqual([i['key'] for i in self.health(later)['issues']],['extension_offline'])
            self.store.heartbeat('test',{'protocol':3,'approved_platforms':['jd','taobao']})
            self.assertEqual(self.health(later)['issues'],[])
            self.assertEqual(self.store.problem_log()[0]['outcome'],'unclaimed')

    def test_task_expiring_after_claim_still_raises_failure_alarm(self):
        self.connected()
        with patch('cartwatch.store._utcnow',return_value=self.now):
            task=self.store.enqueue_job('jd',reason='scheduled')
            self.assertEqual(self.store.claim_job('test',['jd'])['id'],task['id'])
        later=self.now+timedelta(minutes=4)
        with patch('cartwatch.store._utcnow',return_value=later):
            self.assertEqual([i['key'] for i in self.health(later)['issues']],['jd_failed'])

    def test_upgrading_discards_legacy_page_alerts_without_notification(self):
        previous={'active':{key:{'key':key,'title':key,'detail':'旧状态'}
                            for key in ('jd_acceptance','taobao_stale')},'events':[]}
        atomic_json(self.cfg.data_dir/'runtime-state.json',previous)
        with patch('cartwatch.runtime.notify_macos') as notify:
            Runtime(self.cfg).reconcile([])
            notify.assert_not_called()
        self.assertEqual(Runtime(self.cfg).public()['active'],{})
        self.assertEqual(Runtime(self.cfg).public()['events'],[])

    def test_only_a_real_scan_outcome_updates_failure_alarm(self):
        self.connected()
        with patch('cartwatch.store._utcnow',return_value=self.now):
            check=self.store.enqueue_job('jd','check')
            self.assertEqual(self.store.claim_job('test',check_job_id=check['id'])['id'],check['id'])
            payload=snapshot()
            payload.update(captured_at=self.now.isoformat(),status='failed',items=[])
            self.store.finish_job(check['id'],payload)
        self.assertEqual(self.health()['issues'],[])
        with patch('cartwatch.store._utcnow',return_value=self.now):
            payload['run_id']=str(uuid.uuid4())
            self.store.ingest(payload)
            self.store.enqueue_job('jd')
        self.assertEqual([i['key'] for i in self.health()['issues']],['jd_failed'])
        with patch('cartwatch.store._utcnow',return_value=self.now+timedelta(seconds=1)):
            payload=snapshot()
            payload['captured_at']=(self.now+timedelta(seconds=1)).isoformat()
            self.store.ingest(payload)
        self.assertEqual(self.health(self.now+timedelta(seconds=1))['issues'],[])

    def test_safety_hold_overrides_recent_scan(self):
        self.seed();self.connected()
        job=self.store.enqueue_job('jd');self.store.claim_job('test',['jd'])
        self.store.safety_signal('jd',job['id'],'risk','verification_required')
        health=self.health()
        self.assertEqual(health['platforms']['jd']['label'],'已保护性暂停')
        self.assertIn('jd_hold',[x['key'] for x in health['issues']])

    def test_failed_agent_report_uses_local_health_alarm(self):
        health=self.health(agent={'status':'failed','error':'model not logged in'})
        self.assertIn('report_failed',[x['key'] for x in health['issues']])

    def test_runtime_dedup_survives_restart_and_records_resolution(self):
        self.cfg.update({'notifications':{'enabled':True,'notify_macos':True}})
        issue={'key':'test','title':'测试','detail':'异常'}
        with patch('cartwatch.runtime.notify_macos',return_value={'status':'requested'}) as notify:
            runtime=Runtime(self.cfg);runtime.reconcile([issue]);runtime.reconcile([issue])
            runtime=Runtime(self.cfg);runtime.reconcile([issue]);self.assertEqual(notify.call_count,1)
            runtime.reconcile([]);runtime.reconcile([]);self.assertEqual(notify.call_count,2)
            self.assertEqual([x['kind'] for x in runtime.public()['events']],['resolved','fault'])

    def test_notification_disabled_keeps_local_events(self):
        runtime=Runtime(self.cfg)
        with patch('cartwatch.runtime.notify_macos') as notify:
            runtime.reconcile([{'key':'one','title':'标题','detail':'说明'}]);notify.assert_not_called()
            self.assertEqual(runtime.public()['events'][0]['notification']['status'],'disabled')

    def test_runtime_events_are_bounded(self):
        runtime=Runtime(self.cfg)
        for i in range(110):
            runtime.reconcile([{'key':str(i),'title':'测试','detail':'说明'}])
        self.assertEqual(len(runtime.public()['events']),200)

    def test_corrupt_notice_state_is_preserved(self):
        (self.cfg.data_dir/'runtime-state.json').write_text('bad')
        runtime=Runtime(self.cfg)
        self.assertEqual(runtime.public()['events'],[])
        self.assertTrue(list(self.cfg.data_dir.glob('runtime-state.corrupt-*.json')))

    def test_macos_notification_uses_argv_not_interpolation(self):
        title='" & do shell script "evil';text='test'
        with patch('cartwatch.runtime.sys.platform','darwin'),patch('cartwatch.runtime.subprocess.run') as run:
            run.return_value.returncode=0
            result=notify_macos(title,text);args=run.call_args.args[0]
            self.assertNotIn(title,args[2]);self.assertEqual(args[-2:], [title,text]);self.assertEqual(result['status'],'requested')

    def test_non_macos_notification_is_not_claimed_delivered(self):
        with patch('cartwatch.runtime.sys.platform','linux'):
            self.assertEqual(notify_macos('test','test')['status'],'unsupported')

    def test_backup_roundtrip_preserves_prices_targets_and_token(self):
        item=self.seed();self.store.update_item(item['id'],{'target_fen':12000})
        maintenance=Maintenance(self.store,self.cfg);b=maintenance.run()
        archive=self.cfg.data_dir/'backups'/b['name'];self.assertTrue(archive.exists())
        self.assertEqual(archive.stat().st_mode & 0o777,0o600)
        destination=self.root/'restored'
        result=restore_backup(archive,destination);restored=Store(destination/'cartwatch.sqlite3')
        self.assertEqual(result['counts']['items'],1)
        self.assertEqual(restored.list_items()[0]['target_fen'],12000)
        c=Config(destination).get();self.assertEqual(c['token'],self.cfg.get()['token'])
        self.assertFalse(c['scan_enabled']);self.assertFalse(c['reports']['enabled']);self.assertFalse(c['agent']['enabled'])
        self.assertEqual(restored.history(item['id']),self.store.history(item['id']))

    def test_restore_keeps_safety_and_expires_pending(self):
        job=self.store.enqueue_job('jd');self.store.claim_job('x',['jd'])
        self.store.safety_signal('jd',job['id'],'risk','verification_required')
        pending=self.store.enqueue_job('taobao')
        b=Maintenance(self.store,self.cfg).run();target=self.root/'restored'
        restore_backup(self.cfg.data_dir/'backups'/b['name'],target)
        restored=Store(target/'cartwatch.sqlite3')
        self.assertTrue(restored.safety_status()['jd']['manual_hold'])
        expired=next(j for j in restored.list_jobs() if j['id']==pending['id'])
        self.assertEqual(expired['status'],'expired')
        self.assertIsNone(expired['finished_at'])
        cfg=Config(target)
        cfg.update({'scan_enabled':True})
        restored.heartbeat('restored',{'protocol':3,'approved_platforms':['taobao']})
        health=Scheduler(restored,cfg).health()
        self.assertNotIn('taobao_failed',[x['key'] for x in health['issues']])

    def test_restore_refuses_existing_directory(self):
        b=Maintenance(self.store,self.cfg).run()
        with self.assertRaises(ValueError):restore_backup(self.cfg.data_dir/'backups'/b['name'],self.cfg.data_dir)

    def test_restore_rejects_traversal_and_duplicate_members(self):
        for names in (['../secret','manifest.json'],['manifest.json','manifest.json']):
            archive=self.root/'bad.zip'
            with zipfile.ZipFile(archive,'w') as z:
                for name in names:z.writestr(name,'{}')
            with self.assertRaises(ValueError):restore_backup(archive,self.root/'invalid')
            self.assertFalse((self.root/'invalid').exists());self.assertFalse((self.root/'secret').exists())

    def test_restore_rejects_tampered_database(self):
        b=Maintenance(self.store,self.cfg).run();source=self.cfg.data_dir/'backups'/b['name'];bad=self.root/'tampered.zip'
        with zipfile.ZipFile(source) as src,zipfile.ZipFile(bad,'w') as dest:
            for name in src.namelist():dest.writestr(name,b'bad' if name=='cartwatch.sqlite3' else src.read(name))
        with self.assertRaises(ValueError):restore_backup(bad,self.root/'invalid')
        self.assertFalse((self.root/'invalid').exists())

    def test_restore_rejects_non_zip_without_creating_destination(self):
        archive=self.root/'bad.zip';archive.write_text('not a zip')
        with self.assertRaisesRegex(ValueError,'备份损坏'):
            restore_backup(archive,self.root/'invalid')
        self.assertFalse((self.root/'invalid').exists())

    def test_restore_rejects_non_object_manifest(self):
        archive=self.root/'bad.zip'
        with zipfile.ZipFile(archive,'w') as z:
            z.writestr('manifest.json','[]');z.writestr('config.json','{}');z.writestr('cartwatch.sqlite3','bad')
        with self.assertRaisesRegex(ValueError,'清单'):
            restore_backup(archive,self.root/'invalid')
        self.assertFalse((self.root/'invalid').exists())

    def test_report_cleanup_ignores_invalid_dates(self):
        reports=self.cfg.data_dir/'reports';reports.mkdir()
        foreign=reports/'20269999T999999Z-abcdef12';foreign.mkdir()
        m=Maintenance(self.store,self.cfg);m.run(self.now)
        self.assertTrue(foreign.exists());self.assertNotIn('error',m.public())

    def test_backup_status_read_during_backup_keeps_attempt_timestamp(self):
        m=Maintenance(self.store,self.cfg);m.run(self.now)
        backup=m._backup
        def reading(now):
            m.public()
            return backup(now)
        later=self.now+timedelta(days=1)
        with patch.object(m,'_backup',side_effect=reading):m.run(later)
        self.assertFalse(m.due(later+timedelta(minutes=1)))

    def test_agent_retry_does_not_send_premature_recovery(self):
        health=self.health(agent={'status':'running','previous_failed':True})
        self.assertIn('report_failed',[x['key'] for x in health['issues']])

    def test_backup_retention_preserves_foreign_files(self):
        self.cfg.update({'maintenance':{'backup_keep':2}})
        m=Maintenance(self.store,self.cfg)
        for i in range(4):m.run(self.now+timedelta(seconds=i))
        folder=self.cfg.data_dir/'backups';(folder/'myfile.zip').write_text('keep')
        m.run(self.now+timedelta(seconds=5))
        self.assertEqual(len(list(folder.glob('backup-*.zip'))),2)
        self.assertTrue((folder/'myfile.zip').exists())

    def test_failed_backup_does_not_remove_old_valid_backup(self):
        m=Maintenance(self.store,self.cfg);b=m.run()
        with patch('cartwatch.maintenance.database_check',side_effect=ValueError('bad data')):
            with self.assertRaises(ValueError):m.run()
        self.assertTrue((self.cfg.data_dir/'backups'/b['name']).exists())
        self.assertEqual(len(list((self.cfg.data_dir/'backups').glob('backup-*.zip'))),1)
        self.assertIn('error',m.public())

    def test_report_retention_preserves_latest_and_foreign(self):
        self.cfg.update({'maintenance':{'report_keep_days':1,'report_max_count':24}})
        reports=self.cfg.data_dir/'reports';reports.mkdir()
        names=[]
        for i in range(28):
            name=(self.now-timedelta(days=2,minutes=i)).strftime('%Y%m%dT%H%M%SZ')+'-'+uuid.uuid4().hex[:8]
            folder=reports/name;folder.mkdir();(folder/'report.json').write_text('{}');names.append(name)
        atomic_json(reports/'latest-status.json',{'report_json':str(reports/names[-1]/'report.json')})
        (reports/'keep-me').mkdir()
        m=Maintenance(self.store,self.cfg);m.run(self.now)
        self.assertTrue((reports/names[-1]).exists());self.assertTrue((reports/'keep-me').exists())
        self.assertEqual(m.public()['last_cleanup']['reports_removed'],27)

    def test_running_report_is_not_pruned(self):
        from cartwatch.agent import _report_lock
        reports=self.cfg.data_dir/'reports';reports.mkdir()
        with _report_lock(reports):
            m=Maintenance(self.store,self.cfg);m.run(self.now)
        self.assertTrue(m.public()['last_cleanup']['reports_busy'])

    def test_backup_cross_process_lock_refuses_overlap(self):
        with process_lock(self.cfg.data_dir/'maintenance.lock'):
            with self.assertRaises(ValueError):Maintenance(self.store,self.cfg).run()

    def test_maintenance_schedule_and_failed_retry(self):
        m=Maintenance(self.store,self.cfg);self.assertTrue(m.due(self.now));m.run(self.now)
        self.assertFalse(m.due(self.now+timedelta(hours=23)))
        self.assertTrue(m.due(self.now+timedelta(hours=25)))
        m.data['error']='failed';atomic_json(m.path,m.data);self.assertTrue(m.due(self.now+timedelta(hours=2)))
        self.cfg.update({'maintenance':{'enabled':False}});self.assertFalse(m.due(self.now+timedelta(days=3)))

    def test_failed_notice_write_can_retry_without_losing_transition(self):
        runtime=Runtime(self.cfg);issue={'key':'retry','title':'重试','detail':'说明'}
        with patch('cartwatch.runtime.atomic_json',side_effect=OSError('disk full')):
            with self.assertRaises(OSError):runtime.reconcile([issue])
        self.assertEqual(runtime.public()['active'],{})
        runtime.reconcile([issue]);self.assertEqual(len(runtime.public()['events']),1)

    def test_new_cli_backup_is_visible_in_existing_maintenance_instance(self):
        first=Maintenance(self.store,self.cfg);second=Maintenance(self.store,self.cfg)
        second.run(self.now)
        self.assertTrue(first.public()['last_backup']['verified'])
        self.assertFalse(first.due(self.now+timedelta(hours=1)))

    def test_maintenance_failure_does_not_hold_thread_lock(self):
        scheduler=Scheduler(self.store,self.cfg)
        with patch.object(scheduler.maintenance,'run',side_effect=OSError('disk full')):
            self.assertTrue(scheduler.request_maintenance());scheduler.maintenance_thread.join(2)
            self.assertFalse(scheduler.maintenance_lock.locked())
        scheduler.stop()


if __name__ == '__main__': unittest.main()
