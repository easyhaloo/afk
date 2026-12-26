const glyphs = {
  connectors: <path d="M5 3v3m4-3v3M3 6h8v2a4 4 0 0 1-8 0ZM7 12v4c0 6 5 6 5 0V8c0-6 5-6 5 0v4m-4 6v-2a4 4 0 0 1 8 0v2Zm2 0v3m4-3v3"/>,
  'hugging-face': <g stroke="none"><circle cx="12" cy="11" r="9.5" fill="#ffd21e"/><path stroke="#49371e" strokeWidth="2.5" d="M8 9h.1m7.8 0h.1"/><path fill="#49371e" d="M8 12q4 2 8 0c-1 6-7 6-8 0"/><path fill="#ffcf34" stroke="#e7a729" strokeWidth="1" d="M9 21Q3 22 1 16q0-2 3 0-1-4 1-3l4 4q3 3 0 4m6 0q6 1 8-5 0-2-3 0 1-4-1-3l-4 4q-3 3 0 4"/></g>,
  airtable: <g stroke="none"><path fill="#fcb400" d="m1 7 11-5 11 5-11 5Z"/><path fill="#18bfff" d="m13 13 10-4.6v9L13 22Z"/><path fill="#f82b60" d="M1 8.4 11 13 1 18Z"/></g>,
  railway: <g stroke="none" fill="currentColor"><path d="M2 10a10.1 10.1 0 0 1 20 2H12L9 7H3.5l-.7 1h5.5l1.2 2Zm0 1h8l.6 1H2Zm0 2h20l-.3 1.5H2.3Zm.7 3h18.5A10 10 0 0 1 4 18h10l-1-1H3.2Z"/></g>,
  clickup: <g strokeWidth="4" strokeLinecap="butt" strokeLinejoin="miter"><path stroke="#ff577a" d="m4 10 8-6 8 6"/><path stroke="#8054ef" d="M3 14q9 12 18 0"/></g>,
  sanity: <g stroke="none"><path fill="#f03e2f" d="M20 8h-5q-1-4-6-2c-3 3 11 4 11 10 0 9-16 9-16 0h5q2 4 6 2c3-3-11-4-11-10C4 0 20-1 20 8"/><path fill="#b3221c" d="M4 8q0 4 7 5l4 4C8 15 4 14 4 8"/></g>,
  amplitude: <><circle stroke="none" fill="#1e61f0" cx="12" cy="12" r="11"/><path stroke="white" d="M3 12h17M6 16C11-3 11 6 14 16q1 5 5-2"/></>,
  grafana: <path stroke="none" fill="#f58c18" d="M10 2q4-2 7 2l4 1-1 3q3 4 1 9c0-8-7-12-12-7-5 6 4 13 8 7 2-4-4-7-5-3q-1 2 2 3c-6 0-5-8 1-7 8 1 6 13-3 12-5 0-9-4-9-9L1 10l4-1-1-4 5 1Z"/>,
  tasks: <><rect className="afk-icon-wash" x="3" y="3" width="18" height="18" rx="5"/><path d="m6.5 9 1.4 1.4 2.3-2.8M13 9h4M7 15h2m4 0h4"/></>,
  review: <><path className="afk-icon-wash" d="M3 13 6 5.7Q6.4 5 7.5 5h9q1.1 0 1.5.7l3 7.3v4.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M3 13h5l2 2h4l2-2h5M9 9h6"/></>,
  runs: <><rect className="afk-icon-wash" x="2.5" y="4" width="19" height="16" rx="4"/><path d="m7 9 3 3-3 3m6 0h4"/></>,
  projects: <path className="afk-icon-wash" d="M5 17V5q0-2 2-2h12v14H7a2 2 0 0 0 0 4h12M5 17v2M10 3v8l2.5-1.8L15 11V3"/>,
  workflow: <><path d="M6 9v6q0 3 3 3h6M10 6h5q3 0 3 3v6"/><rect className="afk-icon-wash" x="2.5" y="2.5" width="7" height="7" rx="2"/><rect className="afk-icon-wash" x="14.5" y="14.5" width="7" height="7" rx="2"/></>,
  folder: <><path d="M2 6a2 2 0 0 1 2-2h5l3 3h8q2 0 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/><path d="M2 10h20"/><path stroke="none" fill="currentColor" opacity=".24" d="M3 10h18v9H3z"/></>,
  diamond: <><rect className="afk-icon-wash" x="4.5" y="4.5" width="15" height="15" rx="3" transform="rotate(45 12 12)"/><circle stroke="none" fill="currentColor" cx="12" cy="12" r="2.3"/></>,
  github: <path stroke="none" fill="currentColor" d="M12 1a11 11 0 0 0-3.5 21.4c.6.1.8-.2.8-.6v-2.1c-3.7.7-4-1.5-4-1.5-.4-1.1-1.5-1.6-1.5-1.6-.7-.6.3-.6.3-.6 1.1.1 1.7 1.2 1.7 1.2 1 1.7 2.7 1.2 3.5.9.1-.8.4-1.3.8-1.6-3-.3-5.9-1.4-5.9-6a4.6 4.6 0 0 1 1.3-3.2c-.2-.5-.6-1.8.1-3.3 0 0 1.1-.4 3.6 1.3a12 12 0 0 1 5.6 0C17.3 3.6 18.4 4 18.4 4c.7 1.5.3 2.8.1 3.3a4.6 4.6 0 0 1 1.3 3.2c0 4.6-2.9 5.7-5.9 6q1 .9.9 2.6v2.7q0 .7.8.6A11 11 0 0 0 12 1Z"/>,
  gitlab: <><path stroke="none" fill="#e24329" d="M4.2 2.8q.4-1.1 1 0L8.4 10h7.2l3.2-7.2q.6-1.1 1 0l3 10.1q.4 1.6-1 2.7L12 22 2.2 15.6q-1.4-1.1-1-2.7Z"/><path fill="#fca326" stroke="none" d="m1.4 13 7-3L12 22 2 15q-.9-.8-.6-2m21.2 0-7-3L12 22l10-7q.9-.8.6-2"/></>,
  'google-calendar': <g stroke="none"><rect x="2" y="2" width="20" height="20" rx="3" fill="#4285F4"/>
    <path fill="#1967D2" d="M2 7h20V5a3 3 0 0 0-3-3H5a3 3 0 0 0-3 3Z"/><path fill="white" d="M5 7h14v12H5Z"/>
    <path stroke="#1967D2" strokeWidth="1.55" d="M8 10.7a1.85 1.85 0 1 1 1.7 2.5 1.95 1.95 0 1 1-1.9 2.5M13.6 10.8 16 9.2v8"/></g>,
  'google-drive': <g stroke="none"><path fill="#34A853" d="M8.5 3h7L5 21l-3.5-6Z"/>
    <path fill="#FBBC04" d="M8.5 3h7l7 12-3.5 6Z"/><path fill="#4285F4" d="M1.5 15h21L19 21H5Z"/>
    <path fill="#188038" d="M8.5 3h7L12 9Z"/><path fill="#1967D2" d="M1.5 15h7L5 21Z"/><path fill="#F9AB00" d="M15.5 15h7L19 21Z"/></g>,
  gmail: <><path stroke="none" fill="#4285F4" d="M3.5 18.5h2.9v-7.1L2.2 8.2v9c0 .7.6 1.3 1.3 1.3Z"/><path stroke="none" fill="#34A853" d="M17.6 18.5h2.9c.7 0 1.3-.6 1.3-1.3v-9l-4.2 3.2v7.1Z"/><path stroke="none" fill="#FBBC04" d="M17.6 6.8v4.6l4.2-3.2V6.6c0-1.6-1.9-2.5-3.2-1.5l-1 1.7Z"/><path stroke="none" fill="#EA4335" d="M6.4 11.4V6.8L12 11l5.6-4.2v4.6L12 15.6l-5.6-4.2Z"/><path stroke="none" fill="#C5221F" d="M2.2 6.6v1.6l4.2 3.2V6.8l-1-1.7C4.1 4.1 2.2 5 2.2 6.6Z"/></>,
  linear: <g stroke="none" fill="#6268ef"><path d="M4.1 5.6A10 10 0 0 1 18.4 19.9ZM3 7.4 16.6 21q-1 .5-2.1.7L2.3 9.5Q2.5 8.4 3 7.4M2 12l10 10A10 10 0 0 1 2 12"/></g>,
  canva: <><circle cx="12" cy="12" r="11" fill="#00bfc9" stroke="none"/><path d="M16.4 8.3C18 2 9 5.3 7.5 13s5 8.1 9 2.6" stroke="white" strokeWidth="2.1"/></>,
  figma: <g stroke="none"><path d="M12 1H8.5a3.5 3.5 0 0 0 0 7H12" fill="#f24e1e"/><path d="M12 1h3.5a3.5 3.5 0 0 1 0 7H12" fill="#ff7262"/><circle cx="15.5" cy="11.5" r="3.5" fill="#1abcfe"/><path d="M12 8H8.5a3.5 3.5 0 0 0 0 7H12" fill="#a259ff"/><path d="M12 15H8.5a3.5 3.5 0 1 0 3.5 3.5Z" fill="#0acf83"/></g>,
  vercel: <path stroke="none" fill="currentColor" d="M12 2 23 21H1Z"/>,
  cloudflare: <g stroke="none"><path fill="#f48120" d="M1 18a4 4 0 0 1 3-5 3 3 0 0 1 4-3 6 6 0 1 1 10 6l-8 .4 6 .6-.5 1Z"/><path fill="#faad3f" d="M17 18q0-2 2-2l-1-.5 1-3A5 5 0 0 1 23 18Z"/></g>,
  stripe: <path stroke="none" fill="#635bff" d="M17.8 3.1v5c-3-1.6-6.7-1.9-6.7-.2 0 2.2 7.9 1.1 7.9 7.7 0 5.5-6 8.1-13.4 5v-5.1c3.5 2 7.5 2.6 7.5.6C13.1 13.7 5 15 5 8.5 5 3 10.7.6 17.8 3.1Z"/>,
  sentry: <path stroke="#72568a" strokeWidth="2" d="M3 20h5q0-4-4-6l2-3q6 3 6 9h4q0-8-8-13l3-5h2l10 18h-4"/>,
  atlassian: <g stroke="none" fill="#1868db"><path d="M1 21 7 10q6 5 5 11ZM10 5l2-4 11 20h-8Q8 10 10 5"/></g>,
  intercom: <><rect x="1" y="1" width="22" height="22" rx="5" fill="#1264ff" stroke="none"/><path stroke="white" strokeWidth="1.5" d="M5 8v5m3.5-7v9M12 5v10.5M15.5 6v9M19 8v5M5 16.5q7 5 14 0"/></>,
  paypal: <g stroke="none"><path fill="#003087" d="M3 20 6 2h9q8 0 5 8-1.5 5-8 5H9l-1 5Z"/><path fill="#009cde" d="M7 23 9.5 7H17q7 0 4 7-1.5 5-9 5l-.7 4Z"/><path fill="#012169" d="M8.2 15 9.5 7H17l3.6.5Q20 15 12 15Z"/></g>,
  square: <><rect x="3" y="3" width="18" height="18" rx="3" strokeWidth="3.5"/><rect x="8.5" y="8.5" width="7" height="7" rx="1" fill="currentColor" stroke="none"/></>,
  webflow: <path fill="#146ef5" stroke="none" d="M23 5 16 19H9.5l3-6H12q-4 6-11 6v-6q5-.4 8-8h6l-3 6h.5L17 5Z"/>,
  postman: <><circle cx="12" cy="12" r="11" fill="#ff6c37" stroke="none"/><path fill="white" stroke="#ff6c37" strokeWidth=".5" d="m4 20 4-6 2 2ZM8 14q6-10 10-8l-9 9Zm2 2 8-9q0 4-8 9Z"/><circle cx="18" cy="6" r="2" fill="white" stroke="#ff6c37" strokeWidth=".6"/></>,
  netlify: <path stroke="#00b8b0" strokeWidth="2.4" d="M12 2v4m0 12v4M2 12h3m14 0h3M4.5 4.5 7 7m0 10-2.5 2.5M8.5 15V9l7 6V9"/>,
  neon: <path stroke="#00c98d" strokeWidth="3" d="M3 19V5q0-2 2-2h14q2 0 2 2v12q0 2-2 .5l-7-6q-1-1-1 1V19q0 2-2 2H5q-2 0-2-2Z"/>,
  prisma: <path fill="currentColor" stroke="none" fillRule="evenodd" d="M13 1 2 15l5 8 15-4ZM13 5 9 20l10-2Z"/>,
  zapier: <path stroke="#ff4f00" strokeWidth="3.5" strokeLinecap="butt" d="M1 12h22M6.5 2.5l11 19m0-19-11 19"/>,
  miro: <g stroke="none"><rect x="1" y="1" width="22" height="22" rx="5" fill="#ffd02f"/><path fill="#050038" d="M5 5h3l3 5-1-5h3l4 6-2-6h3l2 9-3 4v-5l-4-6 2 9-4 4 1-8-4-5 2 10-5 3Z"/></g>,
  context7: <><rect x="1" y="1" width="22" height="22" rx="4" fill="#00795b" stroke="none"/><path stroke="white" strokeWidth="1.5" d="M10 5H6q3 3 3 6m0 2q0 3-3 6h4m4-14h4q-3 3-3 6m0 2q0 3 3 6h-4"/></>,
  granola: <><rect x="1" y="1" width="22" height="22" rx="4" fill="#b4c448" stroke="none"/><path stroke="#202021" strokeWidth="2" d="M18 6C12 2 5 6 5 12s6 9 11 7c5-2 4-11-2-11s-6 7-2 7c3 0 3-3 1-3"/></>,
  datadog: <g stroke="none"><rect x="1" y="1" width="22" height="22" rx="3" fill="#774aa4"/><path fill="white" d="M3 5 6 3l2 5q-2 3-5-1Zm4-2 6 1 2-2 3 4-3-1 3 6-2 2-5-1 3 2-4 2 1 5H6l-2-3 3-4-1-4q4 0 1-7"/><path stroke="#774aa4" strokeWidth="1.7" d="m10 8 1-.3m3.7 2.6.8-.3"/><path stroke="white" d="m10 15 10-2 1 7-10 2Zm2 2 3 1 2-3 2 1"/></g>,
  fireflies: <g stroke="none"><path fill="#a03395" d="M2 2h7v7H2Z"/><path fill="#cc3584" d="M10 2h4a8 8 0 0 1 8 7H10ZM2 10h7v12a7 7 0 0 1-7-7Z"/><path fill="#ed397b" d="M10 10h7v7h-7Z"/></g>,
  notion: <><path stroke="none" fill="currentColor" d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.98-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933z"/></>,
};

export function ConsoleIcon({ name, size = 16 }: { name: keyof typeof glyphs; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none"
    stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
    {glyphs[name]}
  </svg>;
}
