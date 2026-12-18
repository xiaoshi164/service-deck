import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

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
