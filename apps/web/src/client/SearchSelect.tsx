import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';

export interface SelectOption {
  value: string;
  label: string;
  keywords?: string;
  detail?: string;
  disabled?: boolean;
}

interface Props {
  label: string;
  options: readonly SelectOption[];
  value: string;
  onChange: (value: string) => void;
  missingLabel?: string;
  align?: 'start' | 'end';
  disabled?: boolean;
}

export function nextEnabledOption(options: readonly SelectOption[], from: number, direction: 1 | -1) {
  const start = from >= 0 && from < options.length ? from : direction === 1 ? options.length - 1 : 0;
  for (let step = 1; step <= options.length; step++) {
    const index = (start + step * direction + options.length) % options.length;
    if (!options[index].disabled) return index;
  }
  return -1;
}

type Bounds = Pick<DOMRectReadOnly, 'left' | 'right' | 'top' | 'bottom'>;

export function pickerPlacement(anchor: Bounds & { width?: number }, viewport: Bounds, alignRight: boolean) {
  const margin = 8;
  const gap = 6;
  const anchorWidth = anchor.width ?? (anchor.right - anchor.left);
  const width = Math.max(0, Math.min(320, Math.max(220, anchorWidth), viewport.right - viewport.left - 2 * margin));
  const preferredLeft = alignRight ? anchor.right - width : anchor.left;
  const left = Math.max(viewport.left + margin, Math.min(preferredLeft, viewport.right - margin - width));
  const belowTop = Math.max(anchor.bottom + gap, viewport.top + margin);
  const aboveBottom = Math.min(anchor.top - gap, viewport.bottom - margin);
  const below = viewport.bottom - margin - belowTop;
  const above = aboveBottom - viewport.top - margin;
  const opensAbove = below < 220 && above > below;
  return { width, left, top: opensAbove ? aboveBottom : belowTop, opensAbove, maxHeight: Math.max(0, Math.min(280, opensAbove ? above : below)) };
}

export function SearchSelect({ label, options, value, onChange, missingLabel = '所选选项不可用', align = 'start', disabled = false }: Props) {
  const [expanded, setExpanded] = useState(false);
  const chosen = options.find(option => option.value === value);
  const fixedChoice = options.length === 1 && chosen?.value === value;
  const open = expanded && !disabled && !fixedChoice;
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  // Keep small, closed sets scannable. Search is useful once a picker becomes a list.
  const searchable = options.length > 8;
  const normalized = query.trim().toLocaleLowerCase();
  const visible = options.filter(option => `${option.label} ${option.keywords ?? ''} ${option.detail ?? ''}`.toLocaleLowerCase().includes(normalized));
  const index = visible[activeIndex] && !visible[activeIndex].disabled ? activeIndex : nextEnabledOption(visible, -1, 1);

  useEffect(() => {
    if (disabled) setExpanded(false);
  }, [disabled, fixedChoice]);

  useLayoutEffect(() => {
    const panel = popover.current;
    const button = trigger.current;
    if (!open || !panel || !button) return;
    const viewport = window.visualViewport;
    const ownerDialog = button.closest('dialog');

    function position() {
      if (!panel || !button) return;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const rtl = getComputedStyle(button).direction === 'rtl';
      const layout = pickerPlacement(button.getBoundingClientRect(), {
        left, top,
        right: left + (viewport?.width ?? document.documentElement.clientWidth),
        bottom: top + (viewport?.height ?? document.documentElement.clientHeight),
      }, align === 'end' ? !rtl : rtl);
      // Set individual properties so a strict style-src policy can stay in place.
      panel.style.setProperty('--afk-picker-left', `${layout.left}px`);
      panel.style.setProperty('--afk-picker-top', `${layout.top}px`);
      panel.style.setProperty('--afk-picker-width', `${layout.width}px`);
      panel.style.setProperty('--afk-picker-height', `${layout.maxHeight}px`);
      panel.dataset.above = String(layout.opensAbove);
    }

    function onScroll(event: Event) {
      if (event.target instanceof Node && panel?.contains(event.target)) return;
      position();
    }

    function dismiss() {
      setExpanded(false);
    }

    function outside(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Node && !root.current?.contains(target) && !panel?.contains(target)) {
        dismiss();
      }
    }

    function onFocusIn(event: FocusEvent) {
      const target = event.target;
      if (target instanceof Node && !root.current?.contains(target) && !panel?.contains(target)) {
        dismiss();
      }
    }

    position();
    // Keep the popover in the dialog DOM subtree so it participates in modal focus.
    if (!panel.matches(':popover-open')) panel.showPopover();
    if (searchable) search.current?.focus({ preventScroll: true });
    else list.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(button);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', position);
    viewport?.addEventListener('resize', position);
    viewport?.addEventListener('scroll', position);
    ownerDialog?.addEventListener('close', dismiss);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', position);
      viewport?.removeEventListener('resize', position);
      viewport?.removeEventListener('scroll', position);
      ownerDialog?.removeEventListener('close', dismiss);
    };
  }, [open, align, searchable]);

  useEffect(() => {
    const option = list.current?.children[index];
    if (!open || !list.current || !option) return;
    const viewport = list.current.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < viewport.top) list.current.scrollTop += row.top - viewport.top;
    else if (row.bottom > viewport.bottom) list.current.scrollTop += row.bottom - viewport.bottom;
  }, [open, index, query, visible.length]);

  function show(direction?: 'first' | 'last') {
    if (disabled || fixedChoice) return;
    setQuery('');
    const selected = options.findIndex(option => option.value === value && !option.disabled);
    setActiveIndex(direction || selected < 0 ? nextEnabledOption(options, -1, direction === 'last' ? -1 : 1) : selected);
    setExpanded(true);
  }

  function close() {
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function choose(option: SelectOption) {
    if (disabled || option.disabled) return;
    close();
    onChange(option.value);
  }

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(nextEnabledOption(visible, index, event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter' || (!searchable && event.key === ' ')) {
      event.preventDefault();
      if (index >= 0) choose(visible[index]);
    }
  }


  return <div ref={root} className="afk-picker" onBlur={event => {
    const related = event.relatedTarget;
    if (related instanceof Node) {
      if (!event.currentTarget.contains(related) && !popover.current?.contains(related)) {
        setExpanded(false);
      }
      return;
    }
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || (!root.current?.contains(active) && !popover.current?.contains(active))) {
        setExpanded(false);
      }
    });
  }}>
    <button ref={trigger} type="button" disabled={disabled || fixedChoice} className="afk-picker-trigger" aria-label={`${label}：${chosen?.label ?? missingLabel}`}
      aria-expanded={open} aria-haspopup="listbox" aria-controls={open ? listId : undefined}
      onClick={() => open ? close() : show()} onKeyDown={event => {
        if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          show(event.key === 'ArrowDown' ? 'first' : 'last');
        }
      }}>
      <span title={chosen?.label ?? missingLabel}>{chosen?.label ?? missingLabel}</span>{!fixedChoice && <ChevronDown size={14} />}
    </button>
    {open && <div ref={popover} popover="manual" className="afk-picker-layer" data-searchable={searchable}>
      {searchable && <div className="afk-picker-search">
        <Search size={16} aria-hidden="true" />
        <input ref={search} type="search" role="combobox" aria-label={`搜索${label}`} placeholder={`搜索${label}`} aria-autocomplete="list"
          aria-expanded="true" aria-controls={listId} aria-activedescendant={index >= 0 ? `${listId}-${index}` : undefined}
          value={query} onChange={event => { setQuery(event.target.value); setActiveIndex(-1); }} onKeyDown={handleKeys} />
      </div>}
      <ul className="afk-picker-list" role="listbox" aria-label={label} id={listId} ref={list}
        tabIndex={searchable ? undefined : -1} aria-activedescendant={!searchable && index >= 0 ? `${listId}-${index}` : undefined}
        onKeyDown={searchable ? undefined : handleKeys}>
        {visible.map((option, position) => <li key={option.value} id={`${listId}-${position}`} role="option" aria-selected={option.value === value}
          aria-disabled={option.disabled || undefined} data-active={position === index || undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}>
          <span>{option.label}{option.detail && <small>{option.detail}</small>}</span>
          {option.value === value && <Check size={15} aria-hidden="true" />}
        </li>)}
      </ul>
      {visible.length === 0 && <p role="status" className="afk-picker-empty">没有匹配的选项</p>}
    </div>}
  </div>;
}
