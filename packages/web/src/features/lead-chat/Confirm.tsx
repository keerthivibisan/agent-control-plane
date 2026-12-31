import { useEffect, useRef, type ReactNode } from 'react';

/**
 * An inline second confirmation (a change that weakens the safety floor, a restart): an
 * `alertdialog` that takes focus when it opens, so a keyboard or screen-reader user lands in it,
 * and that Esc dismisses on its own, without closing the panel around it.
 */
export function Confirm({
  label,
  testId,
  className,
  onCancel,
  children,
}: {
  label: string;
  testId: string;
  className: string;
  onCancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div
      ref={ref}
      role="alertdialog"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        onCancel();
      }}
      className={`${className} focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none`}
      data-testid={testId}
    >
      {children}
    </div>
  );
}
