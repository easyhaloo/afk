import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';

export interface GalleryImage {
  src: string;
  alt: string;
}

export function ImageLightbox({
  images,
  index,
  onClose,
  onSelect,
}: {
  images: GalleryImage[];
  index: number;
  onClose: () => void;
  onSelect: (next: number) => void;
}) {
  const current = images[index];
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      else if (event.key === 'ArrowLeft' && images.length > 1) onSelect((index - 1 + images.length) % images.length);
      else if (event.key === 'ArrowRight' && images.length > 1) onSelect((index + 1) % images.length);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [images.length, index, onClose, onSelect]);

  if (!current) return null;

  return (
    <div
      className="afk-mermaid-modal-backdrop afk-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={current.alt || '图片预览'}
      onClick={onClose}
    >
      <div className="afk-lightbox-panel" onClick={event => event.stopPropagation()}>
        <header className="afk-lightbox-bar">
          <span className="afk-lightbox-title">{current.alt || '图片预览'}</span>
          <div className="afk-lightbox-meta">
            {images.length > 1 && <span className="afk-lightbox-count">{index + 1} / {images.length}</span>}
            <button type="button" className="afk-mermaid-btn" onClick={onClose} aria-label="关闭预览" title="关闭">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>
        <div className="afk-lightbox-stage">
          {images.length > 1 && (
            <button
              type="button"
              className="afk-lightbox-nav afk-lightbox-prev"
              aria-label="上一张"
              onClick={() => onSelect((index - 1 + images.length) % images.length)}
            >
              <ChevronLeft size={20} aria-hidden="true" />
            </button>
          )}
          <img src={current.src} alt={current.alt} className="afk-lightbox-img" referrerPolicy="no-referrer" />
          {images.length > 1 && (
            <button
              type="button"
              className="afk-lightbox-nav afk-lightbox-next"
              aria-label="下一张"
              onClick={() => onSelect((index + 1) % images.length)}
            >
              <ChevronRight size={20} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ImageGrid({ images }: { images: GalleryImage[] }) {
  const [active, setActive] = useState<number>();
  const [failed, setFailed] = useState<Set<number>>(() => new Set());
  const visible = images
    .map((img, originalIndex) => ({ ...img, originalIndex }))
    .filter(item => !failed.has(item.originalIndex));
  if (visible.length === 0) return null;

  return (
    <>
      <div className="afk-image-grid" data-count={Math.min(visible.length, 9)}>
        {visible.map((item, visibleIndex) => (
          <button
            key={`${item.src}-${item.originalIndex}`}
            type="button"
            className="afk-image-thumb"
            aria-label={item.alt || `查看第 ${visibleIndex + 1} 张图片`}
            onClick={() => setActive(visibleIndex)}
          >
            <img
              src={item.src}
              alt={item.alt}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setFailed(prev => new Set(prev).add(item.originalIndex))}
            />
          </button>
        ))}
      </div>
      {active !== undefined && (
        <ImageLightbox
          images={visible}
          index={active}
          onClose={() => setActive(undefined)}
          onSelect={setActive}
        />
      )}
    </>
  );
}
