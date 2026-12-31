import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Code2, Copy, Download, Eye, Maximize, X } from 'lucide-react';

function isFullHtmlDocument(code: string): boolean {
  return /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(code);
}

function suggestFilename(code: string): string {
  const titleMatch = code.match(/<title[^>]*>([^<]{1,64})<\/title>/i);
  const raw = titleMatch?.[1]?.trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '');
  return `${raw || 'preview'}.html`;
}

export const HtmlPreview = memo(function HtmlPreview({ code, streaming = false }: { code: string; streaming?: boolean }) {
  const fullDoc = useMemo(() => isFullHtmlDocument(code), [code]);
  const [userShowSource, setUserShowSource] = useState<boolean | undefined>(undefined);
  const showSource = streaming ? true : (userShowSource ?? !fullDoc);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const prevStreaming = useRef(streaming);

  useEffect(() => {
    // Once streaming completes, keep user choice or auto-switch full documents into preview mode.
    if (prevStreaming.current && !streaming && fullDoc && userShowSource === undefined) {
      setUserShowSource(false);
    }
    prevStreaming.current = streaming;
  }, [streaming, fullDoc, userShowSource]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded]);

  const copySource = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  const downloadHtml = () => {
    try {
      const blob = new Blob([code], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = suggestFilename(code);
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      // Ignore download errors.
    }
  };

  return (
    <figure className="afk-mermaid-card afk-html-card">
      <figcaption className="afk-mermaid-bar">
        <span className="afk-mermaid-label">HTML{streaming ? ' · 生成中…' : (fullDoc ? ' 预览' : '')}</span>
        <div className="afk-mermaid-actions">
          {!streaming && (
            <>
              <button
                type="button"
                className="afk-mermaid-btn"
                onClick={() => setExpanded(true)}
                aria-label="放大预览 HTML"
                title="放大预览"
              >
                <Maximize size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="afk-mermaid-btn"
                onClick={() => setUserShowSource(value => !(value ?? !fullDoc))}
                aria-label={showSource ? '预览 HTML' : '查看源码'}
                title={showSource ? '预览 HTML' : '查看源码'}
              >
                {showSource ? <Eye size={13} aria-hidden="true" /> : <Code2 size={13} aria-hidden="true" />}
                <span>{showSource ? '预览' : '源码'}</span>
              </button>
            </>
          )}
          <button
            type="button"
            className="afk-mermaid-btn"
            onClick={downloadHtml}
            aria-label="下载 HTML 文件"
            title="下载 .html"
          >
            <Download size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="afk-mermaid-btn"
            onClick={() => void copySource()}
            aria-label={copied ? '已复制' : '复制 HTML 源码'}
            title={copied ? '已复制' : '复制源码'}
            data-copied={copied || undefined}
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          </button>
        </div>
      </figcaption>
      {showSource ? (
        <pre className="afk-mermaid-source"><code>{code}</code></pre>
      ) : (
        <iframe
          className="afk-html-preview-frame"
          title="HTML 沙箱预览"
          srcDoc={code}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
        />
      )}
      {expanded && (
        <div
          className="afk-mermaid-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="HTML 放大预览"
          onClick={() => setExpanded(false)}
        >
          <div className="afk-mermaid-modal afk-html-modal" onClick={event => event.stopPropagation()}>
            <header className="afk-mermaid-modal-bar">
              <span>HTML 预览</span>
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
            <iframe
              className="afk-html-preview-frame afk-html-modal-frame"
              title="HTML 全屏沙箱预览"
              srcDoc={code}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
            />
          </div>
        </div>
      )}
    </figure>
  );
});
