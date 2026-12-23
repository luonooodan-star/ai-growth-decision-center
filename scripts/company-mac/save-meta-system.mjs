import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  unlinkSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const runtime = fileURLToPath(new URL('../../runtime/', import.meta.url));
const tmp = join(runtime, '.meta-token-' + randomUUID());
const token = readFileSync(0, 'utf8').trim();
let failure = '请检查公司 Mac 网络及系统用户权限';
async function get(path, fields) {
  const url = new URL('https://graph.facebook.com/v26.0/' + path);
  url.searchParams.set('fields', fields);
  if (path !== 'me') url.searchParams.set('limit', '1');
  const res = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    failure =
      'Meta 校验失败，错误码 ' + (Number(data.error?.code) || res.status);
    throw Error();
  }
  return data;
}
try {
  if (!/^[A-Za-z0-9._~+\/=-]{16,16384}$/.test(token)) {
    failure = 'Token 格式错误';
    throw Error();
  }
  const { id } = await get('me', 'id');
  if (!/^\d+$/.test(String(id))) throw Error();
  const accounts = await get('me/adaccounts', 'account_id');
  if (!accounts.data?.[0]?.account_id) {
    failure = '没有可见的广告账户，请先在 BM 分配资产';
    throw Error();
  }
  let billing = '首个账户的财务字段需在余额页核对';
  try {
    const sample = await get(
      'me/adaccounts',
      'account_id,balance,amount_spent,spend_cap',
    );
    const row = sample.data?.[0];
    billing =
      '首个账户返回 ' +
      ['balance', 'amount_spent', 'spend_cap'].filter((k) => row?.[k] != null)
        .length +
      '/3 个财务字段';
  } catch {
    /* Optional billing fields are checked individually in the balance page. */
  }
  failure = '无法安全写入配置，请检查 runtime 权限';
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  if (!lstatSync(runtime).isDirectory()) throw Error();
  writeFileSync(tmp, token, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, join(runtime, 'meta-system-token'));
  console.log(
    '已保存系统用户 ' +
      id +
      ' 的 Token，账户目录可读。' +
      billing +
      '。请在账户余额 → Facebook 手动刷新一次。',
  );
} catch {
  try {
    unlinkSync(tmp);
  } catch {
    /* no temporary file */
  }
  console.error('未更改原配置。' + failure);
  process.exitCode = 1;
}
