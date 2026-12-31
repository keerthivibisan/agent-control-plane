import {
  Activity,
  ArrowLeftRight,
  ArrowDown,
  ArrowRight,
  Bot,
  Bug,
  ChartColumn,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Compass,
  Copy,
  Folder,
  GitMerge,
  Inbox,
  Info,
  LayoutDashboard,
  LayoutGrid,
  List,
  MessageSquare,
  Monitor,
  Moon,
  Network,
  NotebookPen,
  Paperclip,
  Pencil,
  Play,
  Plus,
  ScrollText,
  Search,
  SendHorizontal,
  Settings,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkle,
  Sparkles,
  SquareKanban,
  Star,
  Sun,
  Ticket,
  TriangleAlert,
  Workflow,
  WifiOff,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { SVGProps } from 'react';

/**
 * The app's icons: lucide (bundled, tree-shaken), under the names the app already uses. 24×24
 * strokes in `currentColor` at 1.75px, decorative by default (`aria-hidden`): every icon sits next
 * to a visible word or an `aria-label`, so icons never add text.
 */
export type IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & { size?: number };

function icon(Lucide: LucideIcon, name: string) {
  function AppIcon({ size = 18, strokeWidth = 1.75, ...rest }: IconProps) {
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
  AppIcon.displayName = name;
  return AppIcon;
}

export const OverviewIcon = icon(LayoutDashboard, 'OverviewIcon');
export const SessionsIcon = icon(List, 'SessionsIcon');
export const TokensIcon = icon(ChartColumn, 'TokensIcon');
export const ProjectsIcon = icon(Folder, 'ProjectsIcon');
export const SetupIcon = icon(Plus, 'SetupIcon');
export const HealthIcon = icon(Activity, 'HealthIcon');
export const InfoIcon = icon(Info, 'InfoIcon');
export const CopyIcon = icon(Copy, 'CopyIcon');
export const CheckIcon = icon(Check, 'CheckIcon');
export const SunIcon = icon(Sun, 'SunIcon');
export const MoonIcon = icon(Moon, 'MoonIcon');
export const MonitorIcon = icon(Monitor, 'MonitorIcon');
export const ChevronRightIcon = icon(ChevronRight, 'ChevronRightIcon');
export const InboxIcon = icon(Inbox, 'InboxIcon');
export const SparkIcon = icon(Sparkle, 'SparkIcon');

// --- Shell: one icon per sidebar entry, plus the top bar's controls. -----------------------------

export const BoardNavIcon = icon(SquareKanban, 'BoardNavIcon');
export const WorkflowIcon = icon(Workflow, 'WorkflowIcon');
// The Lead page (ADR-0044).
export const LeadIcon = icon(Compass, 'LeadIcon');
export const SkillsIcon = icon(Sparkles, 'SkillsIcon');
export const HarnessIcon = icon(ShieldCheck, 'HarnessIcon');
// The Code map page (ADR-0034, CM-4).
export const CodeMapIcon = icon(Network, 'CodeMapIcon');
export const SettingsIcon = icon(Settings, 'SettingsIcon');
export const GridIcon = icon(LayoutGrid, 'GridIcon');
export const SearchIcon = icon(Search, 'SearchIcon');
export const ChevronDownIcon = icon(ChevronDown, 'ChevronDownIcon');
export const PlusSmallIcon = icon(Plus, 'PlusSmallIcon');
export const TicketIcon = icon(Ticket, 'TicketIcon');
export const ArrowRightIcon = icon(ArrowRight, 'ArrowRightIcon');

// The board's icons (features/board/icons.tsx re-exports them); the alert and ticket types are used
// across the app too.
export const MoveIcon = icon(ArrowLeftRight, 'MoveIcon');
export const AlertIcon = icon(TriangleAlert, 'AlertIcon');
export const FeatureIcon = icon(Star, 'FeatureIcon');
export const BugIcon = icon(Bug, 'BugIcon');
export const ChoreIcon = icon(Wrench, 'ChoreIcon');

// Shared primitives (Dialog).
export const CloseIcon = icon(X, 'CloseIcon');

// Ticket comments the app writes itself (v0.3.0, ADR-0024): the run summary and the merge line.
export const RunSummaryIcon = icon(ScrollText, 'RunSummaryIcon');
export const MergeIcon = icon(GitMerge, 'MergeIcon');

// The project lead's chat (ADR-0047; the assistant of ADR-0035): its floating button, the send
// button, and the marks of what the lead did on the board.
export const SendIcon = icon(SendHorizontal, 'SendIcon');
export const PlayIcon = icon(Play, 'PlayIcon');
export const PencilIcon = icon(Pencil, 'PencilIcon');
export const PaperclipIcon = icon(Paperclip, 'PaperclipIcon');
export const BotIcon = icon(Bot, 'BotIcon');
export const CommentIcon = icon(MessageSquare, 'CommentIcon');
export const QuestionIcon = icon(CircleHelp, 'QuestionIcon');
export const NotesIcon = icon(NotebookPen, 'NotesIcon');
export const ArrowDownIcon = icon(ArrowDown, 'ArrowDownIcon');
export const OfflineIcon = icon(WifiOff, 'OfflineIcon');
export const ShieldAlertIcon = icon(ShieldAlert, 'ShieldAlertIcon');
export const OptionsIcon = icon(SlidersHorizontal, 'OptionsIcon');

/**
 * The lead's chat mark (ADR-0035, ADR-0047): a filled four-point star with a small companion, the common
 * mark for an AI assistant. Drawn here rather than lucide's `Sparkles`, which is the Skills icon.
 */
export function AssistantIcon({ size = 18, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <path d="M10 3c.55 4.6 3.4 7.45 8 8-4.6.55-7.45 3.4-8 8-.55-4.6-3.4-7.45-8-8 4.6-.55 7.45-3.4 8-8Z" />
      <path d="M19 2c.22 1.65 1.15 2.58 2.8 2.8-1.65.22-2.58 1.15-2.8 2.8-.22-1.65-1.15-2.58-2.8-2.8 1.65-.22 2.58-1.15 2.8-2.8Z" />
      <path d="M18.5 16c.15 1.1.75 1.7 1.85 1.85-1.1.15-1.7.75-1.85 1.85-.15-1.1-.75-1.7-1.85-1.85 1.1-.15 1.7-.75 1.85-1.85Z" />
    </svg>
  );
}
