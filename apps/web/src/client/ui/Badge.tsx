import type { ReactNode } from 'react';
import { Activity, CheckCircle2, CircleAlert } from 'lucide-react';
import './ui.css';

export type BadgeTone = 'good' | 'warn' | 'bad' | 'off' | 'neutral';

export interface BadgeProps {
  tone?: BadgeTone;
  /** Optional class override; defaults to combining `afk-status-badge` and `afk-ui-badge`. */
  className?: string;
  /** Render the default tone icon (check / alert / activity / dot). */
  showToneIcon?: boolean;
  /** Render a plain status dot instead of a lucide icon. */
  dot?: boolean;
  children: ReactNode;
}

export function Badge({
  tone = 'neutral',
  className,
  showToneIcon = false,
  dot = false,
  children,
}: BadgeProps) {
  const classes = ['afk-status-badge', className].filter(Boolean).join(' ');
  const indicator = dot
    ? <span className="afk-status-dot" aria-hidden="true" />
    : showToneIcon
      ? tone === 'good'
        ? <CheckCircle2 size={13} aria-hidden="true" />
        : tone === 'bad'
          ? <CircleAlert size={13} aria-hidden="true" />
          : tone === 'warn'
            ? <Activity size={13} aria-hidden="true" />
            : <span className="afk-status-dot" aria-hidden="true" />
      : null;

  return (
    <span className={classes} data-tone={tone === 'neutral' ? undefined : tone}>
      {indicator}
      {children}
    </span>
  );
}
