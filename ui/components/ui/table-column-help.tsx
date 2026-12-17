'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

type ColumnHeaderTooltipProps = {
  description: string;
  align?: 'left' | 'right' | 'center';
};

export function ColumnHeaderTooltip({ description, align = 'left' }: ColumnHeaderTooltipProps) {
  const marker = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const trigger = marker.current?.parentElement;
    if (!trigger) return;
    const show = () => setVisible(true);
    const hide = () => setVisible(false);
    const dismiss = (event: KeyboardEvent) => { if (event.key === 'Escape') hide(); };
    trigger.addEventListener('mouseenter', show);
    trigger.addEventListener('mouseleave', hide);
    trigger.addEventListener('focus', show);
    trigger.addEventListener('blur', hide);
    trigger.addEventListener('keydown', dismiss);
    return () => {
      trigger.removeEventListener('mouseenter', show);
      trigger.removeEventListener('mouseleave', hide);
      trigger.removeEventListener('focus', show);
      trigger.removeEventListener('blur', hide);
      trigger.removeEventListener('keydown', dismiss);
    };
  }, []);

  // Measure the wrapped bubble outside the scrolling table, then keep it in the viewport.
  useLayoutEffect(() => {
    const trigger = marker.current?.parentElement;
    const tip = bubble.current;
    if (!visible || !trigger || !tip) return;
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const { width, height } = tip.getBoundingClientRect();
      const left = align === 'right' ? rect.right - width
        : align === 'center' ? rect.left + (rect.width - width) / 2 : rect.left;
      const top = rect.bottom + height + 14 > window.innerHeight ? rect.top - height - 6 : rect.bottom + 6;
      tip.style.left = Math.max(8, Math.min(left, document.documentElement.clientWidth - width - 8)) + 'px';
      tip.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + 'px';
    };
    position();
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    return () => {
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
    };
  }, [visible, description, align]);

  return <>
    <span ref={marker} hidden />
    {visible && createPortal(
      <span ref={bubble} role="tooltip"
        className="pointer-events-none fixed left-0 top-0 z-[100] w-64 max-w-[calc(100vw-1rem)] whitespace-normal rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-left text-xs font-normal normal-case leading-snug tracking-normal text-slate-300 shadow-xl [overflow-wrap:anywhere]">
        {description}
      </span>, document.body)}
  </>;
}

export function ColumnHeaderLabel({
  label,
  description,
  align = 'left',
}: {
  label: string;
  description: string;
  align?: 'left' | 'right' | 'center';
}) {
  return (
    <span
      tabIndex={0}
      aria-label={`${label}: ${description}`}
      className={`group relative inline-flex max-w-full cursor-help items-center ${align === 'right' ? 'justify-end' : align === 'center' ? 'justify-center' : ''}`}
    >
      <span className="truncate">{label}</span>
      <ColumnHeaderTooltip description={description} align={align} />
    </span>
  );
}
