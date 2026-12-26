import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Project, Task } from '../model.js';
import type { ChatSessionSummary } from '../chatTypes.js';
import {
  formatSearchTimestamp,
  GlobalSearchModal,
  groupSearchResults,
  type SearchResultItem,
} from './GlobalSearchModal.js';

const fixedNow = new Date(2026, 11, 26, 18, 0, 0).getTime();

const sampleSessions: ChatSessionSummary[] = [
  {
    id: 's1',
    title: '搜索并总结 Notion 兴趣爱好笔记与下一步行动',
    agent: 'claude',
    archived: false,
    linkedTaskIds: ['t1'],
    messageCount: 6,
    createdAt: new Date(2026, 11, 24, 11, 41, 0).getTime(),
    updatedAt: new Date(2026, 11, 24, 11, 41, 0).getTime(),
  },
  {
    id: 's2',
    title: '询问是否在线',
    agent: 'codex',
    archived: false,
    linkedTaskIds: [],
    messageCount: 2,
    createdAt: new Date(2026, 11, 26, 0, 9, 0).getTime(),
    updatedAt: new Date(2026, 11, 26, 0, 9, 0).getTime(),
  },
];

const sampleTasks: Task[] = [
  {
    id: 'github:acme/afk#446',
    title: '修复侧边栏搜索弹窗',
    projectId: 'p1',
    issueNumber: 446,
    state: 'open',
    dependsOn: [],
  },
];

const sampleProjects = new Map<string, Project>([
  ['p1', { id: 'p1', name: 'afk' } as Project],
]);

describe('GlobalSearchModal helpers', () => {
  it('formats timestamps relative to now', () => {
    expect(formatSearchTimestamp(new Date(2026, 11, 26, 9, 5, 0).getTime(), fixedNow)).toBe('今天 9:05');
    expect(formatSearchTimestamp(new Date(2026, 11, 24, 11, 41, 0).getTime(), fixedNow)).toBe('周四 11:41');
    expect(formatSearchTimestamp(new Date(2026, 11, 10, 8, 0, 0).getTime(), fixedNow)).toBe('12/10');
  });

  it('groups items into today, past 7 days, and earlier', () => {
    const items: SearchResultItem[] = [
      { key: 'a', kind: 'session', title: 'today', subtitle: '', timestamp: new Date(2026, 11, 26, 1, 0).getTime(), session: sampleSessions[1] },
      { key: 'b', kind: 'session', title: 'week', subtitle: '', timestamp: new Date(2026, 11, 24, 11, 41).getTime(), session: sampleSessions[0] },
      { key: 'c', kind: 'task', title: 'old', subtitle: '', timestamp: new Date(2026, 10, 1, 10, 0).getTime(), task: sampleTasks[0] },
    ];
    const groups = groupSearchResults(items, fixedNow);
    expect(groups.map(group => group.label)).toEqual(['今天', '过去 7 天', '更早']);
    expect(groups.map(group => group.items.length)).toEqual([1, 1, 1]);
  });
});

describe('GlobalSearchModal rendering', () => {
  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      <GlobalSearchModal
        open={false}
        onClose={() => {}}
        sessions={sampleSessions}
        tasks={sampleTasks}
        projects={sampleProjects}
        onSelectSession={() => {}}
        onSelectTask={() => {}}
      />,
    );
    expect(html).toBe('');
  });

  it('renders dialog, search input, grouped sessions and tasks when open', () => {
    const html = renderToStaticMarkup(
      <GlobalSearchModal
        open
        onClose={() => {}}
        sessions={sampleSessions}
        tasks={sampleTasks}
        projects={sampleProjects}
        onSelectSession={() => {}}
        onSelectTask={() => {}}
      />,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('placeholder="搜索任务…"');
    expect(html).toContain('搜索并总结 Notion 兴趣爱好笔记与下一步行动');
    expect(html).toContain('询问是否在线');
    expect(html).toContain('修复侧边栏搜索弹窗');
    expect(html).toContain('afk · #446 · open');
  });
});
