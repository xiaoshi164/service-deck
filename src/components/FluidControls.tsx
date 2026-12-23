import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

function isReducedMotionActive(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.documentElement.dataset.motion === 'reduced') return true;
  if (
    document.documentElement.dataset.motion !== 'fluid' &&
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  ) {
    return true;
  }
  return false;
}

/**
 * Keeps an overlay / popover / toast mounted briefly on close so its CSS exit
 * animation can complete without blocking pointer events.
 */
export function useAnimatedPresence(
  open: boolean,
  exitMs = 125
): { mounted: boolean; exiting: boolean } {
  const [mounted, setMounted] = useState(open);
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setExiting(false);
      return;
    }
    if (!mounted) return;
    if (isReducedMotionActive() || exitMs <= 0) {
      setMounted(false);
      setExiting(false);
      return;
    }
    setExiting(true);
    const timer = window.setTimeout(() => {
      setMounted(false);
      setExiting(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs, mounted]);

  return { mounted: open || mounted, exiting: !open && exiting };
}

/**
 * Wraps any modal/drawer that uses `.sd-modal-backdrop` and `.sd-modal-sheet` (or `.sd-drawer-sheet`)
 * and plays a damped 125ms exit transition when `open` turns false, preserving the last valid
 * children snapshot during the exit frames.
 */
export const ModalPresence: React.FC<{
  open: boolean;
  exitMs?: number;
  children: React.ReactNode;
}> = ({ open, exitMs = 125, children }) => {
  const { mounted, exiting } = useAnimatedPresence(open, exitMs);
  const lastValidChildrenRef = useRef<React.ReactNode>(children);
  if (open && children) {
    lastValidChildrenRef.current = children;
  }
  if (!mounted) return null;
  const content = open ? children : lastValidChildrenRef.current;
  if (!content) return null;
  if (exiting) {
    return (
      <div className="sd-presence-exit" aria-hidden="true">
        {content}
      </div>
    );
  }
  return <>{content}</>;
};

/**
 * Smooth zero-JS CSS Grid 0fr -> 1fr collapsible container.
 */
export const CollapsibleSection: React.FC<{
  open: boolean;
  className?: string;
  innerClassName?: string;
  children: React.ReactNode;
}> = ({ open, className = '', innerClassName = '', children }) => {
  return (
    <div
      data-open={open ? 'true' : 'false'}
      aria-hidden={!open}
      className={`sd-collapse-grid ${className}`}
    >
      <div className={`sd-collapse-inner ${innerClassName}`}>{children}</div>
    </div>
  );
};

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  title?: string;
  activeClassName?: string;
  inactiveClassName?: string;
}

interface SlidingSegmentedControlProps<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  className?: string;
  buttonClassName?: string;
  sliderClassName?: string;
  ariaLabel?: string;
}

export function SlidingSegmentedControl<T extends string>({
  value,
  options,
  onChange,
  className = '',
  buttonClassName = '',
  sliderClassName = '',
  ariaLabel,
}: SlidingSegmentedControlProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const [slider, setSlider] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const measure = useCallback(() => {
    const activeBtn = btnRefs.current.get(value);
    if (!activeBtn) {
      setSlider((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const left = activeBtn.offsetLeft;
    const width = activeBtn.offsetWidth;
    setSlider((prev) =>
      prev.ready && prev.left === left && prev.width === width
        ? prev
        : { left, width, ready: width > 0 }
    );
  }, [value]);

  useLayoutEffect(() => {
    measure();
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(container);
    for (const btn of btnRefs.current.values()) {
      if (btn) ro.observe(btn);
    }
    return () => ro.disconnect();
  }, [measure, options, value]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (options.length < 2) return;
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const idx = options.findIndex((o) => o.value === value);
    const cur = idx >= 0 ? idx : 0;
    const nextIdx =
      e.key === 'ArrowRight'
        ? (cur + 1) % options.length
        : (cur - 1 + options.length) % options.length;
    const nextOpt = options[nextIdx];
    onChange(nextOpt.value);
    btnRefs.current.get(nextOpt.value)?.focus();
  };

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={`sd-segmented ${className}`}
    >
      <div
        aria-hidden="true"
        className={`sd-seg-slider ${sliderClassName}`}
        style={{
          transform: `translateX(${slider.left}px)`,
          width: `${slider.width}px`,
          opacity: slider.ready ? 1 : 0,
        }}
      />
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current.set(opt.value, el);
            }}
            type="button"
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`relative z-[1] inline-flex items-center justify-center gap-1.5 rounded-full cursor-pointer select-none transition-[color,transform,opacity] duration-150 active:scale-[0.965] ${buttonClassName} ${
              active
                ? opt.activeClassName || 'text-[var(--text-primary)] font-semibold'
                : opt.inactiveClassName ||
                  'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

interface M3SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  className?: string;
}

export const M3Switch: React.FC<M3SwitchProps> = ({
  checked,
  onChange,
  disabled = false,
  title,
  ariaLabel,
  className = '',
}) => {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel || title}
      title={title}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      className={`sd-m3-switch ${checked ? 'on' : ''} ${className}`}
    />
  );
};

export interface ThemedSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface ThemedSelectProps {
  id?: string;
  value: string;
  options: ThemedSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  size?: 'sm' | 'md';
  className?: string;
  ariaLabel?: string;
}

/**
 * Theme-native portaled select dropdown that adapts seamlessly to all 6 ServiceDeck
 * themes (dark & light), avoids OS-native popup color mismatches in WebView2, and
 * auto-flips upward / clamps within the viewport.
 */
export const ThemedSelect: React.FC<ThemedSelectProps> = ({
  id,
  value,
  options,
  onChange,
  disabled = false,
  placeholder = '请选择',
  size = 'md',
  className = '',
  ariaLabel,
}) => {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const presence = useAnimatedPresence(open, 115);

  const selectedOption = options.find((opt) => opt.value === value);
  const displayLabel = selectedOption?.label ?? (value || placeholder);

  const positionMenu = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;
    const gap = 4;

    const minW = Math.max(rect.width, 132);
    const maxW = Math.min(440, vw - margin * 2);
    menu.style.minWidth = `${Math.min(minW, maxW)}px`;
    menu.style.maxWidth = `${maxW}px`;

    const menuW = Math.min(menu.offsetWidth || minW, maxW);
    const menuH = Math.min(menu.offsetHeight || 220, 260);
    const spaceBelow = vh - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const openUp = spaceBelow < menuH && spaceAbove > spaceBelow;

    const left = Math.max(margin, Math.min(rect.left, vw - menuW - margin));
    const top = openUp
      ? Math.max(margin, rect.top - gap - menuH)
      : Math.min(rect.bottom + gap, vh - menuH - margin);

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.style.transformOrigin = openUp ? 'bottom center' : 'top center';
  }, []);

  useLayoutEffect(() => {
    if (!presence.mounted) return;
    positionMenu();
  }, [presence.mounted, open, options.length, positionMenu]);

  useEffect(() => {
    if (!open) return;
    const idx = options.findIndex((o) => o.value === value && !o.disabled);
    setHighlightIdx(idx >= 0 ? idx : options.findIndex((o) => !o.disabled));
  }, [open, options, value]);

  useEffect(() => {
    if (!open) return;

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (triggerRef.current?.contains(target) || menuRef.current?.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const enabledIndices = options
          .map((o, i) => (o.disabled ? -1 : i))
          .filter((i) => i >= 0);
        if (enabledIndices.length === 0) return;
        const pos = enabledIndices.indexOf(highlightIdx);
        const nextPos =
          e.key === 'ArrowDown'
            ? pos < 0
              ? 0
              : (pos + 1) % enabledIndices.length
            : pos < 0
              ? enabledIndices.length - 1
              : (pos - 1 + enabledIndices.length) % enabledIndices.length;
        setHighlightIdx(enabledIndices[nextPos]);
        return;
      }
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        const enabledIndices = options
          .map((o, i) => (o.disabled ? -1 : i))
          .filter((i) => i >= 0);
        if (enabledIndices.length === 0) return;
        setHighlightIdx(
          e.key === 'Home' ? enabledIndices[0] : enabledIndices[enabledIndices.length - 1]
        );
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        if (highlightIdx >= 0 && options[highlightIdx] && !options[highlightIdx].disabled) {
          e.preventDefault();
          onChange(options[highlightIdx].value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };

    const onScrollOrResize = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) {
        return;
      }
      positionMenu();
    };

    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open, options, highlightIdx, onChange, positionMenu]);

  const sizeCls =
    size === 'sm' ? 'h-7 px-2 text-[11px] gap-1.5' : 'h-8 px-2.5 text-xs gap-2';

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        disabled={disabled}
        title={selectedOption?.description ? `${displayLabel} · ${selectedOption.description}` : displayLabel}
        onClick={() => {
          if (!disabled) setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={`w-full rounded-lg bg-[var(--bg-input)] border transition-colors flex items-center justify-between text-left outline-none cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${sizeCls} ${
          open
            ? 'border-[var(--accent)] ring-1 ring-[var(--accent-ring)] text-[var(--text-primary)]'
            : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)] focus:border-[var(--accent)] text-[var(--text-primary)]'
        } ${className}`}
      >
        <span className={`truncate ${selectedOption ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'}`}>
          {displayLabel}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
            open ? 'rotate-180 text-[var(--accent-text)]' : ''
          }`}
        />
      </button>

      {presence.mounted &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className={`${
              presence.exiting ? 'sd-popover-exit' : 'sd-popover-enter'
            } fixed z-[9999] max-h-[260px] overflow-y-auto p-1 rounded-xl bg-[var(--surface-2)] border border-[var(--border-strong)] text-[var(--text-primary)] select-none`}
          >
            {options.map((opt, idx) => {
              const selected = opt.value === value;
              const highlighted = idx === highlightIdx;
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={opt.disabled}
                  onMouseEnter={() => setHighlightIdx(idx)}
                  onClick={() => {
                    if (opt.disabled) return;
                    onChange(opt.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                  className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                    size === 'sm' ? 'text-[11px]' : 'text-xs'
                  } ${
                    selected
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                      : highlighted
                        ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]'
                        : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate">{opt.label}</div>
                    {opt.description && (
                      <div className="text-[10px] font-mono text-[var(--text-muted)] truncate mt-0.5">
                        {opt.description}
                      </div>
                    )}
                  </div>
                  {selected && (
                    <Check className="w-3.5 h-3.5 shrink-0 text-[var(--accent-text)]" />
                  )}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
};
