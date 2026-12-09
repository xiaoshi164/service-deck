import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';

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
    const activeBtn = btnRefs.current.get(value);
    if (activeBtn) ro.observe(activeBtn);
    return () => ro.disconnect();
  }, [measure, options, value]);

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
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
            aria-selected={active}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`relative z-[1] inline-flex items-center justify-center gap-1.5 rounded-full cursor-pointer select-none transition-colors ${buttonClassName} ${
              active
                ? opt.activeClassName || 'text-[var(--text-primary)] font-semibold'
                : opt.inactiveClassName || 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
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
