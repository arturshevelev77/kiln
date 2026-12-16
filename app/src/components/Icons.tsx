import {
  ArrowUpLeft,
  BarChart3,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Cpu,
  Globe,
  LayoutGrid,
  MessageSquare,
  PanelLeft,
  Plug,
  Plus,
  RotateCw,
  Settings,
  Upload,
  Wrench,
  type LucideIcon,
} from "lucide-react";

export type IconName =
  | "upload"
  | "book"
  | "plug"
  | "globe"
  | "catalog"
  | "chat"
  | "cpu"
  | "wrench"
  | "bars"
  | "check"
  | "chevron"
  | "chevronDown"
  | "chevronUp"
  | "plus"
  | "panel"
  | "copy"
  | "refresh"
  | "arrowUpLeft"
  | "settings";

const MAP: Record<IconName, LucideIcon> = {
  upload: Upload,
  book: BookOpen,
  plug: Plug,
  globe: Globe,
  catalog: LayoutGrid,
  chat: MessageSquare,
  cpu: Cpu,
  wrench: Wrench,
  bars: BarChart3,
  check: Check,
  chevron: ChevronRight,
  chevronDown: ChevronDown,
  chevronUp: ChevronUp,
  plus: Plus,
  panel: PanelLeft,
  copy: Copy,
  refresh: RotateCw,
  arrowUpLeft: ArrowUpLeft,
  settings: Settings,
};

export default function Icon({
  name,
  size = 16,
  className,
}: {
  name: IconName;
  size?: number;
  className?: string;
}) {
  const C = MAP[name];
  return <C size={size} strokeWidth={1.75} className={`icon ${className ?? ""}`} aria-hidden="true" />;
}
