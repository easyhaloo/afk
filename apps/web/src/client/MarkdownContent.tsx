import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

function isRelativeUrl(value: string): boolean {
  return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value.trim());
}

function createComponents(resolveUrl?: (url: string, kind: 'image' | 'link') => string): Components {
  return {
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
