import { Database, Link2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PersonalDorisSettings } from '@/components/PersonalDorisSettings';
import { useAuthorization } from '@/components/AuthorizationContext';

export default function AuthorizationPage() {
  const {
    username,
    role,
    dorisConfigured,
    meta,
    ownerId,
    checkedAt,
    checking,
    diagnostic,
    reason,
    refresh,
  } = useAuthorization();
  return (
    <div className="mx-auto max-w-5xl space-y-6 px-5 py-10">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-semibold tracking-widest text-blue-600">
            PERSONAL CONNECTIONS
          </p>
          <h1 className="mt-2 text-2xl font-bold">授权与连接</h1>
          <p className="mt-2 text-sm text-slate-500">
            当前决策中心用户：{username || '身份待确认'}。
            {role === 'designer'
              ? '设计只读账号，仅需配置本人 Doris Key，无需 Meta 授权。'
              : 'Doris 使用个人 Key，Meta 使用团队系统用户。产品目录、指标标准和 Skill 知识由团队共用。'}
          </p>
        </div>
        <Button variant="outline" onClick={refresh} disabled={checking}>
          <RefreshCw className="mr-2 size-4" />
          {checking ? '检测中…' : '重新检测'}
        </Button>
      </div>
      <div
        className={`grid gap-6 ${role === 'designer' ? '' : 'md:grid-cols-2'}`}
      >
        <section className="space-y-5 rounded-2xl border bg-white p-6">
          <Database className="size-6 text-blue-600" />
          <h2 className="text-lg font-semibold">Doris 数据授权</h2>
          <p
            className={`text-sm ${dorisConfigured ? 'text-emerald-700' : 'text-amber-700'}`}
          >
            {dorisConfigured ? '已配置个人 Key' : '尚未配置个人 Key'}
          </p>
          <p className="text-sm leading-6 text-slate-600">
            配置自己的 Doris Key，
            {role === 'designer'
              ? '用于只读查询投放数据。'
              : '用于投放数据、产品决策和复盘。'}
            请向数据管理员获取属于本人权限范围的 Key；不同 Key 的可见范围由
            Doris 源端权限决定。
          </p>
          <PersonalDorisSettings username={username} />
          <p className="text-xs leading-5 text-slate-500">
            已配置仅代表凭据已保存，不代表数据连接已验证。保存后前往投放数据页查询；更新或撤销
            Key 会切换本人的数据缓存空间。
          </p>
        </section>
        {role !== 'designer' && (
          <section className="space-y-5 rounded-2xl border bg-white p-6">
            <Link2 className="size-6 text-blue-600" />
            <h2 className="text-lg font-semibold">Meta 系统用户</h2>
            <p
              className={
                meta === 'authorized'
                  ? 'text-sm text-emerald-700'
                  : 'text-sm text-amber-700'
              }
            >
              {meta === 'authorized'
                ? '已连接 · 系统用户 ID ' + ownerId
                : meta === 'checking'
                  ? '正在检查系统用户…'
                  : '系统用户未连接'}
            </p>
            <p className="text-sm leading-6 text-slate-600">
              由公司 Mac 统一配置 Token，投放账号共用 FB
              余额、账户查询和广告管理权限。可见范围取决于 BM
              分配，广告调整仍需预检和确认，按决策中心登录人留档。
            </p>
            {username === 'growth' && (
              <p className="break-all rounded-lg bg-slate-50 p-3 text-xs">
                在公司 Mac 项目目录运行{' '}
                <code>zsh scripts/company-mac/setup-meta-system.zsh</code>{' '}
                配置或更换 Token。完成后点击重新检测并手动刷新 FB 余额。
              </p>
            )}
            {meta !== 'authorized' && reason && (
              <p className="text-sm text-amber-700">
                {reason} {diagnostic && <span>（{diagnostic}）</span>}
              </p>
            )}
            {checkedAt && (
              <p className="text-xs text-slate-400">
                最近检测：{new Date(checkedAt).toLocaleString()}
              </p>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
