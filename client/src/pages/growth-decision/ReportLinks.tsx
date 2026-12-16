import { Link } from 'react-router-dom';
import { useState } from 'react';
import type { BiRow } from '@shared/paid-growth.interface';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { copyValue } from './PaidViews';
import { shanghaiDate } from '@shared/paid-comparison';
type Scope = {
  appId: string;
  media: string;
  start: string;
  end: string;
  buyer?: string;
  account?: string;
};
export function reportTargets(s: Scope) {
  const platform = s.appId === '3' ? 'ios' : s.appId === '12' ? 'android' : '';
  const fb = ['facebook', 'facebook_web'].includes(s.media.toLowerCase());
  const tt = s.media.toLowerCase() === 'tiktok';
  const buyer = ['lzx', 'jsa', 'fjx'].includes(s.buyer || '') ? s.buyer! : '';
  const dates = { start: s.start, end: s.end };
  const yesterday = shanghaiDate(Date.now() - 86400000);
  const to = (path: string, values: Record<string, string>) =>
    path + '?' + new URLSearchParams({ from: 'paid', ...values });
  const end = s.end > yesterday ? yesterday : s.end;
  return {
    roas:
      platform && end >= '2026-11-01'
        ? to('/roas', {
            platform,
            channel: s.media,
            buyer,
            start:
              s.start > end
                ? end
                : s.start < '2026-11-01'
                  ? '2026-11-01'
                  : s.start,
            end,
          })
        : '',
    analysis: platform
      ? to('/analysis', { platform, ...dates, media: s.media })
      : '',
    balance:
      fb || tt
        ? to('/balances', {
            channel: fb ? 'fb' : 'tt',
            account: s.account || '',
            buyer,
            product:
              !s.account && platform
                ? platform === 'ios'
                  ? 'mellow iOS'
                  : 'mellow 安卓'
                : '',
          })
        : '',
    adjustment:
      s.appId && s.media
        ? to('/adjustments', { appId: s.appId, media: s.media, buyer })
        : '',
    capped: end !== s.end || s.start < '2026-11-01',
  };
}
export function PageLinks({ scope }: { scope: Scope }) {
  const t = reportTargets(scope);
  return (
    <div className="flex flex-wrap gap-4 text-xs text-blue-700">
      {t.roas && (
        <Link to={t.roas}>ROAS{t.capped ? '（截至昨日）' : ''} ↗</Link>
      )}
      {t.analysis && <Link to={t.analysis}>分析中心 ↗</Link>}
      {t.adjustment && <Link to={t.adjustment}>广告调整 ↗</Link>}
      {t.balance && <Link to={t.balance}>账户余额 ↗</Link>}
    </div>
  );
}
export function QuickActions({
  row,
  scope,
  productId,
  show,
  designer,
  copy,
}: {
  row: BiRow;
  scope: Scope;
  productId?: string;
  show: (length: 7 | 30) => void;
  designer: boolean;
  copy: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const t = reportTargets(scope);
  const campaign = row.campaignId;
  const name = row.campaignName || row.label;
  const fb = ['facebook', 'facebook_web'].includes(scope.media.toLowerCase());
  const copyText = (v: string) => {
    void copyValue(v).then(copy);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className="float-right rounded-md border px-2 text-slate-600 hover:bg-blue-50"
        aria-label={'快捷操作 ' + row.label}
      >
        ···
      </PopoverTrigger>
      {open && (
        <PopoverContent
          align="start"
          className="grid w-52 gap-1 p-2 text-sm [&>*]:rounded-md [&>*]:px-3 [&>*]:py-2 [&>*]:text-left [&>*:hover]:bg-blue-50"
          onClick={() => setOpen(false)}
        >
          {campaign && (
            <>
              <button onClick={() => show(7)}>近 7 天详情</button>
              <button onClick={() => show(30)}>近 30 天趋势</button>
            </>
          )}
          {!designer && (
            <>
              {t.roas && (
                <Link to={t.roas}>
                  ROAS 报表{t.capped ? '（截至昨日）' : ''}
                </Link>
              )}
              {t.analysis && <Link to={t.analysis}>分析中心</Link>}
              {productId && (
                <Link
                  to={
                    '/products/' +
                    encodeURIComponent(productId) +
                    (campaign
                      ? '?campaignId=' + encodeURIComponent(campaign)
                      : '')
                  }
                >
                  产品决策
                </Link>
              )}
              {t.balance && (
                <Link to={t.balance}>
                  {scope.account
                    ? '查看账户余额 · ' + scope.account
                    : fb
                      ? '查看 FB 账户列表'
                      : '查看 TT 账户列表'}
                </Link>
              )}
              {t.adjustment && (
                <Link
                  to={
                    t.adjustment +
                    (campaign ? '&campaign=' + encodeURIComponent(name) : '')
                  }
                >
                  广告调整
                </Link>
              )}
              {campaign && fb && (
                <Link
                  to={
                    '/operations?' +
                    new URLSearchParams({
                      campaignId: campaign,
                      ...(scope.account ? { accountId: scope.account } : {}),
                    })
                  }
                >
                  查看历史操作
                </Link>
              )}
            </>
          )}
          <button onClick={() => copyText(name)}>复制名称</button>
          {campaign && (
            <button onClick={() => copyText(campaign)}>复制广告系列 ID</button>
          )}
        </PopoverContent>
      )}
    </Popover>
  );
}
