import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const markdownComponents: Components = {
  a({ href, children, node: _node, ...props }) {
    if (!href) {
      return <span {...props}>{children}</span>;
    }
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
        {children}
      </a>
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

export function MarkdownContent({ source, className }: { source: string; className?: string }) {
  return (
    <div className={className ? `afk-markdown ${className}` : 'afk-markdown'}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {source}
      </ReactMarkdown>
    </div>
  );
}
