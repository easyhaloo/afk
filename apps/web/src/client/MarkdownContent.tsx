import { isValidElement } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MermaidDiagram } from './MermaidDiagram.js';
import { HtmlPreview } from './HtmlPreview.js';

function isRelativeUrl(value: string): boolean {
  return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value.trim());
}

function extractCodeBlock(children: unknown, pattern: RegExp): string | undefined {
  if (!isValidElement<{ className?: string; children?: unknown }>(children)) return undefined;
  const className = children.props?.className ?? '';
  if (!pattern.test(className)) return undefined;
  const raw = children.props?.children;
  if (typeof raw === 'string') return raw.replace(/\n$/, '');
  if (Array.isArray(raw)) return raw.join('').replace(/\n$/, '');
  return undefined;
}

function createComponents(resolveUrl?: (url: string, kind: 'image' | 'link') => string): Components {
  return {
    pre({ children, node: _node, ...props }) {
      const mermaidCode = extractCodeBlock(children, /\blanguage-mermaid(?:chart)?\b/i);
      if (mermaidCode !== undefined) {
        return <MermaidDiagram code={mermaidCode} />;
      }
      const htmlCode = extractCodeBlock(children, /\blanguage-html?\b/i);
      if (htmlCode !== undefined) {
        return <HtmlPreview code={htmlCode} />;
      }
      return <pre {...props}>{children}</pre>;
    },
    a({ href, children, node: _node, ...props }) {
      if (!href) {
        return <span {...props}>{children}</span>;
      }
      const resolved = resolveUrl && isRelativeUrl(href) ? resolveUrl(href, 'link') : href;
      return (
        <a href={resolved} target="_blank" rel="noopener noreferrer" {...props}>
          {children}
        </a>
      );
    },
    img({ src, alt, onError, node: _node, ...props }) {
      const resolved = src && resolveUrl && isRelativeUrl(src) ? resolveUrl(src, 'image') : src;
      return (
        <img
          src={resolved}
          alt={alt ?? ''}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={event => {
            event.currentTarget.style.display = 'none';
            onError?.(event);
          }}
          {...props}
        />
      );
    },
    input({ type, checked, node: _node, ...props }) {
      if (type === 'checkbox') {
        return <input type="checkbox" checked={Boolean(checked)} disabled {...props} />;
      }
      return <input type={type} checked={checked} {...props} />;
    },
    table({ children, node: _node, ...props }) {
      return (
        <div className="afk-markdown-table-wrap">
          <table {...props}>{children}</table>
        </div>
      );
    },
  };
}

const defaultComponents = createComponents();

export function MarkdownContent({ source, className, resolveUrl }: {
  source: string;
  className?: string;
  resolveUrl?: (url: string, kind: 'image' | 'link') => string;
}) {
  const components = resolveUrl ? createComponents(resolveUrl) : defaultComponents;
  return (
    <div className={className ? `afk-markdown ${className}` : 'afk-markdown'}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {source}
      </ReactMarkdown>
    </div>
  );
}
