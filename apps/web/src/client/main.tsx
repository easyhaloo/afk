import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Snapshot } from '../model.js';
import { authorize, query } from './api.js';
import { Console, refreshErrorMessage } from './Console.js';
import { AppBootSkeleton } from './Skeleton.js';

function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState('');
  async function refresh() {
    setError('');
    try {
      setSnapshot(await query<Snapshot>('snapshot'));
    } catch (e) {
      setError(refreshErrorMessage(e));
    }
  }
  useEffect(() => {
    function expire() {
      setSnapshot(undefined);
      setError('授权已过期，请重启 pnpm web 获取新链接。');
    }
    window.addEventListener('afk-expired', expire);
    authorize().then(refresh).catch(error => setError(refreshErrorMessage(error)));
    return () => window.removeEventListener('afk-expired', expire);
  }, []);
  if (!snapshot) {
    if (!error) return <AppBootSkeleton />;
    return <main className="afk-start" role="alert">
      {error}<button onClick={refresh}>重试</button>
    </main>;
  }
  return <Console snapshot={snapshot} />;
}

createRoot(document.getElementById('app')!).render(<App />);
