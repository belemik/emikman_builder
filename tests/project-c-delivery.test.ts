import type {CRequestDiagnostic} from '../server/projects/c-test-http';
import {C_TEST_PROFILE as P} from '../server/projects/c-test-policy';
import test from 'node:test';import assert from 'node:assert/strict';
import {startCTestHttp,createRequest,A,B,post,get,counts,sleep} from './fixtures/c-test-support';
test('C mandatory N-01: revoke after durable commit; no receipt disclosed; fresh session reconciles',async()=>{let revoke=true;const h=await startCTestHttp({fault:()=>revoke?'revoke-after-commit':'none'});try{const t=h.sessions.issue(A),body=createRequest();const res=await post(h,t,'create-project',body);assert.equal(res.status,401);assert.equal(res.data.outcome,'UNKNOWN_OUTCOME');assert.ok(!JSON.stringify(res.data).includes('prj_'));assert.deepEqual(counts(h),[1,1,1,1,1]);revoke=false;const fresh=h.sessions.issue(A);const status=await post(h,fresh,'create-project',body,'status');assert.equal(status.status,200);assert.equal(status.data.result.receipt.replayed,true);assert.deepEqual(counts(h),[1,1,1,1,1]);}finally{await h.close();}});
for(const action of ['revoke','switch'] as const)test('C late '+action+' after await denies result, preserves commit',async()=>{let token='',enabled=true;let h:Awaited<ReturnType<typeof startCTestHttp>>;h=await startCTestHttp({beforeDelivery:async()=>{await sleep(1);if(enabled){if(action==='revoke')h.sessions.revoke(token);else h.sessions.switchAccount(token,B);}}});try{token=h.sessions.issue(A);const body=createRequest();assert.equal((await post(h,token,'create-project',body)).status,401);assert.deepEqual(counts(h),[1,1,1,1,1]);enabled=false;const fresh=h.sessions.issue(A);assert.equal((await post(h,fresh,'create-project',body,'status')).status,200);}finally{await h.close();}});
test('C three sessions share account safely; revoking one does not revoke others; foreign access denied',async()=>{const h=await startCTestHttp();try{const [a,b,c]=[h.sessions.issue(A),h.sessions.issue(A),h.sessions.issue(A)],foreign=h.sessions.issue(B);const one=await post(h,a,'create-project',createRequest('one','One'));const two=await post(h,b,'create-project',createRequest('two','Two'));assert.equal(one.status,200);assert.equal(two.status,200);const list=await get(h,c);assert.equal(list.data.result.projects.length,2);assert.equal((await get(h,foreign)).data.result.projects.length,0);assert.equal((await get(h,foreign,`/c-test/v1/projects/${one.data.result.receipt.projectId}?version=1`)).status,403);h.sessions.revoke(a);assert.equal((await get(h,a)).status,401);assert.equal((await get(h,b)).status,200);assert.equal((await get(h,c)).status,200);}finally{await h.close();}});
test('C queue bounds, queue expiry and revocation after queue do not execute',async()=>{let enter=()=>{},release=()=>{};const entered=new Promise<void>(r=>enter=r),gate=new Promise<void>(r=>release=r);const h=await startCTestHttp({beforeDispatch:async()=>{enter();await gate;}});try{const a=h.sessions.issue(A),b=h.sessions.issue(A);const first=post(h,a,'create-project',createRequest('first'));await entered;const queued=post(h,b,'create-project',createRequest('queued'));const queued2=post(h,a,'create-project',createRequest('queued2'));await sleep(30);const full=await post(h,a,'create-project',createRequest('full'));assert.equal(full.status,503);h.sessions.revoke(b);const [q1,q2]=await Promise.all([queued,queued2]);assert.equal(q1.status,503);assert.equal(q2.status,503);release();assert.equal((await first).status,200);assert.deepEqual(counts(h),[1,1,1,1,1]);assert.equal(h.stats().peakActive,1);assert.equal(h.stats().peakQueued,2);}finally{release();await h.close();}});
test('C cancellation while waiting before dispatch prevents execution',async()=>{let enter=()=>{},release=()=>{};const entered=new Promise<void>(r=>enter=r),gate=new Promise<void>(r=>release=r);const h=await startCTestHttp({beforeDispatch:async()=>{enter();await gate;}});try{const t=h.sessions.issue(A),controller=new AbortController();const pending=fetch(h.url+'/c-test/v1/projects?version=1',{headers:{Authorization:'Bearer '+t},signal:controller.signal});await entered;controller.abort();await assert.rejects(pending);await sleep(20);release();await sleep(20);assert.deepEqual(counts(h),[0,0,0,0,0]);}finally{release();await h.close();}});

// Hold the first request after its worker has finished. Start measuring only
// when the second request is actually in the HTTP queue.
function barrier() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}
for (const scenario of ['lease', 'CAS', 'late Create'] as const) {
  const title = {lease:'revoked queued lease is checked on grant before any operation',
    CAS:'concurrent shared-account CAS produces one revision and one conflict',
    'late Create':'late Create is rejected when the event loop resumes before its timer'};
  test('C ' + title[scenario], async () => {
    const delivering = barrier(), release = barrier(), queued = barrier();
    const trace: CRequestDiagnostic[] = [];
    let hold = false;
    const h = await startCTestHttp({
      beforeDelivery: async () => {
        if (hold) { hold = false; delivering.open(); await release.promise; }
      },
      diagnostics: {record: entry => trace.push(entry), onQueued: queued.open},
    });
    try {
      const a = h.sessions.issue(A), b = h.sessions.issue(A);
      let command = 'create-project', firstBody: object = createRequest('first'), secondBody: object = createRequest('second');
      if (scenario === 'CAS') {
        const initial = (await post(h,a,command,createRequest('cas-start'))).data.result.receipt;
        const base = {dtoVersion:'1.0.0',modelId:'zarya.project-envelope',modelVersion:'1.0.0',
          registry:{id:'zarya.project-definitions',version:'1.1.0-draft.1'},projectId:initial.projectId,
          expectedRevision:initial.revision,metadata:createRequest().metadata};
        command = 'update-metadata';
        firstBody = {...base,idempotencyKey:'cas-a'};
        secondBody = {...base,idempotencyKey:'cas-b'};
      }
      hold = true;
      const first = post(h,a,command,firstBody);
      await delivering.promise;
      const second = post(h,b,command,secondBody);
      await queued.promise;
      if (scenario === 'lease') h.sessions.revoke(b);
      if (scenario === 'late Create') {
        // Suspend only this test's event loop. The grant microtask runs before
        // the overdue timer, as it did in the CI trace.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,P.queueMs + 30);
      }
      release.open();
      const [one,two] = await Promise.all([first,second]);
      const diagnostic = JSON.stringify(trace);
      assert.equal(one.status,200,diagnostic);
      if (scenario === 'CAS') {
        assert.equal(two.status,409,diagnostic);
        assert.equal(two.data.result.reason,'EXPECTED_REVISION_MISMATCH');
        assert.deepEqual(counts(h),[1,2,2,2,2]);
      } else {
        assert.equal(two.status,scenario === 'lease' ? 401 : 503,diagnostic);
        assert.equal(two.data.error,scenario === 'lease' ? 'C_SESSION' : 'C_QUEUE');
        assert.ok(trace.some(t=>t.httpStatus===two.status && t.transactionStage==='not-dispatched'),diagnostic);
        assert.deepEqual(counts(h),[1,1,1,1,1]);
      }
      assert.equal(h.stats().queued,0);
      assert.equal((await post(h,a,'create-project',createRequest('next'))).status,200);
    } finally { release.open(); await h.close(); }
  });
}
test('C cancellation terminates active worker and releases capacity',async()=>{const h=await startCTestHttp({fault:()=> 'spin'});try{const t=h.sessions.issue(A),controller=new AbortController();const pending=fetch(h.url+'/c-test/v1/projects?version=1',{headers:{Authorization:'Bearer '+t},signal:controller.signal});for(let i=0;i<20&&h.stats().active===0;i++)await sleep(10);assert.equal(h.stats().active,1);controller.abort();await assert.rejects(pending);for(let i=0;i<50&&h.stats().active!==0;i++)await sleep(10);assert.equal(h.stats().active,0);assert.deepEqual(counts(h),[0,0,0,0,0]);}finally{await h.close();}});
test('C late revocation on replay never discloses stored receipt',async()=>{let revoke=false,token='';const h=await startCTestHttp({beforeDelivery:async()=>{if(revoke)h.sessions.revoke(token);}});try{token=h.sessions.issue(A);const body=createRequest('replay-late');assert.equal((await post(h,token,'create-project',body)).status,200);revoke=true;const denied=await post(h,token,'create-project',body);assert.equal(denied.status,401);assert.ok(!JSON.stringify(denied.data).includes('receipt'));assert.deepEqual(counts(h),[1,1,1,1,1]);}finally{await h.close();}});

test('C revoked cursor request is denied before list-change diagnostic can be disclosed',async()=>{let revoke=false,token='';const h=await startCTestHttp({beforeDelivery:async()=>{if(revoke)h.sessions.revoke(token);}});try{token=h.sessions.issue(A);for(let i=0;i<2;i++)await post(h,token,'create-project',createRequest('cursor-deny-'+i));const cursor=(await get(h,token,'/c-test/v1/projects?version=1&limit=1')).data.result.nextCursor;await post(h,token,'create-project',createRequest('cursor-change'));revoke=true;const denied=await get(h,token,'/c-test/v1/projects?version=1&limit=1&cursor='+cursor);assert.equal(denied.status,401);assert.equal(denied.data.error,'C_SESSION');assert.ok(!JSON.stringify(denied.data).includes('C_LIST_CHANGED'));}finally{await h.close();}});
