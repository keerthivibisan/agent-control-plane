import {
  AGENT_EFFORTS,
  MANAGED_PROVIDERS,
  type AgentEffort,
  type ManagedProviderId,
} from '@acp/core';
import { useId } from 'react';
import { Select, TextInput, hintClass, labelClass } from '../../../components/Input';
import { PROVIDER_COPY, SETUP_WIZARD_COPY } from '../../../lib/copy';
import { MODEL_SUGGESTIONS } from '../../../lib/providers';
import { TEAM_ROLES, type RoleChoice, type Team, type TeamRole } from './team';

const C = SETUP_WIZARD_COPY.team;

function RoleRow({
  role,
  choice,
  defaultProvider,
  onChange,
}: {
  role: TeamRole;
  choice: RoleChoice;
  defaultProvider: ManagedProviderId;
  onChange: (next: RoleChoice) => void;
}) {
  const id = useId();
  const name = C.roles[role].name;
  const provider = choice.provider ?? defaultProvider;
  return (
    <div
      className="grid gap-3 py-3 sm:grid-cols-[minmax(0,10rem)_1fr_1fr_1fr] sm:items-start"
      data-testid={`team-role-${role}`}
    >
      <div className="min-w-0">
        <p className="font-medium">{name}</p>
        <p className={hintClass}>{C.roles[role].hint}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${id}-provider`} className={labelClass}>
          {name} {C.provider.toLowerCase()}
        </label>
        <Select
          id={`${id}-provider`}
          value={choice.provider ?? ''}
          onChange={(e) => {
            const next = MANAGED_PROVIDERS.find((p) => p === e.target.value) ?? null;
            onChange({ ...choice, provider: next });
          }}
        >
          <option value="">
            {PROVIDER_COPY.picker.projectDefault(PROVIDER_COPY.name[defaultProvider])}
          </option>
          {MANAGED_PROVIDERS.map((p) => (
            <option key={p} value={p}>
              {PROVIDER_COPY.name[p]}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${id}-model`} className={labelClass}>
          {name} {C.model.toLowerCase()}
        </label>
        <TextInput
          id={`${id}-model`}
          list={`${id}-models`}
          value={choice.model}
          placeholder={C.modelPlaceholder}
          onChange={(e) => onChange({ ...choice, model: e.target.value })}
        />
        <datalist id={`${id}-models`}>
          {MODEL_SUGGESTIONS[provider].map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${id}-effort`} className={labelClass}>
          {name} {C.effort.toLowerCase()}
        </label>
        <Select
          id={`${id}-effort`}
          value={choice.effort ?? ''}
          onChange={(e) => {
            const next: AgentEffort | null =
              AGENT_EFFORTS.find((x) => x === e.target.value) ?? null;
            onChange({ ...choice, effort: next });
          }}
        >
          <option value="">{C.effortDefault}</option>
          {AGENT_EFFORTS.map((x) => (
            <option key={x} value={x}>
              {C.effortWord[x]}
            </option>
          ))}
        </Select>
      </div>
    </div>
  );
}

/** The team step's roles: a provider, model and effort for each, applied to the new workflows. */
export function TeamRoles({
  team,
  defaultProvider,
  onChange,
}: {
  team: Team;
  defaultProvider: ManagedProviderId;
  onChange: (role: TeamRole, next: RoleChoice) => void;
}) {
  return (
    <section className="flex flex-col gap-1" data-testid="wizard-team-roles">
      <h3 className="font-medium">{C.rolesTitle}</h3>
      <p className={hintClass}>{C.rolesHint}</p>
      <div className="divide-y divide-line">
        {TEAM_ROLES.map((role) => (
          <RoleRow
            key={role}
            role={role}
            choice={team[role]}
            defaultProvider={defaultProvider}
            onChange={(next) => onChange(role, next)}
          />
        ))}
      </div>
    </section>
  );
}
