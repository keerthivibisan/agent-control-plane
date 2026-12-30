import type { TicketPriority, TicketStage, TicketType } from '@acp/core';
import {
  ChevronDown,
  ChevronsUp,
  ChevronUp,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleDotDashed,
  CircleEllipsis,
  CirclePlay,
  CircleX,
  Equal,
  Gauge,
  Import,
  Play,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { ComponentType } from 'react';
import {
  AlertIcon,
  BoardNavIcon,
  BugIcon,
  ChoreIcon,
  FeatureIcon,
  HarnessIcon,
  MoveIcon,
  PlusSmallIcon,
  type IconProps,
} from '../../components/icons';

/*
 * The board's icons: lucide, like components/icons.tsx (24×24 strokes at 1.75px, decorative,
 * `aria-hidden`). Each one sits next to a word or an accessible name, so icons never add text.
 */

function icon(Lucide: LucideIcon, name: string): ComponentType<IconProps> {
  function BoardIcon({ size = 18, strokeWidth = 1.75, ...rest }: IconProps) {
    return (
      <Lucide
        size={size}
        strokeWidth={strokeWidth}
        aria-hidden="true"
        focusable="false"
        {...rest}
      />
    );
  }
  BoardIcon.displayName = name;
  return BoardIcon;
}

export { AlertIcon, MoveIcon };
export const BoardIcon = BoardNavIcon;
export const PlusIcon = PlusSmallIcon;
export const ImportIcon = icon(Import, 'ImportIcon');
export const HelpersIcon = icon(Users, 'HelpersIcon');
export const BudgetIcon = icon(Gauge, 'BudgetIcon');
export const StartIcon = icon(Play, 'StartIcon');
export const CheckCircleIcon = icon(CircleCheck, 'CheckCircleIcon');

export const TICKET_TYPE_ICON: Readonly<Record<TicketType, ComponentType<IconProps>>> = {
  feature: FeatureIcon,
  bug: BugIcon,
  chore: ChoreIcon,
  harness: HarnessIcon,
};

/**
 * One glyph per stage, in the familiar circle language (dashed = not started, play = agents at work,
 * check = done), with a status color. The column title always says the stage in words.
 */
export const STAGE_ICON: Readonly<
  Record<TicketStage, { Icon: ComponentType<IconProps>; tone: string }>
> = {
  BACKLOG: { Icon: icon(CircleDashed, 'BacklogIcon'), tone: 'text-dim' },
  READY: { Icon: icon(Circle, 'ReadyIcon'), tone: 'text-ink' },
  PLANNING: { Icon: icon(CircleDotDashed, 'PlanningIcon'), tone: 'text-accent' },
  PLAN_REVIEW: { Icon: icon(CircleEllipsis, 'PlanReviewIcon'), tone: 'text-warning' },
  WORKING: { Icon: icon(CirclePlay, 'WorkingIcon'), tone: 'text-status-active' },
  NEEDS_YOU: { Icon: AlertIcon, tone: 'text-warning' },
  IN_REVIEW: { Icon: icon(CircleDot, 'InReviewIcon'), tone: 'text-accent' },
  DONE: { Icon: CheckCircleIcon, tone: 'text-success' },
  CANCELLED: { Icon: icon(CircleX, 'CancelledIcon'), tone: 'text-dim' },
};

/** Chevrons per priority (down, level, up, double up); the word is always shown beside it. */
export const PRIORITY_ICON: Readonly<Record<TicketPriority, ComponentType<IconProps>>> = {
  low: icon(ChevronDown, 'LowPriorityIcon'),
  medium: icon(Equal, 'MediumPriorityIcon'),
  high: icon(ChevronUp, 'HighPriorityIcon'),
  urgent: icon(ChevronsUp, 'UrgentPriorityIcon'),
};

/** GitHub's mark (Octicons `mark-github`, 16px), drawn in the text colour. */
export function GitHubMark({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  );
}
