import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Snapshot } from '../model.js';
import { authorize, query } from './api.js';
import { Console } from './Console.js';

function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(true);
  async function refresh() {
    setRefreshing(true);
    setError('');
    try {
      setSnapshot(await query<Snapshot>('snapshot'));
    } catch (e) {
      if (snapshot) throw e;
      setError(e instanceof Error ? e.message : '连接失败');
    } finally {
      setRefreshing(false);
    }
  }
  useEffect(() => {
    function expire() {
      setSnapshot(undefined);
      setError('授权已过期，请重启 pnpm web 获取新链接。');
    }
    window.addEventListener('afk-expired', expire);
    authorize().then(refresh).catch(error => { setRefreshing(false); setError(error.message); });
    return () => window.removeEventListener('afk-expired', expire);
  }, []);
  if (!snapshot) return <main className="afk-start" role="status">
    {error || '正在读取本机 AFK 数据…'}{error && <button onClick={refresh}>重试</button>}
  </main>;
  return <Console snapshot={snapshot} refresh={refresh} refreshing={refreshing} />;
}

createRoot(document.getElementById('app')!).render(<App />);
