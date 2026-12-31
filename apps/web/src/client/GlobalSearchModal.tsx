import { useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquareText, Search, X } from 'lucide-react';
import type { Project, Task } from '../model.js';
import type { ChatSessionSummary } from '../chatTypes.js';
import { fetchSessions } from './api.js';
import { ConsoleIcon } from './ConsoleIcon.js';

export type SearchResultItem =
  | {
    key: string;
    kind: 'session';
    title: string;
    subtitle: string;
    timestamp: number;
    session: ChatSessionSummary;
  }
  | {
    key: string;
    kind: 'task';
    title: string;
    subtitle: string;
    timestamp: number;
    task: Task;
  };

export type SearchGroup = {
  label: string;
  items: SearchResultItem[];
};

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export function formatSearchTimestamp(timestamp: number, now = Date.now()): string {
  if (!timestamp || Number.isNaN(timestamp)) return '';
  const date = new Date(timestamp);
  const current = new Date(now);
  const time = `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
  const startOfToday = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.floor((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return `今天 ${time}`;
  if (diffDays > 0 && diffDays < 7) return `${WEEKDAYS[date.getDay()]} ${time}`;
  if (date.getFullYear() === current.getFullYear()) return `${date.getMonth() + 1}/${date.getDate()}`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

export function groupSearchResults(items: SearchResultItem[], now = Date.now()): SearchGroup[] {
  const current = new Date(now);
  const startOfToday = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const sevenDaysAgo = startOfToday - 6 * 86_400_000;

  const today: SearchResultItem[] = [];
  const pastWeek: SearchResultItem[] = [];
  const earlier: SearchResultItem[] = [];

  for (const item of items) {
    if (item.timestamp >= startOfToday) today.push(item);
    else if (item.timestamp >= sevenDaysAgo) pastWeek.push(item);
    else earlier.push(item);
  }

  const groups: SearchGroup[] = [];
  if (today.length > 0) groups.push({ label: '今天', items: today });
  if (pastWeek.length > 0) groups.push({ label: '过去 7 天', items: pastWeek });
  if (earlier.length > 0) groups.push({ label: '更早', items: earlier });
  return groups;
}

function parseTaskTimestamp(task: Task): number {
  const raw = (task as { updatedAt?: string | number }).updatedAt;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function sessionSubtitle(session: ChatSessionSummary): string {
  const parts: string[] = [];
  if (session.archived) parts.push('已归档');
  if (session.messageCount > 0) parts.push(`${session.messageCount} 条消息`);
  else parts.push(session.agent === 'codex' ? 'Codex' : 'Claude Code');
  if (session.linkedTaskIds.length > 0) parts.push(`关联 ${session.linkedTaskIds.length} 个任务`);
  return parts.join(' · ');
}

function taskSubtitle(task: Task, projects: Map<string, Project>): string {
  const parts: string[] = [];
  const project = task.projectId ? projects.get(task.projectId) : undefined;
  if (project?.name) parts.push(project.name);
  if (task.issueNumber) parts.push(`#${task.issueNumber}`);
  if (task.state) parts.push(task.state);
  return parts.join(' · ') || '任务';
}

export function GlobalSearchModal({
  open,
  onClose,
  sessions,
  tasks,
  projects,
  onSelectSession,
  onSelectTask,
}: {
  open: boolean;
  onClose: () => void;
  sessions: ChatSessionSummary[];
  tasks: Task[];
  projects: Map<string, Project>;
  onSelectSession: (session: ChatSessionSummary) => void;
  onSelectTask: (task: Task) => void;
}) {
  const [query, setQuery] = useState('');
  const [remoteSessions, setRemoteSessions] = useState<ChatSessionSummary[] | undefined>();
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setRemoteSessions(undefined);
    setActiveIndex(0);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchSessions(
        { q: trimmed || undefined, includeArchived: Boolean(trimmed) },
        controller.signal,
      )
        .then(list => setRemoteSessions(list))
        .catch(() => {});
    }, trimmed ? 160 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  const items = useMemo<SearchResultItem[]>(() => {
    const trimmed = query.trim().toLowerCase();
    const sessionSource = remoteSessions ?? sessions;
    const sessionItems: SearchResultItem[] = sessionSource
      .filter(session => {
        if (!trimmed) return true;
        return session.title.toLowerCase().includes(trimmed)
          || session.agent.toLowerCase().includes(trimmed);
      })
      .map(session => ({
        key: `session:${session.id}`,
        kind: 'session',
        title: session.title,
        subtitle: sessionSubtitle(session),
        timestamp: session.updatedAt || session.createdAt || 0,
        session,
      }));

    const taskItems: SearchResultItem[] = tasks
      .filter(task => {
        if (!trimmed) return true;
        const project = task.projectId ? projects.get(task.projectId) : undefined;
        return task.title.toLowerCase().includes(trimmed)
          || task.id.toLowerCase().includes(trimmed)
          || String(task.issueNumber).includes(trimmed)
          || task.state.toLowerCase().includes(trimmed)
          || (project?.name.toLowerCase().includes(trimmed) ?? false);
      })
      .slice(0, trimmed ? 30 : 12)
      .map(task => ({
        key: `task:${task.id}`,
        kind: 'task',
        title: task.title,
        subtitle: taskSubtitle(task, projects),
        timestamp: parseTaskTimestamp(task),
        task,
      }));

    const combined = [...sessionItems, ...taskItems];
    combined.sort((a, b) => b.timestamp - a.timestamp);
    return combined.slice(0, 40);
  }, [query, remoteSessions, sessions, tasks, projects]);

  const groups = useMemo(() => groupSearchResults(items), [items]);
  const flatItems = useMemo(() => groups.flatMap(group => group.items), [groups]);

  useEffect(() => {
    setActiveIndex(prev => (flatItems.length === 0 ? 0 : Math.min(prev, flatItems.length - 1)));
  }, [flatItems.length]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  if (!open) return null;

  const activateItem = (item: SearchResultItem) => {
    onClose();
    if (item.kind === 'session') onSelectSession(item.session);
    else onSelectTask(item.task);
  };

  return (
    <div
      className="afk-search-modal-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="afk-search-modal"
        role="dialog"
        aria-modal="true"
        aria-label="搜索任务和对话"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActiveIndex(prev => (flatItems.length === 0 ? 0 : (prev + 1) % flatItems.length));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveIndex(prev => (flatItems.length === 0 ? 0 : (prev - 1 + flatItems.length) % flatItems.length));
          } else if (event.key === 'Enter' && flatItems[activeIndex]) {
            event.preventDefault();
            activateItem(flatItems[activeIndex]);
          }
        }}
      >
        <div className="afk-search-modal-head">
          <Search size={17} aria-hidden="true" className="afk-search-modal-icon" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="搜索任务…"
            aria-label="搜索任务"
            autoComplete="off"
          />
          <button
            type="button"
            className="afk-search-modal-close"
            aria-label="关闭搜索"
            onClick={onClose}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>
        <div ref={listRef} className="afk-search-modal-body" role="listbox" aria-label="搜索结果">
          {flatItems.length === 0 ? (
            <p className="afk-search-modal-empty">未找到匹配的任务或对话</p>
          ) : (() => {
            let runningIndex = 0;
            return groups.map(group => (
              <div key={group.label} className="afk-search-modal-group">
                <div className="afk-search-modal-group-label">{group.label}</div>
                {group.items.map(item => {
                  const index = runningIndex++;
                  const active = index === activeIndex;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-index={index}
                      data-active={active || undefined}
                      className="afk-search-modal-item"
                      onPointerEnter={() => setActiveIndex(index)}
                      onClick={() => activateItem(item)}
                    >
                      <span className="afk-search-modal-item-icon" aria-hidden="true">
                        {item.kind === 'session'
                          ? <MessageSquareText size={15} />
                          : <ConsoleIcon name="tasks" size={15} />}
                      </span>
                      <span className="afk-search-modal-item-main">
                        <span className="afk-search-modal-item-title">{item.title}</span>
                        <span className="afk-search-modal-item-sub">{item.subtitle}</span>
                      </span>
                      <span className="afk-search-modal-item-time">{formatSearchTimestamp(item.timestamp)}</span>
                    </button>
                  );
                })}
              </div>
            ));
          })()}
        </div>
      </div>
    </div>
  );
}
