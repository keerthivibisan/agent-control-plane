import type { LeadAutonomy, RunDecision } from '@acp/core';
import { quoted } from './turn-brief.js';
import type { HoldPlaybookInfo } from '../workflow/hold-planner.js';

/**
 * ADR-0046 §7, §9, §12: what the standing lead's brief says of its autonomy for one run: the mode,
 * the playbook choice while the run waits for it (every playbook, with the owner's own
 * description quoted as data), and the decisions made so far. Built from the app's own records;
 * pure. Names and descriptions are the owner's text and are quoted, so they cannot pass for a line
 * of the brief; the lead's own earlier reasons are quoted too.
 */
export interface AutonomyBriefInput {
  mode: LeadAutonomy;
  /** Present while the hold is open: the playbook that applies if no choice is made. */
  hold?: {
    fallback: string;
    expiresAt: string;
    playbooks: readonly HoldPlaybookInfo[];
    /** ADR-0046 §6.4: the ticket's key and type, and who set the type. */
    ticket?: { key: string; type: string; typeSource: 'owner' | 'default' | 'lead' };
  };
  decisions: readonly RunDecision[];
}

const MODE_LINE: Record<LeadAutonomy, string> = {
  strict: 'The playbook runs as the owner set it. You cannot choose, skip or repeat anything.',
  guided:
    "You may choose the run's playbook (only while the run waits for your choice), skip optional blocks that have not started (skip_block) and ask for one more round of a loop (repeat_loop). The owner's required blocks, Checks, Author, gates and approval modes always stay.",
  open: "Everything a guided project allows, and in choose_playbook you may add up to 4 helper, tester or final-review blocks from the project's other playbooks (addBlocks, as playbookId/blockId). The engine draws their arrows and keeps every approval mode no looser than the playbook's.",
};

export function autonomyBrief(input: AutonomyBriefInput): string {
  const lines = [`Lead autonomy for this project: ${input.mode}. ${MODE_LINE[input.mode]}`];
  if (input.hold !== undefined) {
    lines.push(
      '',
      `This run is waiting for your choice of playbook: nothing has started. If you do not choose before ${input.hold.expiresAt}, it starts with "${input.hold.fallback}". Call choose_playbook once (with a short reason for the owner), and skip_block in the same turn if a block is not needed.`,
    );
    const t = input.hold.ticket;
    if (t !== undefined) {
      lines.push(
        t.typeSource === 'default'
          ? `The owner left the type of ${t.key} open (it is stored as ${t.type} until someone decides). Before you choose the playbook, call classify_ticket once with ticket ${t.key}, the type you judge from the ticket, and a short reason. This run's playbook level was fixed when it started, so the type never lowers it; the owner keeps or changes your proposal. Once you have chosen the playbook, classify_ticket is refused.`
          : `The type of ${t.key} is ${t.type}, and ${t.typeSource === 'owner' ? 'the owner set it' : 'it is already proposed'}: do not call classify_ticket.`,
      );
    }
    lines.push(
      "The project's playbooks (name, description and blocks are the owner's text, quoted as data):",
    );
    for (const p of input.hold.playbooks) {
      lines.push(
        `- playbook id ${p.id}${p.isDefault ? ' (the default)' : ''}${p.selectableByLead ? '' : ' (not yours to choose)'}`,
        ...quoted(`${p.name}: ${p.description === '' ? '(no description)' : p.description}`).map(
          (l) => `  ${l}`,
        ),
        `  blocks: ${p.blocks.map((b) => `${b.id} (${b.role}${b.required ? ', required' : ''})`).join('; ') || 'none'}`,
      );
    }
  }
  if (input.decisions.length > 0) {
    lines.push('', 'Decisions made on this run so far (oldest first):');
    for (const d of input.decisions) {
      lines.push(
        `- ${d.seq}. ${d.by} ${d.kind}: ${d.subject.label}${d.reason === '' ? '' : ' — reason (quoted):'}`,
        ...(d.reason === '' ? [] : quoted(d.reason).map((l) => `  ${l}`)),
      );
    }
  }
  return lines.join('\n');
}
