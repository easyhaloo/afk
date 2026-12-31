import { useEffect, useId, type ReactNode } from 'react';
import { X } from 'lucide-react';
import './ui.css';

export interface ModalProps {
  title: ReactNode;
  onClose: () => void;
  closeLabel?: string;
  footer?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function Modal({
  title,
  onClose,
  closeLabel = '关闭',
  footer,
  className,
  children,
}: ModalProps) {
  const titleId = useId();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="afk-ui-modal-backdrop"
      role="presentation"
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={['afk-ui-modal', className].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="afk-ui-modal-header">
          <h2 id={titleId} className="afk-ui-modal-title">{title}</h2>
          <button
            type="button"
            className="afk-ui-btn"
            data-variant="icon"
            aria-label={closeLabel}
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div className="afk-ui-modal-body">{children}</div>
        {footer && <footer className="afk-ui-modal-footer">{footer}</footer>}
      </div>
    </div>
  );
}
