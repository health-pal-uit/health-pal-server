"""Run bounded local recognition stress/spike/soak profiles and preserve evidence.

Requires psutil and matplotlib. No app/database writes, secret output or auth bypass.
"""
from __future__ import annotations
import argparse
import collections
import csv
import ctypes
import datetime as dt
import hashlib
import gzip
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
import psutil

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
PROFILES = json.loads((HERE/'endurance-profiles.json').read_text(encoding='utf-8'))


def utc():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def write(path, value):
    temporary = path.with_suffix(path.suffix+'.tmp')
    temporary.write_text(json.dumps(value, indent=2)+'\n', encoding='utf-8')
    temporary.replace(path)


def duration(text):
    return int(text[:-1])*{'s':1,'m':60,'h':3600}[text[-1]]


def planned_seconds(profile):
    p=PROFILES[profile]
    return sum(duration(s['duration']) for s in p['stages']) if 'stages' in p else duration(p['duration'])


def percentile(values, q):
    if not values: return None
    a=sorted(values); i=(len(a)-1)*q; lo=int(i); hi=min(lo+1,len(a)-1)
    return round(a[lo]+(a[hi]-a[lo])*(i-lo),3)


def request_json(url, timeout=15):
    with urllib.request.urlopen(url,timeout=timeout) as response:
        return json.load(response)


def service_processes():
    ports={}
    for c in psutil.net_connections(kind='tcp'):
        if c.status==psutil.CONN_LISTEN and c.laddr.port in [3001,8001] and c.pid:
            ports[c.laddr.port]=c.pid
    assert set(ports)=={3001,8001}, 'Backend/AI must already be listening on 3001/8001.'
    return {'backend':psutil.Process(ports[3001]), 'ai':psutil.Process(ports[8001])}


def sample_resources(processes):
    result={'timestamp_utc':utc(),'epoch_ms':int(time.time()*1000),
            'free_ram_mb':round(psutil.virtual_memory().available/1048576,2),
            'system_cpu_percent':psutil.cpu_percent(None)}
    for name,p in processes.items():
        memory=p.memory_info()
        result[name+'_rss_mb']=round(memory.rss/1048576,2)
        result[name+'_private_mb']=round(getattr(memory,'private',memory.vms)/1048576,2)
        result[name+'_cpu_percent']=p.cpu_percent(None)
        result[name+'_threads']=p.num_threads()
        result[name+'_handles']=p.num_handles() if hasattr(p,'num_handles') else p.num_fds()
    return result


def read_samples(stream):
    result=[]
    while True:
        position=stream.tell(); line=stream.readline()
        if not line: break
        if not line.endswith('\n'):
            stream.seek(position); break
        try:
            entry=json.loads(line)
            message=entry.get('msg','')
            if message.startswith('HP_SAMPLE '):result.append(json.loads(message[10:]))
        except (ValueError,TypeError): pass
    return result


def summarize_samples(samples):
    return {'requests':len(samples),'http_errors':sum(x['http_status']!=200 for x in samples),
            'contract_mismatches_on_http200':sum(x['http_status']==200 and not x['contract_ok'] for x in samples),
            'http_error_rate':sum(x['http_status']!=200 for x in samples)/len(samples) if samples else None,
            'p50_ms':percentile([x['round_trip_ms'] for x in samples],.50),
            'p95_ms':percentile([x['round_trip_ms'] for x in samples],.95),
            'p99_ms':percentile([x['round_trip_ms'] for x in samples],.99),
            'http_statuses':dict(collections.Counter(str(x['http_status']) for x in samples))}


def loki_events(run_id, start, end):
    events=[]; cursor=int((start-5)*1e9)
    while True:
        params={'query':'{job="healthpal-recognition"} |= "hp-'+run_id+'-"',
                'start':str(cursor),'end':str(int((end+5)*1e9)),'limit':'4000','direction':'forward'}
        payload=request_json('http://127.0.0.1:3100/loki/api/v1/query_range?'+urllib.parse.urlencode(params),timeout=30)
        rows=[(int(ns),json.loads(line)) for stream in payload['data']['result'] for ns,line in stream['values']]
        events.extend(dict(row,loki_timestamp_ns=ns) for ns,row in rows)
        if len(rows)<4000:break
        cursor=max(ns for ns,_ in rows)+1
    return events


def charts(folder, samples, resources):
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    fig,axes=plt.subplots(3,1,figsize=(10,9),layout='constrained')
    if samples:
        origin=samples[0]['start_ms']; bins=collections.defaultdict(list)
        for s in samples:bins[int((s['start_ms']-origin)/60000)].append(s['round_trip_ms'])
        axes[0].plot(list(bins),[percentile(v,.95) for v in bins.values()],label='Client p95 per minute')
        axes[0].set(xlabel='Minutes',ylabel='Milliseconds');axes[0].legend()
    if resources:
        origin=resources[0]['epoch_ms']; minutes=[(r['epoch_ms']-origin)/60000 for r in resources]
        for name in ['backend','ai']:
            axes[1].plot(minutes,[r[name+'_private_mb'] for r in resources],label=name+' private memory')
            axes[2].plot(minutes,[r[name+'_cpu_percent'] for r in resources],label=name+' CPU')
        axes[1].set(xlabel='Minutes',ylabel='MiB');axes[2].set(xlabel='Minutes',ylabel='Process CPU % (may exceed 100)')
        axes[1].legend();axes[2].legend()
    for ax in axes:ax.grid(alpha=.2)
    fig.savefig(folder/'latency-and-resources.png',dpi=150);plt.close(fig)


def artifact_report(output, manifest):
    lines=['# Recognition stress / spike / soak\n',
           'Local P1 API only; same frozen model and five repeated photos. No Mobile or whole-platform capacity claim.\n',
           '| Profile | State | Requests | HTTP errors | p95 / p99 ms |',
           '| --- | --- | ---: | ---: | --- |']
    for name,phase in manifest['phases'].items():
        summary=phase.get('summary',{})
        lines.append(f"| {name} | {phase['status']} | {summary.get('requests','—')} | {summary.get('http_errors','—')} | {summary.get('p95_ms','—')} / {summary.get('p99_ms','—')} |")
    lines+=['\nA running or interrupted soak is not a completed four-hour result. Thresholds are prospective diagnostic budgets, not thesis/production guarantees.',
            '\nSee each phase folder for stage breakdown, raw gzipped k6 metrics, redacted request samples, process resources, recovery and Loki matches.',
            '\nCPU comes from local process sampling; private memory growth is an investigation signal, not proof of a leak. One machine runs the client, backend, AI and monitoring.']
    (output/'RESULTS.md').write_text('\n'.join(lines)+'\n',encoding='utf-8')
    write(output/'run-manifest.json',manifest)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--auth-file',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--profiles',nargs='+',choices=['stress','spike','soak'],default=['stress','spike','soak'])
    parser.add_argument('--k6',default=shutil.which('k6'))
    args=parser.parse_args()
    assert args.k6, 'Install k6 and put it on PATH, or supply --k6.'
    assert args.auth_file.is_file(), 'Private auth file missing.'
    credentials={}
    for line in args.auth_file.read_text(encoding='utf-8-sig').splitlines():
        if '=' in line and not line.startswith('#'):
            k,v=line.split('=',1);credentials[k]=v.strip().strip('\"\'')
    assert credentials.get('HP_EMAIL') and credentials.get('HP_PASSWORD'), 'Fill private HP_EMAIL and HP_PASSWORD before starting.'
    processes=service_processes()
    for p in processes.values():p.cpu_percent(None)
    release=json.loads((HERE/'workload.json').read_text(encoding='utf-8'))['release']
    ai_health=request_json('http://127.0.0.1:8001/health/ready')
    assert ai_health['model_sha256']==release['model_sha256']
    request_json('http://127.0.0.1:3000/api/health')
    urllib.request.urlopen('http://127.0.0.1:3100/ready',timeout=5).close()
    stamp=dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    output=args.output.resolve()/stamp;output.mkdir(parents=True,exist_ok=False)
    manifest={'started_at_utc':utc(),'status':'running','output_directory':str(output),
              'scope':PROFILES['scope'],'release':release,'profiles':PROFILES,
              'backend_pid':processes['backend'].pid,'ai_pid':processes['ai'].pid,
              'backend_commit':subprocess.check_output(['git','-C',str(REPO),'rev-parse','HEAD'],text=True).strip(),
              'k6_version':subprocess.check_output([args.k6,'version'],text=True).strip(),
              'source_sha256':{name:hashlib.sha256((HERE/name).read_bytes()).hexdigest() for name in ['endurance.js','endurance-profiles.json','recognition-contract.js','run-endurance.py','workload.json']},
              'phases':{name:{'status':'pending'} for name in args.profiles}}
    artifact_report(output,manifest)
    write(args.output.resolve()/'latest-run.json',{'run':str(output),'started_at_utc':manifest['started_at_utc']})
    snapshot=output/'source-snapshot';snapshot.mkdir()
    for name in ['endurance.js','endurance-profiles.json','recognition-contract.js','run-endurance.py','workload.json','EXTENDED-TESTS.md']:
        shutil.copyfile(HERE/name,snapshot/name)
    if os.name=='nt':ctypes.windll.kernel32.SetThreadExecutionState(0x80000001)
    print('Run directory: '+str(output),flush=True)
    active_process=None
    try:
        for test in args.profiles:
            folder=output/test;folder.mkdir()
            run_id=stamp+'-'+test;planned=planned_seconds(test)
            env={k:v for k,v in os.environ.items() if not k.startswith(('HP_','K6_'))}
            env.update(HP_TEST=test,HP_RUN_ID=run_id,HP_AUTH_FILE=str(args.auth_file.resolve()),
                       HP_SUMMARY=str(folder/'k6-summary.json'),K6_NO_USAGE_REPORT='true',
                       K6_WEB_DASHBOARD='true',K6_WEB_DASHBOARD_PORT='-1',K6_WEB_DASHBOARD_PERIOD='10s',
                       K6_WEB_DASHBOARD_EXPORT=str(folder/'k6-dashboard.html'),NO_PROXY='127.0.0.1,localhost')
            start=time.time();resources=[];samples=[];abort_reason=None
            with (folder/'k6.stdout.log').open('w',encoding='utf-8') as stdout,(folder/'k6.stderr.log').open('w',encoding='utf-8') as stderr:
                process=subprocess.Popen([args.k6,'run','--log-format','json','--out','json='+str(folder/'metrics.json.gz'),'endurance.js'],
                                         cwd=HERE,env=env,stdout=stdout,stderr=stderr)
                active_process=process
                processes['k6']=psutil.Process(process.pid);processes['k6'].cpu_percent(None)
                manifest['phases'][test]={'status':'running','started_at_utc':utc(),'k6_pid':process.pid,'planned_seconds':planned}
                manifest['active_phase']=test;artifact_report(output,manifest)
                print(test+' started, planned seconds: '+str(planned),flush=True)
                next_resource=0;consecutive_failures=0
                with (folder/'k6.stderr.log').open('r',encoding='utf-8') as stream,(folder/'resources.jsonl').open('w',encoding='utf-8') as resourcefile:
                    while process.poll() is None:
                        new=read_samples(stream);samples.extend(new)
                        for sample in new:
                            consecutive_failures=consecutive_failures+1 if sample['http_status']!=200 else 0
                            if sample['http_status']==200 and not sample['contract_ok']:abort_reason='HTTP 200 contract mismatch'
                        if time.time()>=next_resource:
                            try:
                                resource=sample_resources(processes);resources.append(resource)
                                resourcefile.write(json.dumps(resource)+'\n');resourcefile.flush()
                                if resource['free_ram_mb']<PROFILES['stop_conditions']['minimum_free_ram_mb']:abort_reason='Host free RAM under 1 GiB'
                            except psutil.Error:
                                if process.poll() is not None:break
                                abort_reason='A monitored service process disappeared'
                            if shutil.disk_usage(output).free/1048576<1024:abort_reason='Disk free space under 1 GiB'
                            next_resource=time.time()+PROFILES['resource_sampling_seconds']
                            progress={'timestamp_utc':utc(),'status':'running','phase':test,'elapsed_seconds':round(time.time()-start),
                                      'planned_seconds':planned,**summarize_samples(samples),'latest_resource':resources[-1] if resources else None}
                            write(output/'progress.json',progress)
                        if consecutive_failures>=20:abort_reason='20 consecutive recognition HTTP failures'
                        if time.time()-start>planned+150:abort_reason='Profile exceeded planned duration plus startup/grace allowance'
                        if (output/'STOP').exists():abort_reason='Owner STOP file'
                        if abort_reason:
                            process.terminate();process.wait(timeout=15);break
                        time.sleep(1)
                    samples.extend(read_samples(stream))
            end=time.time();summary=summarize_samples(samples)
            active_process=None
            if summary['contract_mismatches_on_http200']:
                abort_reason='HTTP 200 contract mismatch'
            phases=collections.defaultdict(list)
            for sample in samples:phases[sample['stage']].append(sample)
            stage_summary={name:summarize_samples(rows) for name,rows in phases.items()}
            if stage_summary.get('baseline',{}).get('p95_ms') and stage_summary.get('recovery',{}).get('p95_ms'):
                summary['recovery_p95_vs_baseline_ratio']=round(stage_summary['recovery']['p95_ms']/stage_summary['baseline']['p95_ms'],3)
            write(folder/'stage-summary.json',stage_summary)
            write(folder/'samples.json',samples)
            if samples:
                with (folder/'samples.csv').open('w',encoding='utf-8',newline='') as f:
                    writer=csv.DictWriter(f,fieldnames=list(samples[0]));writer.writeheader();writer.writerows(samples)
            k6_summary=json.loads((folder/'k6-summary.json').read_text(encoding='utf-8')) if (folder/'k6-summary.json').exists() else {}
            run_duration_ms=k6_summary.get('metrics',{}).get('state',{}).get('testRunDurationMs',0)
            full_duration=run_duration_ms>=planned*1000-1000
            completed=full_duration and not abort_reason and bool(samples)
            phase_state='completed' if completed and process.returncode==0 else 'completed_with_threshold_failures' if completed else 'incomplete'
            try:
                measured_ids={s['request_id'] for s in samples}
                deadline=time.monotonic()+30
                while True:
                    events=loki_events(run_id,start,time.time())
                    matched=measured_ids & {e['request_id'] for e in events}
                    if len(matched)==len(measured_ids) or time.monotonic()>=deadline:break
                    time.sleep(2)
                write(folder/'loki-events.json',events)
                by_id={e['request_id']:e for e in events}
                summary['loki_measured_ids_matched']=len(measured_ids & set(by_id))
                summary['backend_to_ai_p95_ms']=percentile([by_id[s['request_id']]['elapsed_ms'] for s in samples if s['request_id'] in by_id],.95)
            except Exception as error:
                summary['loki_collection_error']=type(error).__name__
            if resources:
                window=max(1,min(len(resources)//4,120))
                for name in ['backend','ai']:
                    early=statistics.median(r[name+'_private_mb'] for r in resources[:window])
                    late=statistics.median(r[name+'_private_mb'] for r in resources[-window:])
                    summary[name+'_private_mb_first_window']=round(early,2)
                    summary[name+'_private_mb_last_window']=round(late,2)
                    summary[name+'_memory_growth_investigate']=late-early>max(100,early*.2)
            manifest['phases'][test].update(status=phase_state,finished_at_utc=utc(),k6_exit_code=process.returncode,
                    measured_execution_seconds=round(run_duration_ms/1000,3),abort_reason=abort_reason,summary=summary)
            write(folder/'phase-result.json',manifest['phases'][test]);charts(folder,samples,resources)
            artifact_report(output,manifest)
            print(test+': '+phase_state+'; '+json.dumps(summary),flush=True)
            processes.pop('k6',None)
            if phase_state=='incomplete' or abort_reason:
                manifest['status']='stopped';break
            # Require the low-load recovery to have returned to valid responses.
            if test in ['stress','spike']:
                recovery=stage_summary.get('recovery',{})
                if not recovery.get('requests') or recovery.get('http_errors'):
                    manifest['status']='stopped_after_failed_recovery';break
        else:manifest['status']='finished'
    except KeyboardInterrupt:
        manifest['status']='stopped_by_owner'
    except Exception as error:
        manifest['status']='runner_failed';manifest['error_type']=type(error).__name__
        print('Runner stopped: '+type(error).__name__+'; see saved state.',flush=True)
        raise
    finally:
        if active_process is not None and active_process.poll() is None:
            active_process.terminate();active_process.wait(timeout=15)
        for phase in manifest['phases'].values():
            if phase['status']=='running':phase['status']='incomplete'
        manifest['finished_at_utc']=utc();artifact_report(output,manifest)
        if (output/'progress.json').exists():
            progress=json.loads((output/'progress.json').read_text(encoding='utf-8'))
            progress.update(status=manifest['status'],timestamp_utc=utc())
            write(output/'progress.json',progress)
        if os.name=='nt':ctypes.windll.kernel32.SetThreadExecutionState(0x80000000)
        # Defense in depth before packaging: no login credentials/session JWTs.
        for path in output.rglob('*'):
            if not path.is_file() or path.suffix in ['.png','.zip']:continue
            opener=gzip.open if path.suffix=='.gz' else open
            with opener(path,'rt',encoding='utf-8',errors='replace') as stream:
                for line in stream:
                    assert credentials['HP_PASSWORD'] not in line, 'Credential detected; report bundle not created.'
                    assert not re.search(r'eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}',line), 'Session JWT detected; report bundle not created.'
        with zipfile.ZipFile(output/'healthpal-extended-performance.zip','w',zipfile.ZIP_DEFLATED) as archive:
            for p in output.rglob('*'):
                if p.is_file() and p.suffix!='.zip':archive.write(p,p.relative_to(output))
    print('Saved final report: '+str(output/'RESULTS.md'),flush=True)


if __name__=='__main__':main()
