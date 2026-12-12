import { createElement } from 'react';
import {
  Braces,
  CalendarClock,
  GitBranch,
  Globe,
  Hourglass,
  type LucideIcon,
  type LucideProps,
  Mail,
  Merge,
  Play,
  ScrollText,
  Shapes,
  Webhook,
} from 'lucide-react';

export const NODE_ICONS: Record<string, LucideIcon> = {
  manual_trigger: Play,
  webhook_trigger: Webhook,
  schedule_trigger: CalendarClock,
  http_request: Globe,
  condition: GitBranch,
  transform: Braces,
  delay: Hourglass,
  merge: Merge,
  log: ScrollText,
  email_notification: Mail,
};

export function iconForNodeType(type: string): LucideIcon {
  return NODE_ICONS[type] ?? Shapes;
}

/** Icon for a node type, rendered via createElement so callers do not create components during render. */
export function NodeTypeIcon({ type, ...props }: { type: string } & LucideProps) {
  return createElement(iconForNodeType(type), props);
}
