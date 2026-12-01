import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {randomUUID,createHmac} from 'node:crypto';
import {install} from '../integrations/meta-uploader/growth-local-bridge.mjs';

test('personal launch binds browser and employee; replay, logout, role change and foreign writes fail closed',async t=>{
  const file=join(mkdtempSync(join(tmpdir(),'workspace-link-')),'bridge.json');
  const origin='https://company.test:3001',host=new URL(origin).host;
  const sid='b'.repeat(64),secret='e'.repeat(64);
  const mac=value=>createHmac('sha256',secret).update(value).digest('hex');
  const write=(path,data)=>writeFileSync(path,JSON.stringify(data),{mode:0o600});
  write(file,{workspaceOrigin:origin,origin:'http://127.0.0.1:18761',secret});
  write(file+'.users',{used:{},sessions:{alice:{cookie:'meta_session=fixture',until:Date.now()+60000},growth:{cookie:'meta_session=growth-fixture',until:Date.now()+60000}}});
  let handler,me={username:'alice',sessionId:'active',role:'operator'};
  const server=Object.assign(new EventEmitter(),{listening:false});
  install({httpServer:server,middlewares:{use:f=>{handler=f;}}},file);
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.equal(url,'http://127.0.0.1:8081/api/center/me');
    assert.deepEqual(opts.headers,{cookie:'center_session='+sid});
    return Response.json(me,{status:me?200:401});
  });
  function link(change={}) {
    const p=Buffer.from(JSON.stringify({purpose:'workspace',id:randomUUID(),username:'alice',binding:mac('device:'+sid),until:Date.now()+60000,...change})).toString('base64url');
    return '/growth-workspace?ticket='+p+'.'+mac(p);
  }
  const call=(url,cookie='center_session='+sid,method='GET',source=origin)=>new Promise(resolve=>{
    const req={url,method,headers:{host,cookie,origin:source},rawHeaders:['Cookie',cookie],socket:{encrypted:true}};
    let status,headers;handler(req,{writeHead(s,h){status=s;headers=h;},end(){resolve({status,headers});}},()=>resolve({status:200,forwarded:req.headers.cookie}));
  });
  const url=link();
  assert.equal((await call(url,'center_session='+'c'.repeat(64))).status,401);
  assert.equal((await call(link({until:Date.now()-1}))).status,401);
  assert.equal((await call(link({username:'growth'}))).status,401);
  assert.equal((await call(link({purpose:'bind'}))).status,401);
  assert.equal((await call(url.replace('/growth-workspace','/growth-center-link'))).status,403);
  const first=await call(url);assert.equal(first.status,303);assert.equal(first.headers.Location,'/');
  assert.ok(!JSON.stringify(first.headers).includes('fixture'));
  assert.equal((await call(url)).status,401);
  const cookie=first.headers['Set-Cookie'][0].split(';')[0]+'; center_session='+sid;
  assert.equal((await call('/api/meta/status',cookie)).forwarded,'meta_session=fixture');
  assert.equal((await call('/api/meta/upload',cookie,'POST','https://wrong.test')).status,403);
  assert.equal((await call('/api/tiktok/status',cookie)).forwarded,cookie);
  me={...me,username:'bob'};assert.equal((await call('/api/meta/status',cookie)).status,401);
  me={...me,username:'growth'};
  assert.equal((await call('/api/meta/status',cookie)).status,401);
  const own=await call(link({username:'growth'}));assert.equal(own.status,303);
  const ownCookie=own.headers['Set-Cookie'][0].split(';')[0]+'; center_session='+sid;
  assert.equal((await call('/api/meta/status',ownCookie)).forwarded,'meta_session=growth-fixture');
  me={...me,role:'designer'};assert.equal((await call('/api/meta/status',ownCookie)).status,401);
  me={username:'alice',sessionId:'active',role:'designer'};assert.equal((await call('/api/meta/status',cookie)).status,401);
  me=null;assert.equal((await call('/api/meta/status',cookie)).status,401);
  assert.equal((await call('/api/meta/status','meta_session=direct')).forwarded,'meta_session=direct');
});
