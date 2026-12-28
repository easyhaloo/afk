import type { CSSProperties } from 'react';

export function Skeleton({
  width,
  height,
  circle = false,
  className = '',
  style,
}: {
  width?: number | string;
  height?: number | string;
  circle?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      className={`afk-skeleton${circle ? ' afk-skeleton-circle' : ''}${className ? ` ${className}` : ''}`}
      style={{ width, height, ...style }}
      aria-hidden="true"
    />
  );
}

export function ChatSkeleton({ label = '正在加载对话…' }: { label?: string }) {
  return (
    <div className="afk-skeleton-chat" role="status" aria-label={label}>
      <div className="afk-skeleton-user">
        <Skeleton width="38%" height={38} className="afk-skeleton-bubble" />
      </div>
      <div className="afk-skeleton-assistant">
        <div className="afk-skeleton-row">
          <Skeleton width={20} height={20} circle />
          <Skeleton width={88} height={13} />
        </div>
        <Skeleton width="52%" height={13} />
        <Skeleton width="92%" height={13} />
        <Skeleton width="84%" height={13} />
        <Skeleton width="66%" height={13} />
      </div>
    </div>
  );
}

export function ListSkeleton({
  rows = 4,
  label = '正在读取…',
}: {
  rows?: number;
  label?: string;
}) {
  return (
    <div className="afk-skeleton-grid" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, idx) => (
        <div key={idx} className="afk-skeleton-card">
          <div className="afk-skeleton-row">
            <Skeleton width={28} height={28} className="afk-skeleton-icon" />
            <Skeleton width="48%" height={15} />
          </div>
          <Skeleton width="86%" height={12} />
          <Skeleton width="62%" height={12} />
          <div className="afk-skeleton-row afk-skeleton-card-foot">
            <Skeleton width={64} height={20} className="afk-skeleton-pill" />
            <Skeleton width={48} height={12} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function PanelSkeleton({
  lines = 5,
  label = '正在读取…',
}: {
  lines?: number;
  label?: string;
}) {
  const widths = ['92%', '84%', '96%', '72%', '88%', '64%'];
  return (
    <div className="afk-skeleton-panel" role="status" aria-label={label}>
      <div className="afk-skeleton-row">
        <Skeleton width="32%" height={18} />
        <Skeleton width={72} height={14} />
      </div>
      <div className="afk-skeleton-lines">
        {Array.from({ length: lines }, (_, idx) => (
          <Skeleton key={idx} width={widths[idx % widths.length]} height={13} />
        ))}
      </div>
    </div>
  );
}

export function AppBootSkeleton({ label = '正在读取本机 AFK 数据…' }: { label?: string }) {
  return (
    <main className="afk-skeleton-boot" role="status" aria-label={label}>
      <aside className="afk-skeleton-rail" aria-hidden="true">
        <div className="afk-skeleton-row">
          <Skeleton width={22} height={22} circle />
          <Skeleton width={76} height={15} />
        </div>
        <Skeleton width="100%" height={32} />
        <Skeleton width="78%" height={14} />
        <Skeleton width="64%" height={14} />
        <Skeleton width="86%" height={14} />
        <Skeleton width="70%" height={14} />
      </aside>
      <section className="afk-skeleton-main" aria-hidden="true">
        <div className="afk-skeleton-boot-center">
          <Skeleton width={220} height={26} />
          <Skeleton width="100%" height={108} className="afk-skeleton-composer" />
          <div className="afk-skeleton-row afk-skeleton-boot-chips">
            <Skeleton width={92} height={30} className="afk-skeleton-pill" />
            <Skeleton width={108} height={30} className="afk-skeleton-pill" />
            <Skeleton width={84} height={30} className="afk-skeleton-pill" />
          </div>
        </div>
      </section>
    </main>
  );
}
