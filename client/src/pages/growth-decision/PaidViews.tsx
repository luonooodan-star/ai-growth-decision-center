import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { format, parseISO, isValid } from 'date-fns';
import {
  BI_LEVELS,
  type BiLevel,
  type BiRow,
} from '@shared/paid-growth.interface';
import {
  paidGrowthQuickRange,
  type PaidGrowthPreset,
} from '@shared/paid-growth-dates';
import { readStored, saveStored } from '@/components/WorkspaceTasks';
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/components/ui/popover';
type View = {
  appId: string;
  media: string;
  levels: BiLevel[];
  preset: PaidGrowthPreset | null;
  start: string;
  end: string;
  sort: keyof BiRow;
  asc: boolean;
  badFirst: boolean;
};
type Saved = { name: string; value: View };
type Book = { items: Saved[]; primary?: string; last?: View };
export function initialFilter(key: string) {
  const book = readStored<Book>('localStorage', key, { items: [] });
  const view =
    book.items?.find?.((i) => i.name === book.primary)?.value ?? book.last;
  return view &&
    Array.isArray(view.levels) &&
    view.levels.length &&
    view.levels.every((k) => Object.prototype.hasOwnProperty.call(BI_LEVELS, k))
    ? view
    : undefined;
}
export function dates(view?: View) {
  if (
    view &&
    !view.preset &&
    isValid(parseISO(view.start)) &&
    isValid(parseISO(view.end))
  )
    return { from: parseISO(view.start), to: parseISO(view.end) };
  return paidGrowthQuickRange(view?.preset || 'today');
}
const link =
  'rounded-md border bg-white px-2.5 py-1.5 text-xs hover:border-blue-400 disabled:opacity-50';
export function SavedViews({
  storage,
  value,
  apply,
  busy,
}: {
  storage: string;
  value: View;
  apply: (v: View) => void;
  busy: boolean;
}) {
  const [book, setBook] = useState(() =>
    readStored<Book>('localStorage', storage, { items: [] }),
  );
  const [name, setName] = useState(''),
    [edit, setEdit] = useState('');
  const serial = JSON.stringify(value);
  useEffect(
    () =>
      saveStored('localStorage', storage, {
        ...book,
        last: JSON.parse(serial),
      }),
    [book, serial, storage],
  );
  const valid =
    name.trim() &&
    !book.items.some((i) => i.name === name.trim() && i.name !== edit);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
      <span>常用查询</span>
      {book.items.map((i) => (
        <button
          key={i.name}
          disabled={busy}
          className={link}
          onClick={() => apply(i.value)}
        >
          {book.primary === i.name ? '★ ' : ''}
          {i.name}
        </button>
      ))}
      <Popover>
        <PopoverTrigger className="px-2 text-blue-700" disabled={busy}>
          ＋ 保存 / 管理
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="max-h-96 w-[min(360px,92vw)] space-y-3 overflow-auto text-sm"
        >
          <strong>{edit ? '重命名方案' : '保存当前条件'}</strong>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!valid) return;
              const next = name.trim();
              setBook({
                items: edit
                  ? book.items.map((i) =>
                      i.name === edit ? { ...i, name: next } : i,
                    )
                  : [...book.items, { name: next, value }],
                primary: book.primary === edit ? next : book.primary,
              });
              setName('');
              setEdit('');
            }}
          >
            <input
              className="min-w-0 flex-1 rounded border p-2"
              value={name}
              placeholder="方案名称"
              maxLength={28}
              onChange={(e) => setName(e.target.value)}
            />
            <button className={link} disabled={!valid}>
              保存
            </button>
          </form>
          <p className="text-xs text-slate-500">
            默认方案优先于上次条件。快捷日期随当天变化，应用后点击查询数据。
          </p>
          {book.items.map((i) => (
            <div key={i.name} className="flex items-center gap-2 text-xs">
              <span className="mr-auto truncate">{i.name}</span>
              <button
                className="shrink-0 text-blue-700"
                onClick={() =>
                  setBook({
                    ...book,
                    primary: book.primary === i.name ? undefined : i.name,
                  })
                }
              >
                {book.primary === i.name ? '取消默认' : '设为默认'}
              </button>
              <button
                className="shrink-0"
                onClick={() => {
                  setName(i.name);
                  setEdit(i.name);
                }}
              >
                改名
              </button>
              <button
                className="shrink-0 text-red-700"
                onClick={() => {
                  setBook({
                    items: book.items.filter((o) => o !== i),
                    primary: book.primary === i.name ? undefined : book.primary,
                  });
                  setEdit('');
                  setName('');
                }}
              >
                删除
              </button>
            </div>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  );
}
type Column = { key: keyof BiRow; label: string; decimals?: number };
type Grid = {
  hidden: string[];
  order: string[];
  pinned: string[];
  widths: Record<string, number>;
  compact: boolean;
};
const empty: Grid = {
  hidden: [],
  order: [],
  pinned: [],
  widths: {},
  compact: false,
};
export function useGrid(key: string, available: Column[]) {
  const [grid, set] = useState(() =>
    readStored<Grid>('localStorage', key, empty),
  );
  useEffect(() => saveStored('localStorage', key, grid), [key, grid]);
  const order = useMemo(
    () =>
      [...available].sort(
        (a, b) =>
          (grid.order.indexOf(a.key) + 1 || 100) -
          (grid.order.indexOf(b.key) + 1 || 100),
      ),
    [available, grid.order],
  );
  const columns = useMemo(
    () =>
      order
        .filter((c) => !grid.hidden.includes(c.key))
        .sort(
          (a, b) =>
            Number(grid.pinned.includes(b.key)) -
            Number(grid.pinned.includes(a.key)),
        ),
    [order, grid],
  );
  const width = (c: Column) =>
    grid.widths[c.key] ?? Math.max(108, c.label.length * 13 + 50);
  const styles = useMemo(() => {
    const map = new Map<string, CSSProperties>();
    let left = 300;
    for (const c of columns) {
      const size = width(c),
        pin = grid.pinned.includes(c.key);
      map.set(c.key, {
        width: size,
        minWidth: size,
        maxWidth: size,
        ...(pin
          ? { position: 'sticky', left, zIndex: 5, backgroundColor: '#f8fafc' }
          : {}),
      });
      if (pin) left += size;
    }
    return map;
  }, [columns, grid]);
  const toggle = (list: string[], k: string) =>
    list.includes(k) ? list.filter((i) => i !== k) : [...list, k];
  const resize = (c: Column) => (
    <span
      role="separator"
      aria-label={'调整列宽 ' + c.label}
      className="absolute inset-y-0 right-0 w-1.5 cursor-col-resize touch-none border-r hover:bg-blue-300"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.dataset.start = String(width(c) - e.clientX);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          set({
            ...grid,
            widths: {
              ...grid.widths,
              [c.key]: Math.max(
                86,
                Math.min(
                  480,
                  Number(e.currentTarget.dataset.start) + e.clientX,
                ),
              ),
            },
          });
      }}
    />
  );
  const controls = (
    <Popover>
      <PopoverTrigger className={link}>自定义列</PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-[72vh] overflow-auto text-xs"
      >
        <div className="mb-3 flex justify-between">
          <label>
            <input
              type="checkbox"
              checked={grid.compact}
              onChange={() => set({ ...grid, compact: !grid.compact })}
            />{' '}
            紧凑模式
          </label>
          <button className="text-blue-700" onClick={() => set(empty)}>
            恢复默认
          </button>
        </div>
        <p className="mb-2 text-slate-500">
          拖动排序 · 拖表头右边缘调宽 · 双击数值复制
        </p>
        {order.map((c) => (
          <div
            key={c.key}
            className="flex cursor-grab items-center gap-2 border-t py-2"
            draggable
            onDragStart={(e) => e.dataTransfer.setData('text/plain', c.key)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const src = e.dataTransfer.getData('text/plain');
              const ids = order.map((i) => i.key);
              const at = ids.findIndex((k) => k === src);
              if (at < 0) return;
              ids.splice(ids.indexOf(c.key), 0, ...ids.splice(at, 1));
              set({ ...grid, order: ids });
            }}
          >
            <label className="mr-auto">
              ⠿{' '}
              <input
                type="checkbox"
                checked={!grid.hidden.includes(c.key)}
                disabled={columns.length === 1 && columns[0].key === c.key}
                onChange={() =>
                  set({ ...grid, hidden: toggle(grid.hidden, c.key) })
                }
              />{' '}
              {c.label}
            </label>
            <button
              className="text-blue-700"
              onClick={() =>
                set({ ...grid, pinned: toggle(grid.pinned, c.key) })
              }
            >
              {grid.pinned.includes(c.key) ? '取消固定' : '固定'}
            </button>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
  return { columns, styles, resize, controls, compact: grid.compact };
}
export const dayKey = (date: Date) => format(date, 'yyyy-MM-dd');
export async function copyValue(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return '已复制';
  } catch {
    const field = document.createElement('textarea');
    field.value = text;
    document.body.append(field);
    field.select();
    try {
      return document.execCommand('copy') ? '已复制' : '复制失败';
    } finally {
      field.remove();
    }
  }
}
