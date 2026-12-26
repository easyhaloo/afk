import { Children, isValidElement, memo, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MermaidDiagram } from './MermaidDiagram.js';
import { HtmlPreview } from './HtmlPreview.js';
import { ArtifactCard } from './ArtifactCard.js';
import { ImageGrid, ImageLightbox, type GalleryImage } from './ImageLightbox.js';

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

function extractImagesFromParagraph(children: ReactNode, resolveUrl?: (url: string, kind: 'image' | 'link') => string): GalleryImage[] | undefined {
  const nodes = Children.toArray(children).filter(child => !(typeof child === 'string' && child.trim() === ''));
  if (nodes.length < 2) return undefined;
  const images: GalleryImage[] = [];
  for (const node of nodes) {
    if (!isValidElement<{ src?: string; alt?: string }>(node)) return undefined;
    const props = node.props;
    if (!props?.src || typeof props.src !== 'string') return undefined;
    const src = resolveUrl && isRelativeUrl(props.src) ? resolveUrl(props.src, 'image') : props.src;
    images.push({ src, alt: typeof props.alt === 'string' ? props.alt : '' });
  }
  return images.length >= 2 ? images : undefined;
}

function ZoomableImage({ src, alt, onError, ...props }: React.ImgHTMLAttributes<HTMLImageElement>) {
  const [open, setOpen] = useState(false);
  if (!src) return null;
  return (
    <>
      <img
        src={src}
        alt={alt ?? ''}
        loading="lazy"
        referrerPolicy="no-referrer"
        className={props.className ? `${props.className} afk-markdown-img-zoom` : 'afk-markdown-img-zoom'}
        onClick={() => setOpen(true)}
        onError={event => {
          event.currentTarget.style.display = 'none';
          onError?.(event);
        }}
        {...props}
      />
      {open && (
        <ImageLightbox
          images={[{ src: String(src), alt: alt ?? '' }]}
          index={0}
          onClose={() => setOpen(false)}
          onSelect={() => {}}
        />
      )}
    </>
  );
}

function looksLikeMarkdownDocument(code: string): boolean {
  if (code.length < 80) return false;
  return /(?:^|\n)#{1,4}\s+\S/.test(code) || /\n\|[^\n]+\|\n\|[\s:|-]+\|/.test(code);
}

function createComponents(
  resolveUrl?: (url: string, kind: 'image' | 'link') => string,
  streaming = false,
): Components {
  return {
    p({ children, node: _node, ...props }) {
      const gallery = extractImagesFromParagraph(children, resolveUrl);
      if (gallery) {
        return <ImageGrid images={gallery} />;
      }
      return <p {...props}>{children}</p>;
    },
    pre({ children, node: _node, ...props }) {
      const mermaidCode = extractCodeBlock(children, /\blanguage-mermaid(?:chart)?\b/i);
      if (mermaidCode !== undefined) {
        return <MermaidDiagram code={mermaidCode} streaming={streaming} />;
      }
      const htmlCode = extractCodeBlock(children, /\blanguage-html?\b/i);
      if (htmlCode !== undefined) {
        return <HtmlPreview code={htmlCode} streaming={streaming} />;
      }
      const mdCode = extractCodeBlock(children, /\blanguage-(?:markdown|md)\b/i);
      if (mdCode !== undefined && looksLikeMarkdownDocument(mdCode)) {
        return <ReactMarkdown remarkPlugins={[remarkGfm]} components={defaultComponents}>{mdCode}</ReactMarkdown>;
      }
      return <pre {...props}>{children}</pre>;
    },
    a({ href, children, node: _node, ...props }) {
      if (!href) {
        return <span {...props}>{children}</span>;
      }
      if (/^\/api\/artifacts\/[a-zA-Z0-9._%-]+(?:[?#].*)?$/.test(href)) {
        const label = typeof children === 'string'
          ? children
          : Array.isArray(children) ? children.filter(c => typeof c === 'string').join('') : undefined;
        return <ArtifactCard url={href} label={label} />;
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
      return <ZoomableImage src={resolved} alt={alt} onError={onError} {...props} />;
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

const defaultComponents = createComponents(undefined, false);
const streamingComponents = createComponents(undefined, true);

function unwrapOuterMarkdownFence(source: string): string {
  const match = source.match(/^\s*```(?:markdown|md)[ \t]*\r?\n([\s\S]*?)(?:\r?\n```[ \t]*)?\s*$/i);
  if (!match) return source;
  const inner = match[1];
  // Only unwrap when the fence contains a full reply (or closed cleanly with no nested outer mismatch).
  if (/^\s*```(?:markdown|md)\b/i.test(inner)) return source;
  return inner;
}

export const MarkdownContent = memo(function MarkdownContent({ source, className, resolveUrl, streaming = false }: {
  source: string;
  className?: string;
  resolveUrl?: (url: string, kind: 'image' | 'link') => string;
  streaming?: boolean;
}) {
  const normalized = useMemo(() => unwrapOuterMarkdownFence(source), [source]);
  const components = useMemo(
    () => (resolveUrl ? createComponents(resolveUrl, streaming) : (streaming ? streamingComponents : defaultComponents)),
    [resolveUrl, streaming],
  );
  return (
    <div className={className ? `afk-markdown ${className}` : 'afk-markdown'}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {normalized}
      </ReactMarkdown>
    </div>
  );
});
