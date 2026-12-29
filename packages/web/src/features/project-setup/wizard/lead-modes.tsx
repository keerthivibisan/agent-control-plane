import { createContext, useContext, type ReactNode } from 'react';

/**
 * The lead's autonomy and required blocks (ADR-0046 §3, §4) are step D: the server side does not
 * exist yet, and this app does not invent it. The setup wizard's Lead step is written against this
 * small interface instead. `available` is the feature check: while it is false the step says
 * "coming with the lead modes" and sends nothing. When step D lands, its client replaces
 * `unavailableLeadModes` in `LeadModesProvider` and the step needs no other change.
 */

export const LEAD_AUTONOMIES = ['strict', 'guided', 'open'] as const;
export type LeadAutonomy = (typeof LEAD_AUTONOMIES)[number];

/** The roles an owner can require in every playbook the lead may use. */
export const REQUIRABLE_ROLES = ['change-reviewer', 'tester', 'researcher'] as const;
export type RequirableRole = (typeof REQUIRABLE_ROLES)[number];

export interface LeadModesSettings {
  autonomy: LeadAutonomy;
  required: readonly RequirableRole[];
}

/** What a new project from the wizard gets: guided, with the change reviewer required. */
export const NEW_PROJECT_LEAD_MODES: LeadModesSettings = Object.freeze({
  autonomy: 'guided',
  required: Object.freeze(['change-reviewer'] as const),
});

export interface LeadModesClient {
  /** False until the server has the lead modes. */
  readonly available: boolean;
  /** The project's saved settings, for a reopened wizard. Rejects when `available` is false. */
  load(projectId: string): Promise<LeadModesSettings>;
  /** Saves the settings (the owner's action, CSRF). Rejects when the server refuses. */
  save(projectId: string, settings: LeadModesSettings): Promise<void>;
}

/** The client until step D: nothing to read or save. */
export const unavailableLeadModes: LeadModesClient = Object.freeze({
  available: false,
  load: () => Promise.reject(new Error('The lead modes are not available on this server.')),
  save: () => Promise.reject(new Error('The lead modes are not available on this server.')),
});

const LeadModesContext = createContext<LeadModesClient>(unavailableLeadModes);

export function LeadModesProvider({
  client,
  children,
}: {
  client: LeadModesClient;
  children: ReactNode;
}) {
  return <LeadModesContext.Provider value={client}>{children}</LeadModesContext.Provider>;
}

export function useLeadModes(): LeadModesClient {
  return useContext(LeadModesContext);
}
