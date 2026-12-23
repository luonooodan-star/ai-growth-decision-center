import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  statSync,
  copyFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test(
  'company Mac validates system credentials before atomic replacement',
  { skip: process.platform !== 'darwin' },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'meta-system-'));
    try {
      const dir = join(root, 'scripts/company-mac');
      mkdirSync(dir, { recursive: true });
      for (const file of ['setup-meta-system.zsh', 'save-meta-system.mjs'])
        copyFileSync(join('scripts/company-mac', file), join(dir, file));
      const fake = join(root, 'mock.cjs');
      writeFileSync(
        fake,
        `global.fetch=async(url,opts)=>{
 const auth=opts.headers.Authorization;
 if(url.origin!=='https://graph.facebook.com'||url.searchParams.has('access_token')||opts.redirect!=='error')throw Error('network blocked');
 if(auth==='Bearer invalidFixtureToken')return Response.json({error:{code:190,message:auth}},{status:400});
 if(auth!=='Bearer validFixtureToken')throw Error('wrong header');
 return Response.json(url.pathname.endsWith('/me')?{id:'100'}:{data:[{account_id:'123',balance:'0',amount_spent:'10',spend_cap:'100'}]});
 };`,
      );
      const run = (input) =>
        spawnSync('/bin/zsh', [join(dir, 'setup-meta-system.zsh')], {
          input: input + '\n',
          cwd: root,
          encoding: 'utf8',
          env: { PATH: process.env.PATH, NODE_OPTIONS: '--require=' + fake },
        });
      const ok = run('validFixtureToken');
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /3\/3/);
      const file = join(root, 'runtime/meta-system-token');
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const err = run('invalidFixtureToken');
      assert.equal(err.status, 1);
      assert.match(err.stderr, /190/);
      assert.doesNotMatch(
        ok.stdout + ok.stderr + err.stdout + err.stderr,
        /FixtureToken/,
      );
      assert.equal(readFileSync(file, 'utf8'), 'validFixtureToken');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
