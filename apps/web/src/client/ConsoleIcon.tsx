const glyphs = {
  tasks: <><rect className="afk-icon-wash" x="3" y="3" width="18" height="18" rx="5"/><path d="m6.5 9 1.4 1.4 2.3-2.8M13 9h4M7 15h2m4 0h4"/></>,
  review: <><path className="afk-icon-wash" d="M3 13 6 5.7Q6.4 5 7.5 5h9q1.1 0 1.5.7l3 7.3v4.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M3 13h5l2 2h4l2-2h5M9 9h6"/></>,
  runs: <><rect className="afk-icon-wash" x="2.5" y="4" width="19" height="16" rx="4"/><path d="m7 9 3 3-3 3m6 0h4"/></>,
  projects: <path className="afk-icon-wash" d="M5 17V5q0-2 2-2h12v14H7a2 2 0 0 0 0 4h12M5 17v2M10 3v8l2.5-1.8L15 11V3"/>,
  workflow: <><path d="M6 9v6q0 3 3 3h6M10 6h5q3 0 3 3v6"/><rect className="afk-icon-wash" x="2.5" y="2.5" width="7" height="7" rx="2"/><rect className="afk-icon-wash" x="14.5" y="14.5" width="7" height="7" rx="2"/></>,
  folder: <><path d="M2 6a2 2 0 0 1 2-2h5l3 3h8q2 0 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/><path d="M2 10h20"/><path stroke="none" fill="currentColor" opacity=".24" d="M3 10h18v9H3z"/></>,
  diamond: <><rect className="afk-icon-wash" x="4.5" y="4.5" width="15" height="15" rx="3" transform="rotate(45 12 12)"/><circle stroke="none" fill="currentColor" cx="12" cy="12" r="2.3"/></>,
  github: <path stroke="none" fill="currentColor" d="M12 1a11 11 0 0 0-3.5 21.4c.6.1.8-.2.8-.6v-2.1c-3.7.7-4-1.5-4-1.5-.4-1.1-1.5-1.6-1.5-1.6-.7-.6.3-.6.3-.6 1.1.1 1.7 1.2 1.7 1.2 1 1.7 2.7 1.2 3.5.9.1-.8.4-1.3.8-1.6-3-.3-5.9-1.4-5.9-6a4.6 4.6 0 0 1 1.3-3.2c-.2-.5-.6-1.8.1-3.3 0 0 1.1-.4 3.6 1.3a12 12 0 0 1 5.6 0C17.3 3.6 18.4 4 18.4 4c.7 1.5.3 2.8.1 3.3a4.6 4.6 0 0 1 1.3 3.2c0 4.6-2.9 5.7-5.9 6q1 .9.9 2.6v2.7q0 .7.8.6A11 11 0 0 0 12 1Z"/>,
  gitlab: <><path stroke="none" fill="currentColor" d="M4.2 2.8q.4-1.1 1 0L8.4 10h7.2l3.2-7.2q.6-1.1 1 0l3 10.1q.4 1.6-1 2.7L12 22 2.2 15.6q-1.4-1.1-1-2.7Z"/><path fill="var(--warn)" stroke="none" d="m1.4 13 7-3L12 22 2 15q-.9-.8-.6-2m21.2 0-7-3L12 22l10-7q.9-.8.6-2"/></>,
};

export function ConsoleIcon({ name, size = 16 }: { name: keyof typeof glyphs; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none"
    stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" color={name === 'gitlab' ? 'var(--coral)' : undefined}>
    {glyphs[name]}
  </svg>;
}
