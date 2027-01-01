/**
 * 局×24時間の表（残す時間帯の選択）。
 *
 * 「残す時間帯」の画面と、初期設定ウィザードで使う。
 *
 * @module
 */

'use client';

import { useRef } from 'react';
import local from './KeepHoursGrid.module.css';

/** 残す時間帯の表の1列（1局） */
export interface KeepHoursChannel {
  /** 局のid */
  id: number;
  /** 局名 */
  name: string;
  /** 短い表示（局名が長いときの列の見出し） */
  shortName?: string;
}

const ALL_HOURS = 16_777_215;
const hasBit = (mask: number, hour: number) => (mask & (1 << hour)) !== 0;

/**
 * 局×24時間の表を表示する。セルを押すと切り替え、局名を押すと列ごと、時刻を押すと行ごと切り替える。
 * ドラッグで範囲を塗れる（押したセルの新しい値で、通った範囲を同じ値にする）。十字キー向けには、
 * セルがbuttonなのでTabと方向キーで移れる（テレビモードはv2）。
 */
export function KeepHoursGrid({
  channels,
  masks,
  disabled = false,
  onChange,
}: {
  /** 列に出す局 */
  channels: readonly KeepHoursChannel[];
  /** 局のidごとの残す時間帯。ビット`h`が立っていると`h`時台を残す。局が無ければ24時間すべて */
  masks: ReadonlyMap<number, number>;
  /** trueなら操作できない（保存中など）。既定はfalse */
  disabled?: boolean;
  /** 時間帯が変わったときに、変更後の全局の値を渡して呼ぶ */
  onChange: (next: Map<number, number>) => void;
}) {
  const maskOf = (id: number) => masks.get(id) ?? ALL_HOURS;
  const update = (fn: (next: Map<number, number>) => void) => {
    const next = new Map(masks);
    fn(next);
    onChange(next);
  };
  const toggleCell = (id: number, hour: number) => {
    update((next) => {
      next.set(id, maskOf(id) ^ (1 << hour));
    });
  };
  const toggleColumn = (id: number) => {
    const allOn = maskOf(id) === ALL_HOURS;
    update((next) => {
      next.set(id, allOn ? 0 : ALL_HOURS);
    });
  };
  const toggleRow = (hour: number) => {
    const allOn = channels.every((c) => hasBit(maskOf(c.id), hour));
    update((next) => {
      for (const c of channels) {
        const mask = maskOf(c.id);
        next.set(c.id, allOn ? mask & ~(1 << hour) : mask | (1 << hour));
      }
    });
  };

  // ドラッグで範囲を塗る：押し始めのセルの新しい値を、通ったセルにコピーする
  const painting = useRef<{ value: boolean } | null>(null);
  const paint = (id: number, hour: number) => {
    if (painting.current === null) return;
    const on = hasBit(maskOf(id), hour);
    if (on === painting.current.value) return;
    toggleCell(id, hour);
  };

  if (channels.length === 0) {
    return (
      <p className={local.empty}>
        全録する局がありません。先に「全録の設定」で全録する局を選択してください。
      </p>
    );
  }

  return (
    <div
      className={local.wrap}
      style={{ ['--cols' as string]: channels.length }}
      onPointerUp={() => {
        painting.current = null;
      }}
      onPointerLeave={() => {
        painting.current = null;
      }}
    >
      <div className={local.grid} role="grid" aria-label="残す時間帯（局と時刻）">
        <div className={`${local.corner}`} role="columnheader">
          時刻
        </div>
        {channels.map((c) => (
          <button
            key={c.id}
            type="button"
            role="columnheader"
            className={local.colHead}
            title={c.name}
            disabled={disabled}
            onClick={() => {
              toggleColumn(c.id);
            }}
          >
            {c.shortName ?? c.name}
          </button>
        ))}
        {Array.from({ length: 24 }, (_, hour) => (
          <div key={hour} role="row" style={{ display: 'contents' }}>
            <button
              type="button"
              role="rowheader"
              className={local.rowHead}
              disabled={disabled}
              onClick={() => {
                toggleRow(hour);
              }}
            >
              {hour}:00
            </button>
            {channels.map((c) => {
              const on = hasBit(maskOf(c.id), hour);
              return (
                <button
                  key={c.id}
                  type="button"
                  className={local.cell}
                  data-on={on}
                  aria-pressed={on}
                  aria-label={`${c.name} ${hour}時台`}
                  disabled={disabled}
                  onPointerDown={(event) => {
                    if (disabled) return;
                    event.preventDefault();
                    painting.current = { value: !on };
                    toggleCell(c.id, hour);
                  }}
                  onPointerEnter={() => {
                    paint(c.id, hour);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === ' ' || event.key === 'Enter') {
                      event.preventDefault();
                      toggleCell(c.id, hour);
                    }
                  }}
                />
              );
            })}
          </div>
        ))}
      </div>
      <div className={local.legend}>
        <span>
          <span className={local.swatch} data-on="true" />
          変換して残す
        </span>
        <span>
          <span className={local.swatch} data-on="false" />
          残さない（DR（放送画質）で視聴できる日数を過ぎたら削除）
        </span>
      </div>
    </div>
  );
}
