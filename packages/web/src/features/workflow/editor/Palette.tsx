import type { WorkflowGraphV3 } from '@acp/core';
import * as RadixMenu from '@radix-ui/react-dropdown-menu';
import { useState, type Dispatch, type MouseEvent } from 'react';
import { buttonClass } from '../../../components/Button';
import { CheckIcon, ChevronDownIcon, PlusSmallIcon } from '../../../components/icons';
import { floatingClass } from '../../../components/Menu';
import { HARNESS_BLOCKS_COPY, WORKFLOW_GRAPH_COPY } from '../../../lib/copy';
import { AgentBlockIcon, AuthorIcon, ResearcherIcon, ROLE_ICON } from '../icons';
import { EDITOR_COPY, type PresetKey } from './copy';
import {
  authorAvailability,
  checksAvailability,
  paletteAvailability,
  type CheckBlockItem,
  type EditorAction,
} from './state';

const P = WORKFLOW_GRAPH_COPY.palette;
const N = EDITOR_COPY.palette;
const T = EDITOR_COPY.toolbar;
type WorkflowGraph = WorkflowGraphV3;

/**
 * The menu's agent groups (ADR-0037): the one Agent block, then the presets, each an agent with
 * its arrow already drawn. The helper pool is a helper with "This helper is the helper pool" on.
 */
const GROUPS: readonly { label: string; items: readonly PresetKey[] }[] = [
  { label: N.agentGroup, items: ['agent'] },
  {
    label: N.presetGroup,
    items: ['researcher', 'planner', 'helper', 'change-reviewer', 'final-reviewer', 'tester'],
  },
];

const ITEM_ICON: Readonly<Record<PresetKey, (typeof ROLE_ICON)['lead']>> = {
  agent: AgentBlockIcon,
  researcher: ResearcherIcon,
  planner: ROLE_ICON.planner,
  helper: ROLE_ICON.helper,
  'change-reviewer': ROLE_ICON.reviewer,
  'final-reviewer': ROLE_ICON.reviewer,
  tester: ROLE_ICON.tester,
};

const ITEM_CLASS =
  'group flex cursor-default items-start gap-2.5 rounded-control px-2 py-1.5 outline-none select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent focus-visible:outline-solid data-[disabled]:cursor-not-allowed data-[highlighted]:bg-hover';

/** In the order a change meets them. */
const CHECK_ITEMS: readonly CheckBlockItem[] = ['change', 'merge', 'branch'];

/**
 * A Checks block the menu can add (ADR-0027 §5, ADR-0028 §2): on a change, linked from the
 * selected helper or tester when it has none yet (else the first without one); before the lead's
 * merge, between the lead and the ticket branch; or on the branch, just before the Finish block.
 * Each is optional, so each place is offered while the workflow has room for it.
 */
function AddChecksItem({
  place,
  graph,
  near,
  dispatch,
}: {
  place: CheckBlockItem;
  graph: WorkflowGraph;
  near: string | undefined;
  dispatch: Dispatch<EditorAction>;
}) {
  const H = HARNESS_BLOCKS_COPY.palette;
  const availability = checksAvailability(graph, place);
  return (
    <RadixMenu.Item
      disabled={!availability.ok}
      onSelect={() => dispatch({ type: 'add-checks', place, near })}
      data-testid={`palette-checks-${place}`}
      className={ITEM_CLASS}
    >
      <span className="mt-0.5 flex shrink-0 text-dim group-data-[disabled]:opacity-60">
        <CheckIcon size={15} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="font-medium text-ink group-data-[disabled]:text-dim">
          {H.items[place]}
        </span>
        <span className="text-caption text-dim" data-testid="palette-hint">
          {availability.ok ? H.hints[place] : availability.reason}
        </span>
      </span>
    </RadixMenu.Item>
  );
}

/**
 * The Author block (ADR-0038 §4): a routing block, not an agent, explained in its hint; disabled
 * once the workflow has one.
 */
function AddAuthorItem({
  graph,
  dispatch,
}: {
  graph: WorkflowGraph;
  dispatch: Dispatch<EditorAction>;
}) {
  const U = EDITOR_COPY.author;
  const availability = authorAvailability(graph);
  return (
    <RadixMenu.Item
      disabled={!availability.ok}
      onSelect={() => dispatch({ type: 'add-author' })}
      data-testid="palette-author"
      title={U.hint}
      className={ITEM_CLASS}
    >
      <span className="mt-0.5 flex shrink-0 text-danger group-data-[disabled]:opacity-60">
        <AuthorIcon size={15} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="font-medium text-ink group-data-[disabled]:text-dim">{U.item}</span>
        <span className="text-caption text-dim" data-testid="palette-hint">
          {availability.ok ? U.hint : availability.reason}
        </span>
      </span>
    </RadixMenu.Item>
  );
}

/**
 * One block the menu can add: its name and, underneath, what it does, or why it can't be added
 * (the workflow already has the most blocks of its kind). A full item is disabled (Radix skips it
 * with the arrows) but stays readable, so the reason is in plain sight rather than in a tooltip.
 */
function AddItem({
  item,
  graph,
  near,
  dispatch,
}: {
  item: PresetKey;
  graph: WorkflowGraph;
  near: string | undefined;
  dispatch: Dispatch<EditorAction>;
}) {
  const availability = paletteAvailability(graph, item);
  const Icon = ITEM_ICON[item];
  return (
    <RadixMenu.Item
      disabled={!availability.ok}
      onSelect={() => dispatch({ type: 'add', item, near })}
      data-testid={`palette-${item}`}
      className={ITEM_CLASS}
    >
      <span className="mt-0.5 flex shrink-0 text-dim group-data-[disabled]:opacity-60">
        <Icon size={15} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="font-medium text-ink group-data-[disabled]:text-dim">{N.items[item]}</span>
        <span className="text-caption text-dim" data-testid="palette-hint">
          {availability.ok ? N.hints[item] : availability.reason}
        </span>
      </span>
    </RadixMenu.Item>
  );
}

/**
 * "Add block": a menu button over the blocks the owner can add, in four groups (the Agent block;
 * the presets, an agent with its arrow drawn; checks; routing, the Author block), each limited by core's counts per role or
 * the Checks blocks' places. The new block lands in its role's place and is selected, so its
 * settings open at once.
 */
export function Palette({
  graph,
  dispatch,
  selectedNode,
}: {
  graph: WorkflowGraph;
  dispatch: Dispatch<EditorAction>;
  /** The selected block: a change Checks block or a change reviewer is linked from it. */
  selectedNode?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <RadixMenu.Root open={open} onOpenChange={setOpen} modal={false}>
      <RadixMenu.Trigger
        asChild
        // Radix opens on pointerdown and keys; a click with no pointer behind it (assistive tech,
        // `element.click()`) opens it too, as the shared Menu does.
        onClick={(e: MouseEvent) => {
          if (e.detail === 0) setOpen((o) => !o);
        }}
      >
        <button type="button" className={buttonClass('secondary', 'sm')} data-testid="add-block">
          <PlusSmallIcon size={14} />
          {T.addBlock}
          <ChevronDownIcon size={14} className="-mr-0.5 text-dim" />
        </button>
      </RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          loop
          aria-label={P.label}
          data-testid="palette"
          // The palette is long: it scrolls inside the room Radix measured, so its last blocks stay
          // reachable when the Add block button sits low (the playbook list is above the canvas).
          className={`${floatingClass} flex max-h-[var(--radix-dropdown-menu-content-available-height)] w-80 max-w-[calc(100vw-1rem)] flex-col overflow-y-auto p-2 focus:outline-none`}
        >
          {GROUPS.map((group, i) => (
            <RadixMenu.Group key={group.label}>
              {i > 0 ? <RadixMenu.Separator className="-mx-2 my-2 h-px bg-line" /> : null}
              <RadixMenu.Label className="px-2 pt-1 pb-1 text-caption font-semibold text-dim">
                {group.label}
              </RadixMenu.Label>
              {group.items.map((item) => (
                <AddItem
                  key={item}
                  item={item}
                  graph={graph}
                  near={selectedNode}
                  dispatch={dispatch}
                />
              ))}
            </RadixMenu.Group>
          ))}
          <RadixMenu.Group>
            <RadixMenu.Separator className="-mx-2 my-2 h-px bg-line" />
            <RadixMenu.Label className="px-2 pt-1 pb-1 text-caption font-semibold text-dim">
              {HARNESS_BLOCKS_COPY.palette.group}
            </RadixMenu.Label>
            {CHECK_ITEMS.map((place) => (
              <AddChecksItem
                key={place}
                place={place}
                graph={graph}
                near={selectedNode}
                dispatch={dispatch}
              />
            ))}
          </RadixMenu.Group>
          <RadixMenu.Group>
            <RadixMenu.Separator className="-mx-2 my-2 h-px bg-line" />
            <RadixMenu.Label className="px-2 pt-1 pb-1 text-caption font-semibold text-dim">
              {EDITOR_COPY.author.group}
            </RadixMenu.Label>
            <AddAuthorItem graph={graph} dispatch={dispatch} />
          </RadixMenu.Group>
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}
