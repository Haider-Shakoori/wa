'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';

type MonitoringOverview = {
  generatedAt: string;
  notificationDelivery: { emailConfigured:boolean };
  sessions: { total:number; connected:number; reconnecting:number; offline:number; stale_leases:number };
  webhooks24h: { failed:number; queued:number; delivered:number };
  failedMessages24h: number;
  alerts30d: { total:number; unacknowledged:number; critical:number };
  workers: Array<{ worker_id:string; owned_sessions:number; connected_sessions:number;
    reconnecting_sessions:number; lease_expires_at:string|null; leaseActive:boolean;
    last_seen_at:string|null; health_state:'online'|'offline'|'unknown'; stale_session_leases:number }>;
};
type ReliabilityReport = {
  days:number; generatedAt:string; metrics:Record<string,number>; note:string;
};

type MonitoringAlert = {
  id:string; event_type:string; severity:'info'|'warning'|'critical';
  subject:string; summary:string; status:string; created_at:string;
  organization_id:string|null; session_id:string|null; acknowledged_at:string|null;
  acknowledged_by_email:string|null; sent_at:string|null; resolved_at:string|null;
};

export function PlatformMonitoring({token,role}:{token:string;role:string}) {
  const [overview,setOverview]=useState<MonitoringOverview|null>(null);
  const [reliability,setReliability]=useState<ReliabilityReport|null>(null);
  const [reliabilityDays,setReliabilityDays]=useState('7');
  const [reliabilityError,setReliabilityError]=useState('');
  const [alerts,setAlerts]=useState<MonitoringAlert[]>([]);
  const [severity,setSeverity]=useState('');
  const [ackFilter,setAckFilter]=useState('open');
  const [lifecycle,setLifecycle]=useState<'active'|'resolved'|'all'>('active');
  const [busy,setBusy]=useState<string|null>(null);
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(true);
  const canAcknowledge=role==='super_admin'||role==='support_admin';

  const reload=useCallback(async()=>{
    if(!token)return;
    try{
      const params=new URLSearchParams({severity,acknowledgement:ackFilter,lifecycle});
      const [health,items]=await Promise.all([
        api<MonitoringOverview>('/platform/monitoring/overview',token),
        api<MonitoringAlert[]>('/platform/monitoring/alerts?'+params.toString(),token),
      ]);
      setOverview(health);setAlerts(items);setError('');
    }catch(err){setError(err instanceof Error?err.message:'Unable to load platform monitoring');}
    finally{setLoading(false);}
  },[token,severity,ackFilter,lifecycle]);

  useEffect(()=>{
    setLoading(true);
    void reload();
    const timer=window.setInterval(()=>void reload(),60_000);
    return ()=>window.clearInterval(timer);
  },[reload]);

  useEffect(()=>{
    setReliability(null);setReliabilityError('');
    if(!token||!canAcknowledge)return;
    let cancelled=false;let timer:number|undefined;
    async function refresh(){
      try{
        const report=await api<ReliabilityReport>('/platform/monitoring/outbound-reliability?days='+reliabilityDays,token);
        if(!cancelled){setReliability(report);setReliabilityError('');}
      }catch(err){
        if(!cancelled){setReliability(null);setReliabilityError(err instanceof Error?err.message:'Retry report unavailable');}
      }finally{if(!cancelled)timer=window.setTimeout(()=>void refresh(),60_000);}
    }
    void refresh();
    return ()=>{cancelled=true;if(timer!==undefined)window.clearTimeout(timer);};
  },[token,canAcknowledge,reliabilityDays]);

  async function setAcknowledged(alert:MonitoringAlert,acknowledged:boolean){
    if(!canAcknowledge||busy)return;
    setBusy(alert.id);setError('');
    try{
      await api('/platform/monitoring/alerts/'+encodeURIComponent(alert.id)+'/acknowledgement',token,{
        method:'PATCH',body:JSON.stringify({acknowledged}),
      });
      await reload();
    }catch(err){setError(err instanceof Error?err.message:'Unable to update alert');}
    finally{setBusy(null);}
  }

  async function resolveIncident(alert:MonitoringAlert,resolved:boolean) {
    if(!canAcknowledge||busy)return;
    const reason=window.prompt((resolved?'Mark resolved':'Reopen incident')+
      ': record what was checked or corrected (at least 8 characters).');
    if(reason===null)return;
    if(reason.trim().length<8){setError('Incident resolution requires a reason of at least 8 characters.');return;}
    if(!window.confirm(resolved?'Only resolve this incident once the underlying issue is fixed. Keep its history?':'Reopen this incident?'))return;
    setBusy(alert.id);setError('');
    try {
      await api('/platform/monitoring/alerts/'+encodeURIComponent(alert.id)+'/resolution',token,{
        method:'PATCH',body:JSON.stringify({resolved,reason:reason.trim()}),
      });
      await reload();
    }catch(err){setError(err instanceof Error?err.message:'Unable to update incident');}
    finally{setBusy(null);}
  }

  const value=(number:number|undefined)=>number===undefined?'—':Number(number).toLocaleString();
  return <section className="platform-monitoring" aria-label="Platform system monitoring">
    <div className="panel platform-monitoring-head">
      <div><p className="eyebrow">Phase 7 · Operations intelligence</p>
        <h2>Monitoring & incident alerts</h2>
        <p className="muted">Live platform signals, refreshed every minute. Acknowledging an alert does not cancel its notification delivery.</p>
        {overview&&<small>Last updated {new Date(overview.generatedAt).toLocaleTimeString()}</small>}
        {overview&&<small className={overview.notificationDelivery.emailConfigured?'platform-email-status-ready':'platform-email-status-missing'}>
          Email alert delivery: {overview.notificationDelivery.emailConfigured?'Configured':'Not configured — alerts are still recorded here'}
        </small>}
      </div>
      <button className="secondary-button" disabled={loading} onClick={()=>void reload()}>
        {loading?'Loading…':'↻ Refresh'}
      </button>
    </div>
    {error&&<div className="alert" role="alert">{error}</div>}
    <div className="platform-monitoring-cards">
      <div className="panel"><span>Connected sessions</span><strong>{value(overview?.sessions.connected)} / {value(overview?.sessions.total)}</strong><small>{value(overview?.sessions.reconnecting)} reconnecting · {value(overview?.sessions.offline)} offline</small></div>
      <div className="panel"><span>Stale worker leases</span><strong>{value(overview?.sessions.stale_leases)}</strong><small>Sessions with expired worker claims</small></div>
      <div className="panel"><span>Failed webhooks · 24h</span><strong>{value(overview?.webhooks24h.failed)}</strong><small>{value(overview?.webhooks24h.queued)} queued · {value(overview?.webhooks24h.delivered)} delivered</small></div>
      <div className="panel"><span>Unacknowledged alerts</span><strong>{value(overview?.alerts30d.unacknowledged)}</strong><small>{value(overview?.alerts30d.critical)} critical · last 30 days</small></div>
    </div>
    {canAcknowledge&&<div className="panel" aria-label="Outbound message reliability">
      <div className="platform-monitoring-alerts-head"><div><h3>Outbound message reliability</h3><p className="muted">Automatic retries and uncertain send outcomes.</p></div>
        <label>Created within<select value={reliabilityDays} onChange={e=>setReliabilityDays(e.target.value)}><option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option></select></label>
      </div>
      {reliabilityError?<p className="muted" role="alert">{reliabilityError}</p>:!reliability?<p className="muted">Loading retry metrics…</p>:<>
        <div className="platform-monitoring-cards">
          {[
            ['Outbound messages','outbound'],['Opted in','opted_in'],['Retried messages','retried'],['Sent after retry','retried_sent'],
            ['Opt-in failures','opted_in_failed'],['Attempt limit failures','attempt_limit_failed'],['Expired in queue','expired_in_queue'],['Expired before send','expired_before_send'],
            ['Pending retries · now','pending_retries'],['Overdue retries · now','overdue_retries'],['Stale claims · now','stale_claimed'],['Claims without timestamp · now','claimed_without_timestamp'],
            ['Matching send evidence','evidence_candidate'],['Conflicting evidence','conflicting_evidence'],['No matching send evidence','no_matching_send_evidence'],
          ].map(([label,key])=><div className="panel" key={key}><span>{label}</span><strong>{value(reliability.metrics[key])}</strong></div>)}
        </div>
        <p className="muted">{reliability.note}</p><small>Last checked {new Date(reliability.generatedAt).toLocaleTimeString()}</small>
      </>}
    </div>}
    <div className="panel">
      <h3>Worker process health</h3>
      <p className="muted">Process health uses an independent heartbeat (every 15 seconds); session leases show separate WhatsApp ownership. An online process is not proof of successful message delivery.</p>
      {overview?.workers?.length?overview.workers.map(worker=><div className="platform-monitoring-row" key={worker.worker_id}>
        <span><strong>{worker.worker_id}</strong><small>{worker.owned_sessions} owned · {worker.connected_sessions} connected · {worker.reconnecting_sessions} reconnecting · {worker.stale_session_leases} stale session leases</small><small>Last worker heartbeat: {worker.last_seen_at?new Date(worker.last_seen_at).toLocaleString():'Not recorded yet'}</small></span>
        <span className={'platform-monitoring-state '+(worker.health_state==='online'?'is-healthy':worker.health_state==='offline'?'is-critical':'is-unknown')}>
          {worker.health_state==='online'?'Worker online':worker.health_state==='offline'?'Worker offline':'Heartbeat unknown'}
        </span>
      </div>):<p className="muted">No active worker leases have been registered.</p>}
    </div>
    <div className="panel">
      <div className="platform-monitoring-alerts-head">
        <div><h3>Alert center</h3><p className="muted">Active incidents stay visible until resolved. Resolved incidents remain in history; acknowledgement is a separate review action.</p></div>
        <div className="platform-monitoring-filters">
          <label>Incidents<select value={lifecycle} onChange={e=>{setLifecycle(e.target.value as 'active'|'resolved'|'all');setAckFilter('');}}><option value="active">Active</option><option value="resolved">Resolved history</option><option value="all">All</option></select></label>
          <label>Severity<select value={severity} onChange={e=>setSeverity(e.target.value)}>
            <option value="">All</option><option value="critical">Critical</option><option value="warning">Warning</option><option value="info">Info</option>
          </select></label>
          <label>Review<select value={ackFilter} onChange={e=>setAckFilter(e.target.value)}>
            <option value="open">Unacknowledged</option><option value="acknowledged">Acknowledged</option><option value="">All</option>
          </select></label>
        </div>
      </div>
      {alerts.map(alert=><div key={alert.id} className="platform-monitoring-row platform-monitoring-alert">
        <div className="platform-monitoring-alert-copy">
          <div><span className={'platform-alert-severity '+alert.severity}>{alert.severity}</span><strong>{alert.subject}</strong></div>
          <p>{alert.summary}</p>
          <small>{alert.event_type} · {new Date(alert.created_at).toLocaleString()} · Notification: {alert.status}{alert.resolved_at?' · Resolved '+new Date(alert.resolved_at).toLocaleString():''}</small>
          {alert.acknowledged_at&&<small>Reviewed {new Date(alert.acknowledged_at).toLocaleString()}{alert.acknowledged_by_email?' by '+alert.acknowledged_by_email:''}</small>}
        </div>
        {canAcknowledge&&<div className="platform-incident-actions"><button className="mini-button" disabled={Boolean(busy)} onClick={()=>void setAcknowledged(alert,!Boolean(alert.acknowledged_at))}>{busy===alert.id?'Saving…':alert.acknowledged_at?'Unacknowledge':'Acknowledge'}</button><button className="mini-button" disabled={Boolean(busy)} onClick={()=>void resolveIncident(alert,!Boolean(alert.resolved_at))}>{alert.resolved_at?'Reopen incident':'Mark resolved'}</button></div>}
      </div>)}
      {!alerts.length&&!loading&&<p className="muted">No alerts match these filters.</p>}
    </div>
  </section>;
}
