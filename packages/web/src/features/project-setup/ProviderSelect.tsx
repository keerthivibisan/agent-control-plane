import { MANAGED_PROVIDERS, type ManagedProviderId } from '@acp/core';
import { useId } from 'react';
import { Select, hintClass, labelClass } from '../../components/Input';
import { PROVIDER_COPY } from '../../lib/copy';

/** The project's default provider (ADR-0031): Claude Code or Codex. */
export function ProviderSelect({
  value,
  onChange,
}: {
  value: ManagedProviderId;
  onChange: (next: ManagedProviderId) => void;
}) {
  const id = useId();
  const V = PROVIDER_COPY;
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="settings-provider">
      <label htmlFor={id} className={labelClass}>
        {V.settings.label}
      </label>
      <Select
        id={id}
        value={value}
        onChange={(e) => {
          const next = MANAGED_PROVIDERS.find((x) => x === e.target.value);
          if (next !== undefined) onChange(next);
        }}
        aria-describedby={`${id}-hint`}
        className="max-w-xs"
      >
        {MANAGED_PROVIDERS.map((x) => (
          <option key={x} value={x}>
            {V.name[x]}
          </option>
        ))}
      </Select>
      <span id={`${id}-hint`} className={hintClass}>
        {V.settings.hint}
      </span>
    </div>
  );
}
