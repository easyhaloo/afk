import { useEffect, useState } from 'react';
import { Download, Eye, EyeOff, FileText, Maximize, X } from 'lucide-react';

function artifactExt(url: string): string {
  const clean = url.split(/[?#]/, 1)[0] ?? '';
  const match = clean.match(/\.([a-zA-Z0-9]+)$/);
  return match?.[1]?.toLowerCase() ?? '';
}

function artifactName(url: string, label?: string): string {
  if (label && !label.startsWith('/api/artifacts/')) return label;
  const clean = url.split(/[?#]/, 1)[0] ?? '';
  const tail = clean.slice(clean.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

export function ArtifactCard({ url, label }: { url: string; label?: string }) {
  const ext = artifactExt(url);
  const name = artifactName(url, label);
  const isPdf = ext === 'pdf';
  const isImage = ext === 'png' || ext === 'svg';
  const isHtml = ext === 'html' || ext === 'htm';
  const canPreview = isPdf || isImage || isHtml;
  const [open, setOpen] = useState(isPdf);
  const [expanded, setExpanded] = useState(false);
  const downloadUrl = `${url}${url.includes('?') ? '&' : '?'}download=1`;

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded]);

  return (
    <figure className="afk-mermaid-card afk-artifact-card">
      <figcaption className="afk-mermaid-bar">
        <span className="afk-mermaid-label">
          <FileText size={13} aria-hidden="true" />
          <span>{name}</span>
          {ext && <small className="afk-artifact-ext">{ext.toUpperCase()}</small>}
        </span>
        <div className="afk-mermaid-actions">
          {canPreview && (
            <>
              <button
                type="button"
                className="afk-mermaid-btn"
                onClick={() => setExpanded(true)}
                aria-label="放大预览文件"
                title="放大预览"
              >
                <Maximize size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="afk-mermaid-btn"
                onClick={() => setOpen(value => !value)}
                aria-label={open ? '收起预览' : '展开预览'}
                title={open ? '收起预览' : '展开预览'}
              >
                {open ? <EyeOff size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
                <span>{open ? '收起' : '预览'}</span>
              </button>
            </>
          )}
          <a
            className="afk-mermaid-btn"
            href={downloadUrl}
            download={name}
            aria-label={`下载 ${name}`}
            title="下载"
          >
            <Download size={13} aria-hidden="true" />
          </a>
        </div>
      </figcaption>
      {canPreview && open && (
        isImage ? (
          <div className="afk-mermaid-canvas">
            <img src={url} alt={name} className="afk-artifact-img" />
          </div>
        ) : (
          <iframe
            className="afk-html-preview-frame"
            title={name}
            src={url}
            sandbox={isHtml ? 'allow-scripts' : undefined}
            referrerPolicy="no-referrer"
          />
        )
      )}
      {expanded && (
        <div
          className="afk-mermaid-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`${name} 放大预览`}
          onClick={() => setExpanded(false)}
        >
          <div className="afk-mermaid-modal afk-html-modal" onClick={event => event.stopPropagation()}>
            <header className="afk-mermaid-modal-bar">
              <span>{name}</span>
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
            {isImage ? (
              <div className="afk-mermaid-canvas afk-mermaid-modal-canvas">
                <img src={url} alt={name} className="afk-artifact-img" />
              </div>
            ) : (
              <iframe
                className="afk-html-preview-frame afk-html-modal-frame"
                title={`${name} 全屏预览`}
                src={url}
                sandbox={isHtml ? 'allow-scripts' : undefined}
                referrerPolicy="no-referrer"
              />
            )}
          </div>
        </div>
      )}
    </figure>
  );
}
