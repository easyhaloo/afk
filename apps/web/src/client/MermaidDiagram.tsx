import { memo, useEffect, useId, useMemo, useState } from 'react';
import { Check, Code2, Copy, Eye, Maximize, X } from 'lucide-react';
import mermaid from 'mermaid';

function detectDiagramLabel(code: string): string {
  const first = code.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (/^(?:flowchart|graph)\b/i.test(first)) return '流程图';
  if (/^sequenceDiagram\b/i.test(first)) return '时序图';
  if (/^pie\b/i.test(first)) return '饼图';
  if (/^gantt\b/i.test(first)) return '甘特图';
  if (/^stateDiagram/i.test(first)) return '状态图';
  if (/^classDiagram\b/i.test(first)) return '类图';
  if (/^erDiagram\b/i.test(first)) return 'ER 图';
  if (/^mindmap\b/i.test(first)) return '思维导图';
  if (/^xychart/i.test(first)) return '图表';
  if (/^journey\b/i.test(first)) return '旅程图';
  if (/^gitGraph\b/i.test(first)) return 'Git 图';
  return 'Mermaid 图表';
}

function buildThemeVariables(dark: boolean): Record<string, string> {
  if (dark) {
    return {
      darkMode: 'true',
      background: 'transparent',
      fontFamily: "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
      fontSize: '13px',
      primaryColor: '#233447',
      primaryTextColor: '#edf2f7',
      primaryBorderColor: '#7ab3e6',
      secondaryColor: '#1f372d',
      secondaryTextColor: '#e9f6ef',
      secondaryBorderColor: '#73c8a1',
      tertiaryColor: '#3a2f1e',
      tertiaryTextColor: '#f8efe0',
      tertiaryBorderColor: '#e4b467',
      lineColor: '#9098a3',
      textColor: '#e6e8ea',
      mainBkg: '#233447',
      nodeBorder: '#7ab3e6',
      clusterBkg: '#222426',
      clusterBorder: '#464a50',
      titleColor: '#f4f4f1',
      edgeLabelBackground: '#272726',
      actorBkg: '#233447',
      actorBorder: '#7ab3e6',
      actorTextColor: '#edf2f7',
      actorLineColor: '#66707a',
      signalColor: '#cbd2d9',
      signalTextColor: '#f4f4f1',
      labelBoxBkgColor: '#2a2d30',
      labelBoxBorderColor: '#4e545c',
      labelTextColor: '#edf2f7',
      loopTextColor: '#e6e8ea',
      noteBkgColor: '#3b331e',
      noteBorderColor: '#d9b25f',
      noteTextColor: '#f6ebd0',
      activationBkgColor: '#2e455f',
      activationBorderColor: '#7ab3e6',
      pie1: '#7ab3e6',
      pie2: '#73c8a1',
      pie3: '#e4b467',
      pie4: '#b29be6',
      pie5: '#e68c9e',
      pie6: '#6cc6cf',
      pie7: '#b7c76d',
      pie8: '#d89b7e',
      pieTitleTextColor: '#f4f4f1',
      pieSectionTextColor: '#1c1d1f',
      pieLegendTextColor: '#e6e8ea',
      pieStrokeColor: '#272726',
      pieOuterStrokeColor: '#393937',
      taskBkgColor: '#2d4a6b',
      taskBorderColor: '#7ab3e6',
      taskTextColor: '#edf2f7',
      activeTaskBkgColor: '#244738',
      activeTaskBorderColor: '#73c8a1',
      doneTaskBkgColor: '#343638',
      doneTaskBorderColor: '#7d838a',
      critBkgColor: '#542a32',
      critBorderColor: '#e68c9e',
      todayLineColor: '#e4b467',
    };
  }
  return {
    darkMode: 'false',
    background: 'transparent',
    fontFamily: "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    fontSize: '13px',
    primaryColor: '#e8f1fb',
    primaryTextColor: '#1d2b3a',
    primaryBorderColor: '#4a80be',
    secondaryColor: '#e7f5ee',
    secondaryTextColor: '#183629',
    secondaryBorderColor: '#3b8b66',
    tertiaryColor: '#fef4e6',
    tertiaryTextColor: '#472f10',
    tertiaryBorderColor: '#c4852c',
    lineColor: '#6e7781',
    textColor: '#252627',
    mainBkg: '#e8f1fb',
    nodeBorder: '#4a80be',
    clusterBkg: '#f7f7f4',
    clusterBorder: '#d7d7d2',
    titleColor: '#1d1d1b',
    edgeLabelBackground: '#ffffff',
    actorBkg: '#e8f1fb',
    actorBorder: '#4a80be',
    actorTextColor: '#1d2b3a',
    actorLineColor: '#98a1aa',
    signalColor: '#4f5862',
    signalTextColor: '#1d1d1b',
    labelBoxBkgColor: '#f3f5f7',
    labelBoxBorderColor: '#c7ced6',
    labelTextColor: '#1d2b3a',
    loopTextColor: '#373734',
    noteBkgColor: '#fff8e6',
    noteBorderColor: '#dfb458',
    noteTextColor: '#4a3712',
    activationBkgColor: '#d7e7f9',
    activationBorderColor: '#4a80be',
    pie1: '#4a80be',
    pie2: '#3b8b66',
    pie3: '#c4852c',
    pie4: '#7c62b8',
    pie5: '#c65a6e',
    pie6: '#2f929b',
    pie7: '#8d9b41',
    pie8: '#b46f4e',
    pieTitleTextColor: '#1d1d1b',
    pieSectionTextColor: '#ffffff',
    pieLegendTextColor: '#373734',
    pieStrokeColor: '#ffffff',
    pieOuterStrokeColor: '#e5e5e0',
    taskBkgColor: '#dceafa',
    taskBorderColor: '#4a80be',
    taskTextColor: '#1d2b3a',
    activeTaskBkgColor: '#dff2e8',
    activeTaskBorderColor: '#3b8b66',
    doneTaskBkgColor: '#efefec',
    doneTaskBorderColor: '#9e9e97',
    critBkgColor: '#fbe6ea',
    critBorderColor: '#c65a6e',
    todayLineColor: '#c4852c',
  };
}

function readIsDark(): boolean {
  if (typeof document === 'undefined') return false;
  const host = document.querySelector<HTMLElement>('.afk-console');
  const attr = host?.getAttribute('data-theme');
  if (attr === 'dark') return true;
  if (attr === 'light') return false;
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

let renderSeq = 0;

export const MermaidDiagram = memo(function MermaidDiagram({ code, streaming = false }: { code: string; streaming?: boolean }) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [dark, setDark] = useState<boolean>(readIsDark);
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string>();
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const label = useMemo(() => detectDiagramLabel(code), [code]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const update = () => setDark(readIsDark());
    const host = document.querySelector<HTMLElement>('.afk-console');
    const observer = host ? new MutationObserver(update) : undefined;
    observer?.observe(host!, { attributes: true, attributeFilter: ['data-theme'] });
    const mq = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined;
    mq?.addEventListener?.('change', update);
    return () => {
      observer?.disconnect();
      mq?.removeEventListener?.('change', update);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const source = code.trim();
    if (!source || streaming) {
      if (!source) {
        setSvg('');
        setError(undefined);
      }
      return;
    }
    const id = `afk-mermaid-${reactId}-${++renderSeq}`;
    setError(undefined);
    try {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        themeVariables: buildThemeVariables(dark),
        flowchart: { curve: 'basis', padding: 14 },
        sequence: { showSequenceNumbers: false, actorMargin: 44, messageMargin: 32 },
        pie: { textPosition: 0.65 },
        gantt: { fontSize: 12, barHeight: 22, barGap: 6 },
      });
      void mermaid.render(id, source).then(result => {
        if (!cancelled) {
          setSvg(result.svg);
          setError(undefined);
        }
      }).catch(() => {
        if (!cancelled) {
          setSvg('');
          setError('图表语法暂无法渲染，已展示源码。');
        }
      }).finally(() => {
        const leftover = document.getElementById(`d${id}`);
        leftover?.remove();
      });
    } catch {
      if (!cancelled) {
        setSvg('');
        setError('图表语法暂无法渲染，已展示源码。');
      }
    }
    return () => {
      cancelled = true;
    };
  }, [code, dark, reactId, streaming]);

  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  return (
    <figure className="afk-mermaid-card" data-error={Boolean(error) || undefined}>
      <figcaption className="afk-mermaid-bar">
        <span className="afk-mermaid-label">{label}{streaming ? ' · 生成中…' : ''}</span>
        <div className="afk-mermaid-actions">
          {!error && svg && (
            <>
              <button
                type="button"
                className="afk-mermaid-btn"
                onClick={() => setExpanded(true)}
                aria-label="放大查看图表"
                title="放大查看"
              >
                <Maximize size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="afk-mermaid-btn"
                onClick={() => setShowSource(value => !value)}
                aria-label={showSource ? '查看图表' : '查看源码'}
                title={showSource ? '查看图表' : '查看源码'}
              >
                {showSource ? <Eye size={13} aria-hidden="true" /> : <Code2 size={13} aria-hidden="true" />}
                <span>{showSource ? '图表' : '源码'}</span>
              </button>
            </>
          )}
          <button
            type="button"
            className="afk-mermaid-btn"
            onClick={() => void copySource()}
            aria-label={copied ? '已复制' : '复制 Mermaid 源码'}
            title={copied ? '已复制' : '复制 Mermaid 源码'}
            data-copied={copied || undefined}
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          </button>
        </div>
      </figcaption>
      {error && <p className="afk-mermaid-error">{error}</p>}
      {showSource || error || !svg ? (
        <pre className="afk-mermaid-source"><code>{code}</code></pre>
      ) : (
        <div className="afk-mermaid-canvas" dangerouslySetInnerHTML={{ __html: svg }} />
      )}
      {expanded && svg && !error && (
        <div
          className="afk-mermaid-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`${label} 放大预览`}
          onClick={() => setExpanded(false)}
        >
          <div className="afk-mermaid-modal" onClick={event => event.stopPropagation()}>
            <header className="afk-mermaid-modal-bar">
              <span>{label}</span>
              <button
                type="button"
                className="afk-mermaid-btn"
                onClick={() => setExpanded(false)}
                aria-label="关闭预览"
                title="关闭"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </header>
            <div className="afk-mermaid-canvas afk-mermaid-modal-canvas" dangerouslySetInnerHTML={{ __html: svg }} />
          </div>
        </div>
      )}
    </figure>
  );
});
