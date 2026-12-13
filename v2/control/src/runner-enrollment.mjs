import {nodeFromRef} from './node-admin.mjs';
import {deriveNodeKey} from './node-control.mjs';
import {publicV4,reportInstall} from './node-auto.mjs';
import {verifyTelegramSecret} from './telegram.mjs';
import {resetEligibility,retireCleanedNode} from './node-reset.mjs';

// Optional short-lived GitHub-hosted executor. No GitHub token is exposed to Telegram.
const GITHUB_RUNNER_ID='v2-github-actions';
const JOB_ID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function githubExecutorReady(env) {
  if(env.V2_EXECUTOR_BACKEND!=='github-actions' ||
     typeof env.GITHUB_ACTIONS_DISPATCH_TOKEN!=='string' ||
     env.GITHUB_ACTIONS_DISPATCH_TOKEN.length<20 ||
     typeof env.RUNNER_SERVICE_SECRET!=='string' ||
     env.RUNNER_SERVICE_SECRET.length<32)return false;
  try{
    const key=JSON.parse(env.RUNNER_PUBLIC_KEY);
    return key?.kid==='madar-v2-github-actions' &&
      key?.kty==='RSA' && key?.alg==='RSA-OAEP-256' &&
      key?.e==='AQAB' && typeof key?.n==='string' && key.n.length>=340;
  }catch{return false;}
}
export async function dispatchGithubJob(env,jobId,send=fetch) {
  if(!githubExecutorReady(env)||!JOB_ID.test(jobId))return false;
  try {
    const r=await send('https://api.github.com/repos/alireza-anari/madar-vpn/actions/workflows/v2-on-demand-executor.yml/dispatches',{
      method:'POST',
      headers:{'authorization':'Bearer '+env.GITHUB_ACTIONS_DISPATCH_TOKEN,
        'accept':'application/vnd.github+json','content-type':'application/json',
        'x-github-api-version':'2022-11-28','user-agent':'madar-v2-staging'},
      body:JSON.stringify({ref:'rewrite/madar-v2-20261110',inputs:{job_id:jobId}}),
      signal:AbortSignal.timeout(10000),
    });
    return r.status===204;
  }catch{return false;}
}
async function executorReady(env,now) {
  if(env.V2_EXECUTOR_BACKEND==='github-actions')return githubExecutorReady(env);
  if(env.V2_EXECUTOR_BACKEND!=='resident')return false;
  const presence=await env.DB.prepare("SELECT MAX(last_seen_ms) AS seen FROM v2_runner_presence WHERE id='existing-host-v2'").first();
  return !!presence?.seen&&presence.seen>=now-60000;
}
const enc=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
export async function hmac(key,value){
  const k=await crypto.subtle.importKey('raw',typeof key==='string'?enc.encode(key):key,{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC',k,enc.encode(value)));
}
export async function authenticateOwner(raw,env,nowMs=Date.now()){
  if(typeof raw!=='string'||raw.length>8192||!env.BOT_TOKEN)return null;
  try{
    const p=new URLSearchParams(raw);
    if([...p.keys()].some((k,i,a)=>a.indexOf(k)!==i))return null;
    const hash=p.get('hash');p.delete('hash');
    const date=Number(p.get('auth_date')),now=Math.floor(nowMs/1000);
    if(!Number.isSafeInteger(date)||date>now+30||date<now-600||!/^\d+$/.test(p.get('auth_date')??''))return null;
    const text=[...p].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>k+'='+v).join('\n');
    const expected=hex(await hmac(await hmac('WebAppData',env.BOT_TOKEN),text));
    if(!/^[a-f0-9]{64}$/.test(hash??'')||!await verifyTelegramSecret(hash,expected))return null;
    const user=JSON.parse(p.get('user'));
    if(!Number.isSafeInteger(user.id)||user.id<1||user.is_bot)return null;
    const id=String(user.id);
    return (env.ADMIN_TELEGRAM_IDS??'').split(',').map(x=>x.trim()).includes(id)?id:null;
  }catch{return null;}
}
export function validateConnection(b){
  if(!b||!/^[A-Za-z][A-Za-z0-9_-]{2,63}$/.test(b.nodeId??'')||
      /^(?:prod(?:uction)?(?:[-_0-9]|$)|main(?:[-_0-9]|$)|node1$|madar-v2-node1$)/i.test(b.nodeId)||
     !/^[A-Za-z0-9_.-]{2,64}$/.test(b.provider??'')||! /^[A-Za-z0-9_-]{2,64}$/.test(b.region??'')||
     !publicV4(b.ip)||!Number.isInteger(b.port)||b.port<1||b.port>65535||
     !/^[a-z_][a-z0-9_-]{0,31}$/.test(b.username??'')||
     !Number.isInteger(b.userLimit)||b.userLimit<1||b.userLimit>100000||
     !Number.isInteger(b.capacityGb)||b.capacityGb<1||b.capacityGb>200000)return null;
  return {nodeId:b.nodeId,provider:b.provider,region:b.region,ip:b.ip,port:b.port,
    username:b.username,userLimit:b.userLimit,capacityGb:b.capacityGb,mode:'fresh'};
}
export function validEnvelope(b){
  const base64=s=>typeof s==='string'&&/^[A-Za-z0-9+/]+={0,2}$/.test(s)&&s.length%4===0;
  return !!b&&Object.keys(b).sort().join(',')==='data,iv,key,v'&&b.v===1&&
    base64(b.key)&&b.key.length>=344&&b.key.length<=1024&&
    base64(b.iv)&&b.iv.length===16&&base64(b.data)&&b.data.length>=24&&b.data.length<=18000;
}
const toBase64=b=>btoa(String.fromCharCode(...new Uint8Array(b)));
export async function makeResidentPairing(publicJwk,serviceSecret) {
  // One-time bootstrap: V1's existing RSA private key stays on its host.
  // Its public JWK wraps only a short-lived, independently authenticated V2 config.
  if(!publicJwk||publicJwk.kty!=='RSA'||publicJwk.alg!=='RSA-OAEP-256'||
     publicJwk.e!=='AQAB'||typeof publicJwk.n!=='string'||publicJwk.n.length<340||
     typeof serviceSecret!=='string'||serviceSecret.length<32)
    throw Error('INVALID_PAIRING_CONFIG');
  const rsa=await crypto.subtle.importKey('jwk',publicJwk,
    {name:'RSA-OAEP',hash:'SHA-256'},false,['encrypt']);
  const aes=await crypto.subtle.generateKey({name:'AES-GCM',length:256},true,['encrypt']);
  const key=await crypto.subtle.exportKey('raw',aes);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const config={baseUrl:'https://madar-v2-staging.alirezaanari117.workers.dev',
    runnerId:'existing-host-v2',serviceSecret,
    privateKeyPath:'/etc/madar-v2-runner/runner-private.pem'};
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv},aes,enc.encode(JSON.stringify(config)));
  const encryptedKey=await crypto.subtle.encrypt({name:'RSA-OAEP'},rsa,key);
  return {v:1,key:toBase64(encryptedKey),iv:toBase64(iv),data:toBase64(data)};
}
export const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{
  'content-type':'application/json; charset=utf-8','cache-control':'no-store',
  'x-content-type-options':'nosniff','referrer-policy':'no-referrer'}});
async function body(req){
  if(!/^application\/json(?:;|$)/i.test(req.headers.get('content-type')??''))throw Error('BAD_BODY');
  const reader=req.body?.getReader();if(!reader)throw Error('BAD_BODY');
  let bytes=0,text='';const decoder=new TextDecoder();
  try{for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.length;
    if(bytes>24000){await reader.cancel();throw Error('BODY_LIMIT');}text+=decoder.decode(value,{stream:true});}
    return JSON.parse(text+decoder.decode());}finally{reader.releaseLock();}
}
export async function cleanupRunnerJobs(db,now){
  // Leased expired jobs are terminal, never retried while an old installer may still run.
  await db.prepare("UPDATE v2_runner_jobs SET state='failed',safe_code='EXPIRED',encrypted_credentials=NULL WHERE state IN ('queued','leased') AND (expires_ms<=? OR (state='leased' AND lease_until_ms<=?))").bind(now,now).run();
}
async function installedProbe(db,actor,probe){
  if(!probe?.fingerprint)return false;
  const spec=JSON.parse(probe.spec_json);
  const match=await db.prepare(
    "SELECT 1 AS matched FROM node_bootstrap_jobs b JOIN v2_runner_jobs j ON j.id=b.id "+
    "WHERE b.node_id=? AND b.ip=? AND b.owner_id=? AND b.state='installed' "+
    "AND j.owner_id=? AND j.kind='v2-install' AND j.state='ready' AND j.fingerprint=? "+
    "AND json_extract(j.spec_json,'$.port')=? LIMIT 1"
  ).bind(spec.nodeId,spec.ip,actor,actor,probe.fingerprint,spec.port).first();
  return !!match;
}

export async function enrollmentApi(req,env,now=Date.now(),dispatch=dispatchGithubJob){
  if(!env.DB||env.RUNNER_ENROLLMENT_ENABLED!=='true')return reply({error:'RUNNER_NOT_CONFIGURED'},503);
  const actor=await authenticateOwner(req.headers.get('x-telegram-init-data'),env,now);
  if(!actor)return reply({error:'AUTH_EXPIRED'},401);
  const path=new URL(req.url).pathname;
  await cleanupRunnerJobs(env.DB,now);
  if(path==='/api/enrollment/session'&&req.method==='GET'){
    let publicKey;try{publicKey=JSON.parse(env.RUNNER_PUBLIC_KEY);}catch{}
    if(!publicKey||!env.RUNNER_SERVICE_SECRET||!(await executorReady(env,now)))
      return reply({error:env.V2_EXECUTOR_BACKEND==='github-actions'?'EXECUTOR_NOT_CONFIGURED':'RUNNER_OFFLINE'},503);
    return reply({publicKey});
  }
  if(path==='/api/enrollment/inspect'&&req.method==='GET'){
    const node=await nodeFromRef(env.DB,new URL(req.url).searchParams.get('ref'));
    if(!node||!['ready','degraded','provisioning'].includes(node.lifecycle))
      return reply({error:'NOT_FOUND'},404);
    const row=await env.DB.prepare(
      "SELECT b.ip,j.spec_json FROM node_bootstrap_jobs b JOIN v2_runner_jobs j ON j.id=b.id "+
      "WHERE b.node_id=? AND b.owner_id=? AND j.owner_id=? AND b.state='installed' "+
      "AND j.kind='v2-install' AND j.state='ready' AND j.fingerprint IS NOT NULL"
    ).bind(node.id,actor,actor).first();
    const spec=row&&validateConnection(JSON.parse(row.spec_json));
    if(!spec||spec.nodeId!==node.id||spec.ip!==row.ip)return reply({error:'NOT_FOUND'},404);
    return reply({spec});
  }
  if(path==='/api/enrollment/reset-check'&&req.method==='GET'){
    const requested=new URL(req.url).searchParams.get('nodeId');
    const eligible=await resetEligibility(env.DB,actor,requested,now);
    return reply({ok:eligible.ok,code:eligible.code,
      willCancelPending:eligible.ok?eligible.willCancelPending:0});
  }
  if(path==='/api/enrollment/recent'&&req.method==='GET'){
    const job=await env.DB.prepare(
      'SELECT id,kind,state,safe_code,fingerprint,spec_json,expires_ms FROM v2_runner_jobs WHERE owner_id=? ORDER BY created_ms DESC LIMIT 1'
    ).bind(actor).first();
    if(!job)return reply({job:null,failedInstall:null});
    const spec=JSON.parse(job.spec_json);
    // A newer SSH probe must not hide a failed installation that still owns
    // the node identity. Return only the safe failure metadata (never secrets).
    const failed=await env.DB.prepare(
      "SELECT j.id,j.fingerprint,j.safe_code,j.created_ms FROM v2_runner_jobs j "+
      "JOIN nodes n ON n.id=json_extract(j.spec_json,'$.nodeId') "+
      "JOIN node_bootstrap_jobs bj ON bj.id=j.id AND bj.node_id=n.id "+
      "WHERE j.owner_id=? AND j.kind='v2-install' AND j.state='failed' "+
      "AND n.lifecycle='enrolling' AND bj.state='failed' "+
      "AND json_extract(j.spec_json,'$.nodeId')=? ORDER BY j.created_ms DESC LIMIT 1"
    ).bind(actor,spec.nodeId).first();
    const failedInstall=failed&&failed.created_ms>=now-86400000
      ?{id:failed.id,fingerprint:failed.fingerprint,safe_code:failed.safe_code}:null;
    // Safe fields only. No SSH passwords, private keys, lease tokens or ciphertext.
    return reply({failedInstall,job:{id:job.id,kind:job.kind,state:job.state,
      safe_code:job.safe_code,fingerprint:job.fingerprint,
      expires_ms:job.expires_ms,diagnostic:spec.diagnostic===true,
       cleanup:spec.cleanup===true,
      spec:{nodeId:spec.nodeId,provider:spec.provider,region:spec.region,
        ip:spec.ip,port:spec.port,username:spec.username,
        userLimit:spec.userLimit,capacityGb:spec.capacityGb}}});
  }
  if(path.startsWith('/api/enrollment/jobs/')&&req.method==='GET'){
    const id=path.slice('/api/enrollment/jobs/'.length);
    const job=await env.DB.prepare('SELECT id,kind,state,safe_code,fingerprint,spec_json FROM v2_runner_jobs WHERE id=? AND owner_id=?')
      .bind(id,actor).first();
    if(!job)return reply({error:'NOT_FOUND'},404);
    const installed=job.kind==='probe'&&job.state==='ready'&&await installedProbe(env.DB,actor,job);
    const {spec_json,...safeJob}=job;
    return reply({...safeJob,installed});
  }
  if(req.method!=='POST')return reply({error:'NOT_FOUND'},404);
  let b;try{b=await body(req);}catch{return reply({error:'BAD_BODY'},400);}
  if(path==='/api/enrollment/pair-runner'){
    // Only the signed Telegram owner can request a short-lived encrypted V2
    // configuration. Never return the ciphertext or the V2 service secret.
    if(env.V2_EXECUTOR_BACKEND!=='resident')return reply({error:'RUNNER_NOT_CONFIGURED'},503);
    if(await executorReady(env,now))return reply({status:'RUNNER_CONNECTED'});
    let publicJwk;try{publicJwk=JSON.parse(env.RUNNER_PUBLIC_KEY);}catch{}
    let envelope;
    try{envelope=await makeResidentPairing(publicJwk,env.RUNNER_SERVICE_SECRET);}catch{
      return reply({error:'PAIRING_KEY_NOT_CONFIGURED'},503);
    }
    const expires=now+10*60*1000;
    await env.DB.prepare("INSERT INTO v2_runner_pairing(id,envelope_json,expires_ms) VALUES('existing-runner',?,?) ON CONFLICT(id) DO UPDATE SET envelope_json=excluded.envelope_json,expires_ms=excluded.expires_ms")
      .bind(JSON.stringify(envelope),expires).run();
    return reply({status:'PAIRING_READY',expires_ms:expires});
  }
  if(path==='/api/enrollment/probe'){
    const spec=validateConnection(b);if(!spec ||
      (env.V2_EXECUTOR_BACKEND==='github-actions'&&spec.mode!=='fresh'))
      return reply({error:'INVALID_TARGET'},400);
    if(!(await executorReady(env,now)))
      return reply({error:env.V2_EXECUTOR_BACKEND==='github-actions'?'EXECUTOR_NOT_CONFIGURED':'RUNNER_OFFLINE'},503);
    const active=await env.DB.prepare("SELECT id FROM v2_runner_jobs WHERE owner_id=? AND state IN ('queued','leased') LIMIT 1").bind(actor).first();
    if(active)return reply({error:'JOB_ALREADY_PENDING',id:active.id},409);
    const id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,state,created_ms,expires_ms) VALUES(?,?,'probe',?,'queued',?,?)")
      .bind(id,actor,JSON.stringify(spec),now,now+600000).run();
    if(env.V2_EXECUTOR_BACKEND==='github-actions'&&!(await dispatch(env,id))){
      await env.DB.prepare("UPDATE v2_runner_jobs SET state='failed',safe_code='EXECUTOR_DISPATCH_FAILED' WHERE id=? AND state='queued'").bind(id).run();
      return reply({error:'EXECUTOR_DISPATCH_FAILED'},503);
    }
    return reply({id});
  }
  if(path==='/api/enrollment/diagnose-installed'){
    if(!JOB_ID.test(b.probeId??'')||!validEnvelope(b.envelope)||b.trust!==true)
      return reply({error:'ENCRYPTED_CREDENTIALS_REQUIRED'},400);
    const probe=await env.DB.prepare(
      "SELECT spec_json,fingerprint FROM v2_runner_jobs "+
      "WHERE id=? AND owner_id=? AND kind='probe' AND state='ready' AND expires_ms>?"
    ).bind(b.probeId,actor,now).first();
    if(!probe||probe.fingerprint!==b.fingerprint||!await installedProbe(env.DB,actor,probe))
      return reply({error:'INSTALLED_PROBE_REQUIRED'},409);
    if(!(await executorReady(env,now)))return reply({error:'EXECUTOR_NOT_CONFIGURED'},503);
    const spec={...JSON.parse(probe.spec_json),diagnostic:true,runtimeDiagnostic:true};
    if(b.startRuntime===true){
      const prior=await env.DB.prepare(
        "SELECT spec_json,fingerprint FROM v2_runner_jobs WHERE id=? AND owner_id=? "+
        "AND kind='v2-install' AND state='ready' AND safe_code='DIAG_RUNTIME_DOWN' AND created_ms>?"
      ).bind(b.diagnosticId??'',actor,now-900000).first();
      const target=prior?JSON.parse(prior.spec_json):null;
      if(!target?.runtimeDiagnostic||prior.fingerprint!==probe.fingerprint||
         target.nodeId!==spec.nodeId||target.ip!==spec.ip||target.port!==spec.port)
        return reply({error:'RUNTIME_DOWN_DIAGNOSIS_REQUIRED'},409);
      spec.startRuntime=true;
    }
    const id=crypto.randomUUID();
    const queued=await env.DB.prepare(
      "INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,encrypted_credentials,state,created_ms,expires_ms) "+
      "SELECT ?,?,'v2-install',?,?,?,'queued',?,? WHERE NOT EXISTS "+
      "(SELECT 1 FROM v2_runner_jobs WHERE owner_id=? AND state IN ('queued','leased') AND expires_ms>?)"
    ).bind(id,actor,JSON.stringify(spec),probe.fingerprint,JSON.stringify(b.envelope),now,now+900000,actor,now).run();
    if(queued.meta?.changes!==1)return reply({error:'JOB_ALREADY_PENDING'},409);
    if(env.V2_EXECUTOR_BACKEND==='github-actions'&&!(await dispatch(env,id))){
      await env.DB.prepare(
        "UPDATE v2_runner_jobs SET state='failed',safe_code='EXECUTOR_DISPATCH_FAILED',encrypted_credentials=NULL WHERE id=? AND state='queued'"
      ).bind(id).run();
      return reply({error:'EXECUTOR_DISPATCH_FAILED'},503);
    }
    return reply({id});
  }
  if(path==='/api/enrollment/diagnose'){
    // Read-only diagnosis is permitted only for this owner's own failed
    // installation. It never creates/updates a node or retries provisioning.
    if(!validEnvelope(b.envelope)||b.trust!==true||
      !/^SHA256:[A-Za-z0-9+/]{43}$/.test(b.fingerprint??'')||
      !JOB_ID.test(b.failedInstallId??''))
      return reply({error:'ENCRYPTED_CREDENTIALS_REQUIRED'},400);
    const failed=await env.DB.prepare(
      "SELECT id,spec_json,fingerprint,created_ms FROM v2_runner_jobs WHERE id=? AND owner_id=? AND kind='v2-install' AND state='failed'"
    ).bind(b.failedInstallId,actor).first();
    if(!failed||failed.created_ms<now-86400000||failed.fingerprint!==b.fingerprint)
      return reply({error:'FAILED_INSTALL_REQUIRED'},409);
    const spec=JSON.parse(failed.spec_json);
    if(spec.diagnostic===true||spec.mode!=='fresh'||!validateConnection(spec))
      return reply({error:'FAILED_INSTALL_REQUIRED'},409);
    if(!(await executorReady(env,now)))
      return reply({error:'EXECUTOR_NOT_CONFIGURED'},503);
    const active=await env.DB.prepare(
      "SELECT id FROM v2_runner_jobs WHERE owner_id=? AND state IN ('queued','leased') LIMIT 1"
    ).bind(actor).first();
    if(active)return reply({error:'JOB_ALREADY_PENDING',id:active.id},409);
    // When the owner has re-probed the same host, use the current verified
    // username (e.g. ubuntu instead of root) for read-only diagnosis.
    const freshProbe=await env.DB.prepare(
      "SELECT spec_json FROM v2_runner_jobs WHERE owner_id=? AND kind='probe' "+
      "AND state='ready' AND fingerprint=? AND expires_ms>? "+
      "ORDER BY created_ms DESC LIMIT 1"
    ).bind(actor,failed.fingerprint,now).first();
    const verified=freshProbe?JSON.parse(freshProbe.spec_json):null;
    const sameHost=verified&&verified.nodeId===spec.nodeId&&
      verified.ip===spec.ip&&verified.port===spec.port;
    const id=crypto.randomUUID(),diagSpec={...(sameHost?verified:spec),diagnostic:true};
    await env.DB.prepare(
      "INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,encrypted_credentials,state,created_ms,expires_ms) VALUES(?,?,'v2-install',?, ?,?,'queued',?,?)"
    ).bind(id,actor,JSON.stringify(diagSpec),failed.fingerprint,JSON.stringify(b.envelope),now,now+900000).run();
    if(env.V2_EXECUTOR_BACKEND==='github-actions'&&!(await dispatch(env,id))){
      await env.DB.prepare(
        "UPDATE v2_runner_jobs SET state='failed',safe_code='EXECUTOR_DISPATCH_FAILED',encrypted_credentials=NULL WHERE id=? AND state='queued'"
      ).bind(id).run();
      return reply({error:'EXECUTOR_DISPATCH_FAILED'},503);
    }
    return reply({id});
  }
  if(path==='/api/enrollment/reset'){
    // This action is deliberately separate from clear-failed (database-only).
    // It requires a NEW pinned SSH host-key probe and explicit typed consent.
    if(!validEnvelope(b.envelope)||b.trust!==true||
       b.confirm!=='RESET_V2_ONLY'||b.confirmNodeId!==b.nodeId||
       !/^SHA256:[A-Za-z0-9+/]{43}$/.test(b.fingerprint??'')||
       !JOB_ID.test(b.probeId??''))
      return reply({error:'RESET_EXPLICIT_CONSENT_REQUIRED'},400);
    const prior=await env.DB.prepare(
      "SELECT spec_json,fingerprint FROM v2_runner_jobs WHERE id=? "+
      "AND owner_id=? AND kind='probe' AND state='ready' AND expires_ms>?"
    ).bind(b.probeId,actor,now).first();
    if(!prior||prior.fingerprint!==b.fingerprint)return reply({error:'PROBE_REQUIRED'},409);
    const spec=JSON.parse(prior.spec_json);
    if(spec.nodeId!==b.nodeId||!validateConnection(spec))return reply({error:'INVALID_TARGET'},400);
    const eligible=await resetEligibility(env.DB,actor,spec.nodeId,now);
    if(!eligible.ok)return reply({error:eligible.code},409);
    if(eligible.node.ip!==spec.ip)return reply({error:'RESET_HOST_MISMATCH'},409);
    if(!(await executorReady(env,now)))return reply({error:'EXECUTOR_NOT_CONFIGURED'},503);
    const pending=await env.DB.prepare(
      "SELECT id FROM v2_runner_jobs WHERE owner_id=? AND state IN ('queued','leased') LIMIT 1"
    ).bind(actor).first();
    if(pending)return reply({error:'JOB_ALREADY_PENDING'},409);
    const id=crypto.randomUUID(),cleanupSpec={...spec,cleanup:true,cleanupPreviousLifecycle:eligible.node.lifecycle};
    try{
      const result=await env.DB.batch([
        env.DB.prepare("UPDATE nodes SET lifecycle='quarantined' WHERE id=? "+
          "AND lifecycle IN ('ready','provisioning','degraded')").bind(spec.nodeId),
        env.DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,probe_id,"+
          "fingerprint,encrypted_credentials,state,created_ms,expires_ms) "+
          "VALUES(?,?,'v2-install',?,?,? ,?,'queued',?,?)")
          .bind(id,actor,JSON.stringify(cleanupSpec),prior.probe_id??null,
            b.fingerprint,JSON.stringify(b.envelope),now,now+900000),
      ]);
      if(Number(result[0]?.meta?.changes)!==1||Number(result[1]?.meta?.changes)!==1)
        return reply({error:'RESET_QUARANTINE_FAILED'},409);
    }catch{return reply({error:'RESET_QUARANTINE_FAILED'},409);}
    if(env.V2_EXECUTOR_BACKEND==='github-actions'&&!(await dispatch(env,id))){
      await env.DB.prepare("UPDATE v2_runner_jobs SET state='failed',"+
        "safe_code='EXECUTOR_DISPATCH_FAILED',encrypted_credentials=NULL "+
        "WHERE id=? AND state='queued'").bind(id).run();
      // Keep quarantined: a dispatch timeout can still mean SSH cleanup started.
      return reply({error:'EXECUTOR_DISPATCH_FAILED'},503);
    }
    return reply({id,willCancelPending:eligible.willCancelPending});
  }
  if(path==='/api/enrollment/clear-failed'){
    if(!JOB_ID.test(b.failedInstallId??'')||!JOB_ID.test(b.diagnosticId??''))
      return reply({error:'FAILED_INSTALL_REQUIRED'},400);
    const failed=await env.DB.prepare(
      "SELECT j.id,j.spec_json,j.fingerprint,bj.state AS install_state,n.lifecycle "+
      "FROM v2_runner_jobs j JOIN node_bootstrap_jobs bj ON bj.id=j.id "+
      "JOIN nodes n ON n.id=bj.node_id "+
      "WHERE j.id=? AND j.owner_id=? AND j.kind='v2-install' AND j.state='failed'"
    ).bind(b.failedInstallId,actor).first();
    if(!failed||failed.install_state!=='failed'||failed.lifecycle!=='enrolling')
      return reply({error:'FAILED_INSTALL_REQUIRED'},409);
    const spec=JSON.parse(failed.spec_json);
    const diag=await env.DB.prepare(
      "SELECT id,spec_json,fingerprint,created_ms FROM v2_runner_jobs "+
      "WHERE id=? AND owner_id=? AND kind='v2-install' AND state='ready' "+
      "AND safe_code='DIAG_PRECHECK_OK' AND created_ms>?"
    ).bind(b.diagnosticId,actor,now-900000).first();
    const diagSpec=diag?JSON.parse(diag.spec_json):null;
    if(!diagSpec||diagSpec.diagnostic!==true||diag.fingerprint!==failed.fingerprint||
       diagSpec.nodeId!==spec.nodeId||diagSpec.ip!==spec.ip||diagSpec.port!==spec.port)
      return reply({error:'CLEAN_DIAG_REQUIRED'},409);
    const pending=await env.DB.prepare(
      "SELECT id FROM v2_runner_jobs WHERE owner_id=? AND state IN ('queued','leased') LIMIT 1"
    ).bind(actor).first();
    if(pending)return reply({error:'JOB_ALREADY_PENDING'},409);
    // Never remove a node with routes, allocations or any other installer.
    const safe=await env.DB.prepare(
      "SELECT n.id FROM nodes n WHERE n.id=? AND n.lifecycle='enrolling' "+
      "AND NOT EXISTS(SELECT 1 FROM routes WHERE node_id=n.id) "+
      "AND NOT EXISTS(SELECT 1 FROM node_allocations WHERE node_id=n.id) "+
      "AND NOT EXISTS(SELECT 1 FROM node_trial_links WHERE node_id=n.id) "+
      "AND NOT EXISTS(SELECT 1 FROM node_trial_credentials WHERE node_id=n.id) "+
      "AND NOT EXISTS(SELECT 1 FROM customer_trial_claims WHERE node_id=n.id) "+
      "AND NOT EXISTS(SELECT 1 FROM node_acks WHERE node_id=n.id) "+
      "AND NOT EXISTS(SELECT 1 FROM node_bootstrap_jobs WHERE node_id=n.id AND id<>?)"
    ).bind(spec.nodeId,failed.id).first();
    if(!safe)return reply({error:'NODE_RESET_UNSAFE'},409);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM node_bootstrap_jobs WHERE id=? AND node_id=? AND owner_id=? AND state='failed'")
        .bind(failed.id,spec.nodeId,actor),
      env.DB.prepare(
        "DELETE FROM nodes WHERE id=? AND lifecycle='enrolling' "+
        "AND NOT EXISTS(SELECT 1 FROM node_bootstrap_jobs WHERE node_id=?) "+
        "AND NOT EXISTS(SELECT 1 FROM routes WHERE node_id=?) "+
        "AND NOT EXISTS(SELECT 1 FROM node_allocations WHERE node_id=?)"
      ).bind(spec.nodeId,spec.nodeId,spec.nodeId,spec.nodeId),
    ]);
    const stillExists=await env.DB.prepare("SELECT id FROM nodes WHERE id=?")
      .bind(spec.nodeId).first();
    return stillExists?reply({error:'NODE_RESET_UNSAFE'},409):reply({status:'CLEARED'});
  }
  if(path==='/api/enrollment/install'){
    if(!validEnvelope(b.envelope)||b.trust!==true||!/^SHA256:[A-Za-z0-9+/]{43}$/.test(b.fingerprint??''))
      return reply({error:'ENCRYPTED_CREDENTIALS_REQUIRED'},400);
    const probe=await env.DB.prepare("SELECT id,spec_json,fingerprint FROM v2_runner_jobs WHERE id=? AND owner_id=? AND kind='probe' AND state='ready' AND expires_ms>?")
      .bind(b.probeId,actor,now).first();
    if(!probe||probe.fingerprint!==b.fingerprint)return reply({error:'PROBE_REQUIRED'},409);
    const existing=await env.DB.prepare("SELECT id FROM v2_runner_jobs WHERE probe_id=?").bind(probe.id).first();
    if(existing)return reply({id:existing.id});
    const spec=JSON.parse(probe.spec_json),id=crypto.randomUUID();
    try{await env.DB.batch([
      env.DB.prepare("INSERT INTO nodes(id,provider,region,lifecycle,user_limit,byte_limit,desired_revision,acked_revision) VALUES(?,?,?,'enrolling',?,?,1,0)")
        .bind(spec.nodeId,spec.provider,spec.region,spec.userLimit,spec.capacityGb*1073741824),
      env.DB.prepare("INSERT INTO node_bootstrap_jobs(id,node_id,ip,owner_id,mode,state,created_ms,updated_ms) VALUES(?,?,?,?,?,'dispatching',?,?)")
        .bind(id,spec.nodeId,spec.ip,actor,spec.mode,now,now),
      env.DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,probe_id,fingerprint,encrypted_credentials,state,created_ms,expires_ms) VALUES(?,?,'v2-install',?,?,?,?,'queued',?,?)")
        .bind(id,actor,probe.spec_json,probe.id,probe.fingerprint,JSON.stringify(b.envelope),now,now+900000),
    ]);}catch{return reply({error:'NODE_ALREADY_EXISTS'},409);}
    if(env.V2_EXECUTOR_BACKEND==='github-actions'&&!(await dispatch(env,id))){
      await env.DB.batch([
        env.DB.prepare("UPDATE v2_runner_jobs SET state='failed',safe_code='EXECUTOR_DISPATCH_FAILED',encrypted_credentials=NULL WHERE id=? AND state='queued'").bind(id),
        env.DB.prepare("UPDATE node_bootstrap_jobs SET state='failed',error_code='EXECUTOR_DISPATCH_FAILED',updated_ms=? WHERE id=?").bind(now,id),
        env.DB.prepare("UPDATE nodes SET lifecycle='quarantined' WHERE id=? AND lifecycle='enrolling'").bind(spec.nodeId),
      ]);
      return reply({error:'EXECUTOR_DISPATCH_FAILED'},503);
    }
    return reply({id});
  }
  return reply({error:'NOT_FOUND'},404);
}
export async function runnerApi(req,env,now=Date.now()){
  if(!env.DB||env.RUNNER_ENROLLMENT_ENABLED!=='true')return reply({error:'DISABLED'},503);
  if(req.method==='GET'&&new URL(req.url).pathname==='/api/runner/pair'){
    const row=await env.DB.prepare("SELECT envelope_json FROM v2_runner_pairing WHERE id='existing-runner' AND expires_ms>?").bind(now).first();
    return row?reply({envelope:JSON.parse(row.envelope_json)}):reply({error:'PAIRING_UNAVAILABLE'},404);
  }
  if(!env.RUNNER_SERVICE_SECRET||env.RUNNER_SERVICE_SECRET.length<32||
    !await verifyTelegramSecret(req.headers.get('authorization'), 'Bearer '+env.RUNNER_SERVICE_SECRET))
    return reply({error:'UNAUTHORIZED'},401);
  if(req.method!=='POST')return reply({error:'NOT_FOUND'},404);
  let b;try{b=await body(req);}catch{return reply({error:'BAD_BODY'},400);}
  const action=new URL(req.url).pathname.slice('/api/runner/'.length);
  if(action==='verify')return reply({ok:true});
  await cleanupRunnerJobs(env.DB,now);
  if(action==='abort-queued'){
    // A V2 GitHub Actions failure handler can close only its exact queued job.
    // Never cancel leased jobs: installation effects may already have occurred.
    if(env.V2_EXECUTOR_BACKEND!=='github-actions' ||
       b.runnerId!==GITHUB_RUNNER_ID || !JOB_ID.test(b.jobId??''))
      return reply({error:'INVALID_EXECUTOR_JOB'},403);
    await env.DB.prepare(
      "UPDATE v2_runner_jobs SET state='failed',safe_code='EXECUTOR_FAILED',encrypted_credentials=NULL WHERE id=? AND state='queued'"
    ).bind(b.jobId).run();
    return reply({ok:true});
  }
  if(action==='lease'){
    if(!/^[A-Za-z0-9_-]{3,64}$/.test(b.runnerId??''))return reply({error:'BAD_RUNNER'},400);
    const github=env.V2_EXECUTOR_BACKEND==='github-actions';
    if(github&&(b.runnerId!==GITHUB_RUNNER_ID||!JOB_ID.test(b.jobId??'')))
      return reply({error:'INVALID_EXECUTOR_JOB'},403);
    if(!github&&b.runnerId!=='existing-host-v2')return reply({error:'INVALID_EXECUTOR_JOB'},403);
    if(!github){
      await env.DB.prepare('INSERT INTO v2_runner_presence(id,last_seen_ms) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET last_seen_ms=excluded.last_seen_ms').bind(b.runnerId,now).run();
      await env.DB.prepare("DELETE FROM v2_runner_pairing WHERE id='existing-runner'").run();
    }
    const lease=crypto.randomUUID();
    const sql=github
      ?"UPDATE v2_runner_jobs SET state='leased',lease_id=?,lease_until_ms=? WHERE id=? AND state='queued' AND expires_ms>? RETURNING *"
      :"UPDATE v2_runner_jobs SET state='leased',lease_id=?,lease_until_ms=? WHERE id=(SELECT id FROM v2_runner_jobs WHERE state='queued' AND expires_ms>? ORDER BY created_ms LIMIT 1) AND state='queued' RETURNING *";
    const query=env.DB.prepare(sql);
    const row=await (github?query.bind(lease,now+90000,b.jobId,now):query.bind(lease,now+90000,now)).first();
    let job=null;
    if(row){const s=JSON.parse(row.spec_json);job={id:row.id,leaseId:lease,kind:row.kind,
      nodeId:s.nodeId,targetIp:s.ip,port:s.port,username:s.username,mode:s.mode,
      diagnostic:s.diagnostic===true,cleanup:s.cleanup===true,runtimeDiagnostic:s.runtimeDiagnostic===true,startRuntime:s.startRuntime===true,
      hostFingerprint:row.fingerprint,encryptedCredentials:row.encrypted_credentials,
      credentialsExpireAt:Math.floor(row.expires_ms/1000),
      enableRuntime:env.NODE_RUNTIME_AUTO_ENABLED==='true'};}
    const payload=JSON.stringify(job);return reply({payload,signature:hex(await hmac(env.RUNNER_SERVICE_SECRET,payload))});
  }
  const row=await env.DB.prepare("SELECT * FROM v2_runner_jobs WHERE id=? AND lease_id=? AND state='leased' AND lease_until_ms>? AND expires_ms>?")
    .bind(b.id,b.leaseId,now,now).first();
  if(!row){
    // The sender may have lost the first acknowledgement after a committed transaction.
    const done=action==='report'&&['ready','failed'].includes(b.state)?await env.DB.prepare(
      "SELECT id FROM v2_runner_jobs WHERE id=? AND lease_id=? AND state=?"
    ).bind(b.id,b.leaseId,b.state).first():null;
    return done?reply({ok:true}):reply({error:'LEASE_EXPIRED'},409);
  }
  if(action==='node-key'){
    // The caller already passed the runner bearer token and the exact live
    // installation job lease. Never send NODE_MASTER_KEY outside the Worker.
    if(env.NODE_RUNTIME_AUTO_ENABLED!=='true'||!env.NODE_MASTER_KEY||
       row.kind!=='v2-install')return reply({error:'NOT_CONFIGURED'},503);
    const spec=JSON.parse(row.spec_json);
    if(spec.diagnostic===true||spec.mode!=='fresh'||spec.nodeId!==b.nodeId)
      return reply({error:'INVALID_INSTALL_LEASE'},403);
    const key=await deriveNodeKey(env.NODE_MASTER_KEY,spec.nodeId);
    const nodeKey=btoa(String.fromCharCode(...key)).replace(/\+/g,'-')
      .replace(/\//g,'_').replace(/=+$/,'');
    return reply({nodeKey,origin:'https://madar-v2-staging.alirezaanari117.workers.dev'});
  }
  if(action==='renew'){
    await env.DB.prepare("UPDATE v2_runner_jobs SET lease_until_ms=? WHERE id=? AND lease_id=? AND state='leased' AND lease_until_ms>?")
      .bind(now+90000,row.id,b.leaseId,now).run();return reply({ok:true});
  }
  if(action!=='report'||!['ready','failed'].includes(b.state))return reply({error:'BAD_REPORT'},400);
  const fingerprint=b.details?.fingerprint;
  if(b.state==='ready'&&row.kind==='probe'&&!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint??''))return reply({error:'BAD_FINGERPRINT'},400);
  const safeProbeCodes=new Set(['SSH_TIMEOUT','SSH_REFUSED','SSH_UNREACHABLE','SSH_HANDSHAKE_FAILED','PROBE_EXPIRED','SSH_PROBE_FAILED']);
  const safeInstallCodes=new Set(['RESET_PREFLIGHT_BLOCKED','RESET_BLOCKED','RESET_REMOTE_FAILED','RESET_CLEANUP_FAILED','SSH_TIMEOUT','SSH_REFUSED','SSH_UNREACHABLE','SSH_AUTH_FAILED','HOST_KEY_CHANGED','INVALID_SSH_KEY','CREDENTIALS_EXPIRED','CREDENTIAL_DECRYPT_FAILED','SSH_LOGIN_FAILED','REMOTE_INSTALL_FAILED','INSTALL_REPORT_FAILED']);
  const safeDiagnosticCodes=new Set(['DIAG_FENCED','DIAG_LEASE_STOPPED','DIAG_LEASE_EXPIRED','DIAG_HEARTBEAT_STALE','DIAG_HEARTBEAT_INVALID','DIAG_HEARTBEAT_MISSING','DIAG_PORTS_MISSING','DIAG_EXISTING_VPN','DIAG_PORT_443_BUSY','DIAG_PORT_8443_BUSY','DIAG_UNSUPPORTED_OS','DIAG_NO_ROOT','DIAG_SYSTEMD_MISSING','DIAG_GITHUB_UNREACHABLE','DIAG_PRECHECK_OK','DIAG_REMOTE_FAILED','DIAG_RUNTIME_ACTIVE','DIAG_RUNTIME_DOWN','DIAG_XRAY_DOWN','DIAG_RUNTIME_GENERATION','DIAG_RUNTIME_ERROR','DIAG_RUNTIME_STARTED','DIAG_RUNTIME_START_FAILED']);
  for(const code of ['REMOTE_PACKAGE_FAILED','REMOTE_BOOTSTRAP_FAILED','REMOTE_DUAL_FAILED','REMOTE_METADATA_FAILED'])safeInstallCodes.add(code);
  const specs=row.kind==='v2-install'?JSON.parse(row.spec_json):null;
  const diag=!!specs?.diagnostic,cleanup=!!specs?.cleanup;
  if(cleanup&&diag)return reply({error:'INVALID_RESET_JOB'},409);
  if(cleanup&&b.state==='ready'&&b.safeCode!=='RESET_COMPLETED')
    return reply({error:'RESET_REMOTE_PROOF_MISSING'},409);
  if(diag&&b.state==='ready'&&!safeDiagnosticCodes.has(b.safeCode))
    return reply({error:'BAD_DIAG_REPORT'},400);
  const code=cleanup?(b.state==='ready'?'RESET_COMPLETED':
    safeInstallCodes.has(b.safeCode)?b.safeCode:'RESET_CLEANUP_FAILED'):diag?(
      safeDiagnosticCodes.has(b.safeCode)?b.safeCode:
      safeInstallCodes.has(b.safeCode)?b.safeCode:'DIAG_REMOTE_FAILED'
    ):(b.state==='ready'?'OK':(
    row.kind==='probe'&&safeProbeCodes.has(b.safeCode) ||
    row.kind==='v2-install'&&safeInstallCodes.has(b.safeCode)
      ?b.safeCode:'INSTALLATION_FAILED'));
  const completion=env.DB.prepare("UPDATE v2_runner_jobs SET state=?,safe_code=?,fingerprint=COALESCE(?,fingerprint),encrypted_credentials=NULL,lease_until_ms=0 WHERE id=? AND lease_id=? AND state='leased'")
    .bind(b.state,code,row.kind==='probe'?fingerprint??null:null,row.id,b.leaseId);
  if(cleanup){
    if(b.state==='ready'){
      const result=await retireCleanedNode(env.DB,row.owner_id,specs.nodeId,row.id,now,completion);
      if(!result)return reply({error:'RESET_DB_FINALIZATION_FAILED'},409);
    }else if(code==='RESET_PREFLIGHT_BLOCKED'){
      // The *trusted* SSH runner independently proved the read-only preflight
      // rejected the reset BEFORE any service/file mutation. Only that code
      // permits releasing quarantine; every uncertain failure stays blocked.
      // Proven untouched VPS: restore exactly the captured pre-reset state,
      // not an arbitrary new state which would demote a commercial runtime.
      // Existing node health expiry still gates any new paid issuance.
      const previous=specs.cleanupPreviousLifecycle;
      if(!['ready','provisioning','degraded'].includes(previous))
        return reply({error:'RESET_PREFLIGHT_RESTORE_FAILED'},409);
      const results=await env.DB.batch([
        completion,
        env.DB.prepare("UPDATE nodes SET lifecycle=? WHERE id=? "+
          "AND lifecycle='quarantined'").bind(previous,specs.nodeId),
      ]);
      if(Number(results[0]?.meta?.changes)!==1||
         Number(results[1]?.meta?.changes)!==1)
        return reply({error:'RESET_PREFLIGHT_RESTORE_FAILED'},409);
    }else await completion.run();
  }else if(row.kind==='v2-install'&&!diag){
    const spec=JSON.parse(row.spec_json);
    const result=await reportInstall(new Request('https://internal/report',{method:'POST',headers:{'x-madar-deploy-auth':env.RUNNER_SERVICE_SECRET},body:JSON.stringify({
      ...b.details,job_id:row.id,node_id:spec.nodeId,ip:spec.ip,status:b.state==='ready'?'installed':'failed',error_code:'INSTALLATION_FAILED'
    })}),{...env,NODE_AUTO_ENABLED:'true',NODE_PROVISION_CALLBACK_SECRET:env.RUNNER_SERVICE_SECRET},now,[completion]);
    if(!result.ok)return reply({error:'METADATA_REJECTED'},409);
  }else await completion.run();
  return reply({ok:true});
}
