import {createHash} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {finished} from 'node:stream/promises';
import {C_TEST_PROFILE as P,CFailure,cFail,cRecord,isCOperation,isCWrite,type CJob,type CStorageDiagnostic} from './c-test-policy';
import {CTestSessions} from './c-test-sessions';import {readCQuery,CTestPages,type CQuery} from './c-test-query';import {runCTestWorker} from './c-test-worker-client';
import {createBTestVolume,adoptBTestVolume} from './b-test-volume';import {BTestLedger} from './b-test-ledger';import {BTestRepository} from './b-test-repository';
import {createTestPrincipalBoundary} from './verified-principal';import {inspectTestFoundationPolicy,FOUNDATION_TEST_PROFILE} from './server-foundation-policy';import {PROJECT_INGEST_TEST_PROFILE} from './ingest-profile';
import { parseHeadingBudgetStatus, readHeadingPage, type createPilotHeadingProposal, type parseHeadingProposal } from '../ai/pilot-heading';
import type { createHeadingApproval } from '../ai/pilot-heading-approval';
import { HEADING_APPLY, HEADING_APPLY_PROFILE, HEADING_APPLY_MAX_BYTES,
 HEADING_BUDGET_PROFILE, HEADING_BUDGET_STATUS_ROUTE, HEADING_BUDGET_STATUS_PROFILE, type HeadingBudgetSnapshot,
 HEADING_PROPOSAL_ROUTE, HEADING_PROPOSAL_PROFILE, HEADING_PROPOSAL_MAX_BYTES } from '../../src/projects/heading-proposal.dto';
import { SHELL_WRITE } from '../../src/projects/site-shell.dto';
import { SITE_WRITE } from '../../src/projects/site-manifest.dto';
import { ADD_WEB_PAGE_DOCUMENT, LIST_WEB_PAGE_DOCUMENTS, READ_WEB_PAGE, isWebPageSave, WEB_PAGE_DOCUMENT_LIMIT } from '../../src/projects/web-page-repository.dto';
import {
 WEB_PAGE_HTTP_SCOPE, WEB_PAGE_WORKSPACE_HTTP_PATH, WEB_PAGE_WORKSPACE_HTTP_SCOPE, WEB_PAGE_WORKSPACE_OUTPUT_BYTES,
 isCWebOperation, isCWebWrite, webDecoder, webRepositoryOperation,
} from './c-test-web-page-policy';

export interface CWebAsset {
 readonly mediaType: string;
 readonly body: Buffer;
}

const diagnosticErrorCodes: ReadonlySet<string> = new Set([
 'C_ACCESS', 'C_BODY', 'C_CANCELLED', 'C_CAPACITY', 'C_COMMAND', 'C_INTERNAL', 'C_OUTPUT',
 'C_QUEUE', 'C_RECOVERY', 'C_SESSION', 'C_TIMEOUT', 'C_WORKER', 'D_NOT_READY',
]);

export interface CRequestDiagnostic {
 readonly operation: 'create-project' | 'update-metadata';
 readonly mode: 'command' | 'reconcile';
 readonly httpStatus: number | null;
 readonly errorCode: string | null;
 readonly durationMs: number;
 readonly queueMs: number;
 readonly queueDeadlineMs: number;
 readonly workerDispatched: boolean;
 readonly transactionStage: CStorageDiagnostic['stage'] | 'not-dispatched' | 'worker-dispatched';
 readonly sqlite: CStorageDiagnostic['sqlite'];
 readonly cas: 'not-run' | 'committed' | 'conflict' | 'undetermined';
 readonly reconciliation: 'not-requested' | 'confirmed' | 'not-confirmed';
}
export interface CTestOptions {readonly main?:string;readonly ledger?:string;readonly sessions?:CTestSessions;readonly diagnostics?:{
  readonly onQueued?:()=>void;
  readonly record:(entry:CRequestDiagnostic)=>void;
 };readonly beforeDispatch?:()=>Promise<void>;readonly beforeDelivery?:()=>Promise<void>;readonly fault?:()=>CJob['fault'];readonly dropCommittedOnce?:boolean;readonly webPageProfile?:{readonly assets?:ReadonlyMap<string,CWebAsset>;readonly dropEditResponseOnce?:boolean;readonly dropSiteResponseOnce?:boolean;readonly dropShellResponseOnce?:boolean;readonly port?:number;readonly workspace?:true;readonly site?:true;readonly components?:true;readonly headingProposal?:{
  readonly parse:typeof parseHeadingProposal;readonly propose:ReturnType<typeof createPilotHeadingProposal>;
  readonly budgetStatus?:(account:string,projectId:string,operationId?:string,confirmUnregistered?:boolean)=>HeadingBudgetSnapshot;
  readonly approval?:ReturnType<typeof createHeadingApproval>;
 };readonly browserAccess?:{readonly claim:(code:string)=>string|null;readonly resolve:(handle:string)=>string|null;readonly revoke?:(handle:string)=>void;
  readonly devPassword?:{readonly verify:(password:Uint8Array)=>Promise<'ok'|'denied'|'limited'|'unconfigured'>;readonly grantOwner:()=>string|null};
 };};}
/** No real auth, API routes or DATA_DIR: explicit disposable TEST bootstrap and loopback only. */
export async function startCTestHttp(options:CTestOptions={}) {
 const web=options.webPageProfile;
 const port=web?.port??0;
 if(port!==0&&(!Number.isInteger(port)||port<1024||port>65535))throw Error('C_LOOPBACK_PORT');
 const workspace=web?.workspace===true;
 const browserAccess=workspace?web?.browserAccess:undefined;
 const site=workspace&&web?.site===true;
 const components=site&&web?.components===true;
 const headingProposal=components?web?.headingProposal:undefined;
 const profile=components?'site-components-v1':site?'site-v1':workspace?'workspace-v1':web?true:undefined;
 const scope=workspace?WEB_PAGE_WORKSPACE_HTTP_SCOPE:web?WEB_PAGE_HTTP_SCOPE:'C_TEST_ONLY';
 const main=options.main?adoptBTestVolume(options.main):createBTestVolume('main'),volume=options.ledger?adoptBTestVolume(options.ledger):createBTestVolume('ledger'),ledger=new BTestLedger(volume),sessions=options.sessions??new CTestSessions();
 let repository:BTestRepository;const policy=inspectTestFoundationPolicy(FOUNDATION_TEST_PROFILE);if(policy.kind!=='test-policy-ready')throw Error('C_POLICY');
 const auth=createTestPrincipalBoundary(policy.policy,{now:Date.now,resolveSession:k=>sessions.resolve(k),resolveResource:(k,id)=>repository?.ownership(k,id)??null});if(auth.kind!=='test-boundary-ready')throw Error('C_AUTH');const boundary=auth.boundary;repository=new BTestRepository(main,ledger,boundary,Date.now,undefined,{webPageProfile:profile});
 const pages=new CTestPages();let active=0,peakActive=0,peakQueued=0,closed=false,dropped=false,origin='';const controllers=new Set<AbortController>(),tasks=new Set<Promise<void>>();
 type Waiter = { grant: () => boolean };
 const queue: Waiter[] = [];
 function release() {
  active--;
  while (queue.length && !queue[0].grant()) { /* Discard expired waiters before transferring this slot. */ }
 }
 function acquire(signal: AbortSignal, onQueued?: () => void): Promise<() => void> {
  if (signal.aborted || closed) return Promise.reject(new CFailure(503,'C_CANCELLED'));
  if (active < P.active) {
   active++; peakActive = Math.max(peakActive,active);
   return Promise.resolve(release);
  }
  if (queue.length >= P.queued) return Promise.reject(new CFailure(503,'C_CAPACITY'));
  const deadline = performance.now() + P.queueMs;
  return new Promise((resolve,reject) => {
   function remove() {
    const index = queue.indexOf(waiter);
    if (index < 0) return false;
    queue.splice(index,1);
    clearTimeout(timer);
    signal.removeEventListener('abort',cancel);
    return true;
   }
   function cancel() {
    if (remove()) reject(new CFailure(503,'C_QUEUE'));
   }
   const waiter: Waiter = { grant() {
    if (closed || signal.aborted || performance.now() >= deadline) {
     cancel();
     return false;
    }
    if (!remove()) return false;
    active++; peakActive = Math.max(peakActive,active);
    resolve(release);
    return true;
   }};
   function expire() {
    const remaining = deadline - performance.now();
    if (remaining > 0) timer = setTimeout(expire,Math.ceil(remaining));
    else cancel();
   }
   let timer = setTimeout(expire,P.queueMs);
   queue.push(waiter);
   signal.addEventListener('abort',cancel,{once:true});
   peakQueued = Math.max(peakQueued,queue.length);
   try { onQueued?.(); } catch { /* Diagnostic observers do not affect admission. */ }
  });
 }
 async function wait(hook:(()=>Promise<void>)|undefined,signal:AbortSignal){if(signal.aborted)cFail(504,'C_TIMEOUT');if(!hook)return;let abort=()=>{};try{await Promise.race([hook(),new Promise<never>((_,reject)=>{abort=()=>reject(new CFailure(504,'C_TIMEOUT'));signal.addEventListener('abort',abort,{once:true});})]);}finally{signal.removeEventListener('abort',abort);}if(signal.aborted)cFail(504,'C_TIMEOUT');}
 const send=(res:ServerResponse,status:number,body:string)=>{if(res.destroyed||res.writableEnded)return;res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Connection':'close'});res.end(body);};
 const error=(res:ServerResponse,status:number,code:string,outcome:'NOT_ADMITTED'|'UNKNOWN_OUTCOME'='UNKNOWN_OUTCOME')=>
  send(res,status,JSON.stringify({scope,error:code,outcome}));
 async function readBody(req:IncomingMessage,controller:AbortController,limit:number){
  const chunks:Buffer[]=[];let size=0;
  const ingress=setTimeout(()=>{controller.abort();req.destroy();},P.ingressMs);
  try{
   for await(const part of req){
    const chunk=Buffer.from(part);size+=chunk.byteLength;if(size>limit)cFail(413,'C_BODY');chunks.push(chunk);
   }
   return Buffer.concat(chunks,size);
  }finally{clearTimeout(ingress);}
 }
 async function handle(req:IncomingMessage,res:ServerResponse){
  const started=performance.now();
  let diagnosticOperation:CRequestDiagnostic['operation']|undefined;
  let diagnosticMode:CRequestDiagnostic['mode']='command';
  let queuedAt:number|undefined,queueMs=0,httpStatus:number|null=null,errorCode:string|null=null;
  let transactionStage:CRequestDiagnostic['transactionStage']='not-dispatched';
  let sqlite:CRequestDiagnostic['sqlite']=null,cas:CRequestDiagnostic['cas']='not-run';
  let reconciliation:CRequestDiagnostic['reconciliation']='not-requested';
  let browserWrite=false;
  const controller=new AbortController(),signal=controller.signal;controllers.add(controller);const timer=setTimeout(()=>controller.abort(),P.totalMs);req.pause();req.once('aborted',()=>controller.abort());res.once('close',()=>{if(!res.writableFinished)controller.abort();});let leave:(()=>void)|undefined;
  try{
   const seen=new Set<string>();for(let i=0;i<req.rawHeaders.length;i+=2){const name=req.rawHeaders[i].toLowerCase();if(seen.has(name))cFail(400,'C_HEADER');seen.add(name);}
   if(req.headers.host!==origin.slice(7)||req.headers.forwarded||Object.keys(req.headers).some(k=>k.startsWith('x-forwarded-'))||req.headers.origin&&req.headers.origin!==origin)cFail(403,'C_ORIGIN');
   const target=req.url??'';let query:CQuery|null=null,mode:CJob['mode']='command',operation:CJob['operation'];
   const sessionRoute=WEB_PAGE_WORKSPACE_HTTP_PATH+'/session/';
   const requestingProposal=Boolean(headingProposal&&target===HEADING_PROPOSAL_ROUTE);
   const budgetStatus=headingProposal?.budgetStatus;
   const checkingBudget=Boolean(budgetStatus&&target===HEADING_BUDGET_STATUS_ROUTE);
   const approvalGate=headingProposal?.approval;
   const applying=Boolean(approvalGate&&target===WEB_PAGE_WORKSPACE_HTTP_PATH+'/commands/'+HEADING_APPLY);
   const checkingApproval=Boolean(approvalGate&&target===WEB_PAGE_WORKSPACE_HTTP_PATH+'/status/'+HEADING_APPLY);
   const recoveringApproval=Boolean(approvalGate&&target===WEB_PAGE_WORKSPACE_HTTP_PATH+'/recovery/'+HEADING_APPLY);
   const approvalRequest=applying||checkingApproval||recoveringApproval;
   const bodyLimit=requestingProposal||checkingBudget?HEADING_PROPOSAL_MAX_BYTES:approvalRequest?HEADING_APPLY_MAX_BYTES:P.bodyBytes;
   if(browserAccess&&target===sessionRoute+'dev-password'){
    if(req.method==='GET'){
     if(req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0')cFail(400,'C_GET_BODY');
     send(res,200,JSON.stringify({scope,available:Boolean(browserAccess.devPassword)}));return;
    }
    if(req.method!=='POST'||!browserAccess.devPassword)cFail(405,'C_METHOD');
    if(req.headers.origin!==origin)cFail(403,'C_ORIGIN');
    if(req.headers['content-type']!=='text/plain'||req.headers['content-encoding']||req.headers['transfer-encoding'])cFail(415,'C_MEDIA');
    const length=req.headers['content-length'];
    if(!length||!/^[1-9][0-9]{0,2}$/.test(length)||Number(length)>256)cFail(400,'C_PASSWORD_LENGTH');
    leave=await acquire(signal);
    const password=await readBody(req,controller,256);
    try {
     if(password.length!==Number(length))cFail(400,'C_PASSWORD_LENGTH');
     const result=await browserAccess.devPassword.verify(password);
     if(signal.aborted||closed)cFail(503,'C_CANCELLED');
     if(result==='unconfigured')cFail(503,'C_PASSWORD_SETUP');
     if(result==='limited')cFail(429,'C_PASSWORD_LIMIT');
     if(result!=='ok')cFail(401,'C_SESSION');
     const handle=browserAccess.devPassword.grantOwner();
     if(!handle)cFail(503,'C_SESSION_CAPACITY');
     const token=browserAccess.resolve(handle),lease=token&&sessions.get(token);
     if(!lease)cFail(401,'C_SESSION');
     const accountTag=createHash('sha256').update(scope+'\0'+lease.account).digest('hex');
     send(res,200,JSON.stringify({scope,handle,accountTag}));return;
    }finally{password.fill(0);}
   }
   if(browserAccess?.revoke&&target===sessionRoute+'logout'){
    if(req.method!=='POST')cFail(405,'C_METHOD');
    if(req.headers.origin!==origin)cFail(403,'C_ORIGIN');
    if(req.headers['content-encoding']||req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0')cFail(400,'C_LOGOUT_BODY');
    const bearer=req.headers.authorization;
    if(typeof bearer!=='string'||!/^Bearer zb_[0-9a-f]{32}$/.test(bearer))cFail(401,'C_SESSION');
    browserAccess.revoke(bearer.slice(7));
    send(res,200,JSON.stringify({scope,revoked:true}));return;
   }
   if(browserAccess&&target===sessionRoute+'claim'){
    if(req.method!=='POST')cFail(405,'C_METHOD');
    if(req.headers.origin!==origin)cFail(403,'C_ORIGIN');
    if(req.headers['content-type']!=='text/plain'||req.headers['content-encoding']||req.headers['transfer-encoding'])cFail(415,'C_MEDIA');
    if(req.headers['content-length']!=='35')cFail(400,'C_CLAIM_LENGTH');
    leave=await acquire(signal);
    const code=(await readBody(req,controller,35)).toString('latin1');
    if(signal.aborted)cFail(504,'C_TIMEOUT');
    if(!/^zc_[0-9a-f]{32}$/.test(code))cFail(401,'C_SESSION');
    const handle=browserAccess.claim(code);
    if(!handle)cFail(401,'C_SESSION');
    const token=browserAccess.resolve(handle),lease=token&&sessions.get(token);
    if(!lease)cFail(401,'C_SESSION');
    // Stable only for the two synthetic accounts. The tag is never used for authorization.
    const accountTag=createHash('sha256').update(scope+'\0'+lease.account).digest('hex');
    send(res,200,JSON.stringify({scope,handle,accountTag}));return;
   }
   const asset=web&&req.method==='GET'?web.assets?.get(target):undefined;
   if(asset){
    if(req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0')cFail(400,'C_GET_BODY');
    // Let the bodyless request complete before cleanup can close the shared socket.
    req.resume();
    await finished(req,{cleanup:true,signal});
    res.writeHead(200,{'Content-Type':asset.mediaType,'Content-Length':String(asset.body.length),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
     'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
      +(browserAccess?"font-src 'self'; ":"")+"connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
     'Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Cross-Origin-Resource-Policy':'same-origin','Connection':'close'});
    res.end(asset.body);return;
   }
   if(req.method==='GET'&&!web){query=readCQuery(target);operation=query.operation;mode='read';if(req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0')cFail(400,'C_GET_BODY');}
   else if(req.method==='POST'){
    let decoder:string=PROJECT_INGEST_TEST_PROFILE.id;
    if(requestingProposal){
     operation=READ_WEB_PAGE;
     decoder=budgetStatus?HEADING_BUDGET_PROFILE:HEADING_PROPOSAL_PROFILE;
    }else if(checkingBudget){
     operation=READ_WEB_PAGE;
     decoder=HEADING_BUDGET_STATUS_PROFILE;
    }else if(approvalRequest){
     operation=READ_WEB_PAGE;
     mode=recoveringApproval?'recover':checkingApproval?'reconcile':'command';
     browserWrite=Boolean(browserAccess)&&applying;
     decoder=HEADING_APPLY_PROFILE;
    }else{
     const match=web
      ? (workspace
        ? /^\/c-test\/web-page\/v2\/(commands|status|recovery)\/([a-z0-9-]+)$/.exec(target)
        : /^\/c-test\/web-page\/v1\/(commands|status)\/([a-z0-9-]+)$/.exec(target))
      : /^\/c-test\/v1\/(commands|status)\/([a-z-]+)$/.exec(target);
     if(!match)cFail(400,'C_TARGET');
     mode=match[1]==='recovery'?'recover':match[1]==='status'?'reconcile':'command';
     if(web){
      if(!isCWebOperation(match[2],workspace,site,components))cFail(400,'C_TARGET');
      operation=match[2];if(mode!=='command'&&!isCWebWrite(operation))cFail(400,'C_OPERATION');
      browserWrite=Boolean(browserAccess)&&mode==='command'&&isCWebWrite(operation);
      decoder=webDecoder(operation)??decoder;
     }else{
      if(!isCOperation(match[2]))cFail(400,'C_TARGET');
      operation=match[2];if(mode==='reconcile'&&!isCWrite(operation))cFail(400,'C_OPERATION');
      if(['read-project','list-projects','list-revisions'].includes(operation))cFail(405,'C_USE_GET');
     }
    }
    if(req.headers.origin!==origin)cFail(403,'C_ORIGIN');if(req.headers['x-test-decoder-profile']!==decoder)cFail(422,'C_PROFILE');if(!['application/json','application/json; charset=utf-8'].includes(String(req.headers['content-type']))||req.headers['content-encoding']&&req.headers['content-encoding']!=='identity')cFail(415,'C_MEDIA');
    const length=req.headers['content-length'];if(length!==undefined&&(!/^(0|[1-9][0-9]*)$/.test(length)||Number(length)>bodyLimit))cFail(413,'C_BODY');if(req.headers['transfer-encoding']&&req.headers['transfer-encoding']!=='chunked')cFail(400,'C_FRAMING');
   }else cFail(405,'C_METHOD');
   if(options.diagnostics&&!web&&(operation==='create-project'||operation==='update-metadata')){
    diagnosticOperation=operation;
    diagnosticMode=mode==='reconcile'?'reconcile':'command';
    if(diagnosticMode==='reconcile')reconciliation='not-confirmed';
   }
   const bearer=req.headers.authorization;
   const pattern=browserAccess?/^Bearer zb_[0-9a-f]{32}$/:/^Bearer ct_[0-9a-f]{32}$/;
   if(typeof bearer!=='string'||!pattern.test(bearer))cFail(401,'C_SESSION');
   const token=browserAccess?browserAccess.resolve(bearer.slice(7)):bearer.slice(7);
   if(!token)cFail(401,'C_SESSION');
   const lease=sessions.get(token);if(!lease)cFail(401,'C_SESSION');
   const captured=boundary.capture(lease.key);if(captured.kind!=='test-principal-captured')cFail(401,'C_SESSION');
   try{
    leave=await acquire(signal,diagnosticOperation?()=>{
     queuedAt=performance.now();
     options.diagnostics?.onQueued?.();
    }:undefined);
   }finally{if(queuedAt!==undefined)queueMs=Math.round(performance.now()-queuedAt);}
   if(!sessions.current(token,lease))cFail(401,'C_SESSION');
   const bytes=mode==='read'?new Uint8Array(0):await readBody(req,controller,bodyLimit);
   const proposal=requestingProposal?headingProposal?.parse(bytes,Boolean(budgetStatus)):undefined;
   if(proposal?.kind==='invalid')cFail(400,'C_COMMAND');
   if(proposal?.kind==='unsupported-prompt'){
    send(res,422,JSON.stringify({scope,result:{kind:'rejected',code:'UNSUPPORTED_PROMPT'}}));return;
   }
   await wait(options.beforeDispatch,signal);if(!sessions.current(token,lease))cFail(401,'C_SESSION');if(signal.aborted)cFail(504,'C_TIMEOUT');
   if(web&&(!repository.current()||ledger.meta().mode!=='ACTIVE'))cFail(503,'C_RECOVERY');
   if(checkingBudget&&budgetStatus){
    const query=parseHeadingBudgetStatus(bytes);
    if(!query)cFail(400,'C_COMMAND');
    const grant=boundary.authorize(captured.principal,'read-project',[
     {kind:'project',id:query.projectId,projectId:null},
    ],'dispatch');
    if(grant.kind!=='test-authorized'||!boundary.canDeliver(grant.delivery,lease.key))cFail(403,'C_ACCESS');
    let budget:HeadingBudgetSnapshot;
    try{budget=budgetStatus(grant.accountId,query.projectId,query.operationId,query.confirmUnregistered);}
    catch{cFail(503,'C_RECOVERY');}
    send(res,200,JSON.stringify({scope,result:budget.status,budget}));return;
   }
   const worker=(operation:CJob['operation'],mode:CJob['mode'],bytes:Uint8Array, fault:CJob['fault'])=>runCTestWorker({
    main:main.directory,ledger:volume.directory,account:lease.account,expires:lease.expires,state:lease.state,
    operation,mode,bytes,project:query?.project??null,target:query?.target??'',fault,webPageProfile:profile,
    diagnostic:diagnosticOperation?true:undefined,
   },signal);
   let workerBytes=proposal?.kind==='read'?proposal.bytes:bytes;
   if(approvalGate&&approvalRequest){
    const approval=approvalGate.inspect(bytes,lease.account,!applying);
    if(!approval)cFail(400,'C_COMMAND');
    if(applying&&approval.expired){
     send(res,422,JSON.stringify({scope,result:{kind:'invalid',code:'APPROVAL_EXPIRED'}}));return;
    }
    const read=JSON.parse((await worker(READ_WEB_PAGE,'command',readHeadingPage(approval.ticket.pin),'none')).body);
    if(!sessions.current(token,lease))cFail(401,'C_SESSION');
    if(!cRecord(read))cFail(503,'C_INTERNAL');
    if(read.kind==='denied')cFail(403,'C_ACCESS');
    if(read.kind!=='web-page')cFail(503,'C_RECOVERY');
    const approved=approvalGate.command(approval,read);
    if(!approved)cFail(400,'C_COMMAND');
    if(applying&&Date.now()>=approval.ticket.expiresAt){
     send(res,422,JSON.stringify({scope,result:{kind:'invalid',code:'APPROVAL_EXPIRED'}}));return;
    }
    operation=approved.operation;
    workerBytes=approved.bytes;
   }
   transactionStage='worker-dispatched';
   if(diagnosticOperation==='update-metadata'&&mode==='command')cas='undetermined';
   const reply=await worker(operation,mode,workerBytes,options.fault?.()??'none');
   if(reply.diagnostic){transactionStage=reply.diagnostic.stage;sqlite=reply.diagnostic.sqlite;}
   const result:unknown=JSON.parse(reply.body);if(!cRecord(result)||typeof result.kind!=='string')cFail(503,'C_INTERNAL');
   if(diagnosticOperation==='update-metadata'&&mode==='command'){
    if(result.kind==='committed')cas='committed';
    if(result.kind==='conflict'&&result.reason==='EXPECTED_REVISION_MISMATCH')cas='conflict';
   }
   if(result.kind==='denied')cFail(403,'C_ACCESS');
   // A grant and current session key remain local; a B result itself is not delivery authority.
   const authority=operation===ADD_WEB_PAGE_DOCUMENT?webRepositoryOperation(operation):operation;
   const delivery=boundary.authorize(captured.principal,authority,reply.refs,'dispatch');if(delivery.kind!=='test-authorized')cFail(401,'C_SESSION');
   const receipt=web&&(result.kind==='committed'||result.kind==='operation-recovered')&&cRecord(result.receipt)?result.receipt:null;
   const resourceDeliveries: (typeof delivery.delivery)[]=[];
   function bindRevision(revision: unknown, projectId: unknown) {
    if(typeof projectId!=='string'||!cRecord(revision)||revision.projectId!==projectId||typeof revision.id!=='string')cFail(503,'C_INTERNAL');
    const grant=boundary.authorize(capturedPrincipal,READ_WEB_PAGE,[
     {kind:'project',id:projectId,projectId:null},{kind:'revision',id:revision.id,projectId},
    ],'dispatch');
    if(grant.kind!=='test-authorized')cFail(401,'C_SESSION');
    resourceDeliveries.push(grant.delivery);
   }
   const capturedPrincipal=captured.principal;
   if(receipt)bindRevision(receipt.revision,receipt.projectId);
   if(operation===LIST_WEB_PAGE_DOCUMENTS&&result.kind==='web-page-list'){
    if(!Array.isArray(result.documents)||result.documents.length>WEB_PAGE_DOCUMENT_LIMIT||typeof result.truncated!=='boolean')cFail(503,'C_OUTPUT');
    for(const value of result.documents){
     if(!cRecord(value)||!cRecord(value.revision))cFail(503,'C_INTERNAL');
     bindRevision(value.revision,value.revision.projectId);
    }
   }
   const canDeliver=()=>sessions.current(token,lease)&&boundary.canDeliver(delivery.delivery,lease.key)
    &&resourceDeliveries.every(grant=>boundary.canDeliver(grant,lease.key));
   await wait(options.beforeDelivery,signal);
   // Recheck before even computing cursor/output diagnostics after an await.
   if(!canDeliver())cFail(401,'C_SESSION');
   if(web&&(!repository.current()||ledger.meta().mode!=='ACTIVE'))cFail(503,'C_RECOVERY');
   if(proposal?.kind==='read'&&headingProposal){
    const revision=proposal.pin.projectRevision;
    const fresh=()=>repository.matchesActiveProjectHead(delivery.accountId,revision.projectId,revision.id,revision.integrity.value);
    const stale={kind:'rejected',code:'STALE_BASE'} as const;
    const suggested=fresh()?await headingProposal.propose(proposal.pin,result,delivery.accountId,proposal.operationId):stale;
    if(!canDeliver())cFail(401,'C_SESSION');
    if(!repository.current()||ledger.meta().mode!=='ACTIVE')cFail(503,'C_RECOVERY');
    if(signal.aborted)cFail(504,'C_TIMEOUT');
    let checked=fresh()?suggested:stale;
    let budget:HeadingBudgetSnapshot|undefined;
    if(budgetStatus&&proposal.operationId){
     try{budget=budgetStatus(delivery.accountId,revision.projectId,proposal.operationId);}
     catch{
      // A settled outcome may exist even if a snapshot cannot be read yet.
      if(checked.kind==='proposal')checked={kind:'rejected',code:'AI_STATUS_REQUIRED'};
     }
     if(checked.kind==='proposal'&&budget?.status.state!=='SETTLED'&&budget?.status.state!=='RELEASED'){
      checked={kind:'rejected',code:'AI_STATUS_REQUIRED'};
     }
    }
    if(checked.kind==='proposal'&&approvalGate){
     const ticket=approvalGate.issue(delivery.accountId,checked,result);
     if(!ticket)checked={kind:'rejected',code:'INVALID_CANDIDATE'};
     else {
      send(res,200,JSON.stringify({scope,result:{...checked,ticket},budget}));return;
     }
    }
    send(res,checked.kind==='proposal'?200:checked.code==='STALE_BASE'||checked.code==='AI_OPERATION_CONFLICT'?409
     :checked.code==='AI_BUDGET_UNAVAILABLE'||checked.code==='AI_STATUS_REQUIRED'||checked.code==='AI_SCOPE_BLOCKED'?503
     :checked.code==='AI_BUDGET_EXHAUSTED'||checked.code==='AI_NOT_ADMITTED'||checked.code==='AI_ADMISSION_REFUSED'?429:422,JSON.stringify({scope,result:checked,budget}));
    return;
   }
   const body=query?pages.page(delivery.accountId,query,reply.body,JSON.stringify(ledger.meta())):reply.body;
   const output='{"scope":'+JSON.stringify(scope)+',"result":'+body+'}';if(Buffer.byteLength(output)>(operation===LIST_WEB_PAGE_DOCUMENTS?WEB_PAGE_WORKSPACE_OUTPUT_BYTES:P.outputBytes))cFail(503,'C_OUTPUT');
   if(!canDeliver())cFail(401,'C_SESSION');if(signal.aborted)cFail(504,'C_TIMEOUT');
   const edit=isWebPageSave(operation)&&mode==='command'&&receipt?.replayed===false&&reply.webPageEdit===true;
   const siteEdit=operation===SITE_WRITE&&mode==='command'&&receipt?.replayed===false;
   const shellEdit=operation===SHELL_WRITE&&mode==='command'&&receipt?.replayed===false;
   if(result.kind==='committed'&&(options.dropCommittedOnce||web?.dropEditResponseOnce&&edit||web?.dropSiteResponseOnce&&siteEdit||web?.dropShellResponseOnce&&shellEdit)&&!dropped){dropped=true;errorCode='C_REPLY_DROPPED';res.destroy();return;}
   const status=result.kind==='receipt-expired'?410:result.kind==='conflict'?409:result.kind==='invalid'?422
    :result.kind==='unavailable'||result.kind==='unknown-outcome'?503:200;
   // No awaits between the final delivery check and res.end.
   if(!res.destroyed&&!res.writableEnded){
    httpStatus=status;
    if(mode==='reconcile'&&result.kind==='committed')reconciliation='confirmed';
   }
   if(result.kind==='conflict'){
    if(result.reason==='EXPECTED_REVISION_MISMATCH'||result.reason==='IDEMPOTENCY_KEY_REUSED')errorCode=result.reason;
   }else if(result.kind==='unknown-outcome')errorCode='B_UNKNOWN_OUTCOME';
   else if(result.kind==='unavailable')errorCode='B_UNAVAILABLE';
   send(res,status,output);
  }catch(e){
   const status=e instanceof CFailure?e.status:503;
   const code=e instanceof CFailure?e.code:'C_INTERNAL';
   errorCode=diagnosticErrorCodes.has(code)?code:'C_INTERNAL';
   if(!res.destroyed&&!res.writableEnded)httpStatus=status;
   const rejectedBeforeStorage=browserWrite&&transactionStage==='not-dispatched'&&(
    status===401&&code==='C_SESSION'||status===503&&(code==='C_CAPACITY'||code==='C_QUEUE'));
   error(res,status,code,rejectedBeforeStorage?'NOT_ADMITTED':'UNKNOWN_OUTCOME');
  }finally{
   clearTimeout(timer);controller.abort();controllers.delete(controller);leave?.();if(!req.complete)req.destroy();
   if(diagnosticOperation){
    try{
     options.diagnostics?.record({operation:diagnosticOperation,mode:diagnosticMode,httpStatus,errorCode,
      durationMs:Math.round(performance.now()-started),queueMs,queueDeadlineMs:P.queueMs,workerDispatched:transactionStage!=='not-dispatched',transactionStage,sqlite,cas,reconciliation});
    }catch{/* Diagnostics are separate from transport and storage outcomes. */}
   }
  }
 }
 const server=createServer({maxHeaderSize:P.headerBytes,connectionsCheckingInterval:100},(req,res)=>{const task=handle(req,res);tasks.add(task);void task.finally(()=>tasks.delete(task));});server.maxConnections=P.connections;server.headersTimeout=1000;server.requestTimeout=P.totalMs;server.maxRequestsPerSocket=1;
 server.on('clientError',(_e,socket)=>{socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');});
 try {
  await new Promise<void>((resolve,reject)=>{
   server.once('error',reject);
   server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve();});
  });
 } catch (error) {
  repository.close();ledger.close();throw error;
 }
 const addr=server.address();
 if(!addr||typeof addr==='string')throw Error('C_LOOPBACK');
 origin='http://127.0.0.1:'+addr.port;
 return {url:origin,sessions,repository,ledger,main,volume,stats:()=>({active,queued:queue.length,peakActive,peakQueued}),async close(){closed=true;for(const c of controllers)c.abort();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await Promise.allSettled([...tasks]);repository.close();ledger.close();}};
}
