import {
  Activity,
  Bot,
  BotMessageSquare,
  Box,
  BrickWallShield,
  ChefHat,
  Container,
  Crown,
  Database,
  Globe,
  MonitorSmartphone,
  KanbanSquare,
  KeyRound,
  House,
  UsersRound,
  MessagesSquare,
  Network,
  FolderOpen,
  Satellite,
  FolderKanban,
  ScrollText,
  Server,
  Settings,
  Share2,
  StickyNote,
  Sparkles,
  SquareTerminal,
  TrainFront,
} from "lucide-react";

/**
 * The app's areas, as the sidebar (app-sidebar.tsx) lists them and the pop-up
 * windows (components/desktop) name them. One list, so a new page shows up
 * everywhere.
 */
export type NavItem = {
  href: string;
  label: string;
  icon: typeof House;
  exact?: boolean;
  /** a small pill after the name: an early feature that is still changing */
  tag?: "ALPHA";
  /** A collapsible group: the item itself links to its own page, these under it. */
  children?: NavItem[];
};

export const NAV: NavItem[] = [
  // the wallpaper with its widgets (components/desktop)
  { href: "/", label: "Home", icon: House, exact: true },
  // the decisions the Chief of Staff asks the owner for (components/chief); its badge counts those waiting
  { href: "/chief", label: "Chief of Staff", icon: Crown, tag: "ALPHA" },
  // Its sub-items are the projects themselves (ProjectsGroup), loaded live.
  { href: "/projects", label: "Projects", icon: FolderKanban, exact: true },
  { href: "/terminals", label: "Terminals", icon: SquareTerminal },
  { href: "/boards", label: "Boards", icon: StickyNote },
  { href: "/files", label: "Files", icon: FolderOpen },
  { href: "/db", label: "DB Explorer", icon: Database },
  { href: "/processes", label: "Processes", icon: Activity },
  { href: "/chrome", label: "Chrome", icon: Globe },
  { href: "/remote-control", label: "Remote Control", icon: MonitorSmartphone },
  { href: "/agents", label: "Agents", icon: Bot },
  { href: "/agent-to-agent", label: "Agent to Agent", icon: BotMessageSquare },
  { href: "/docker", label: "Docker", icon: Container },
  { href: "/services", label: "Services", icon: Server },
  { href: "/nginx", label: "Nginx", icon: Network },
  { href: "/firewall", label: "Firewall", icon: BrickWallShield },
  { href: "/railway", label: "Railway", icon: TrainFront },
  // the simulation workers lent to outside agents (the frontier bridge, src/lib/peers)
  { href: "/frontier", label: "Frontier", icon: Satellite },
  { href: "/diagrams", label: "Diagrams", icon: Share2 },
  { href: "/recipes", label: "Recipes", icon: ChefHat },
  { href: "/logs", label: "Logs", icon: ScrollText },
  { href: "/logins", label: "Logins", icon: KeyRound },
  { href: "/claude", label: "Claude", icon: Sparkles },
  {
    href: "/teams",
    label: "Team",
    icon: UsersRound,
    exact: true,
    children: [
      { href: "/comms", label: "Comms", icon: MessagesSquare },
      { href: "/agents3d", label: "Agents City", icon: Box },
      { href: "/tasks", label: "Tasks", icon: KanbanSquare },
    ],
  },
  { href: "/settings", label: "Settings", icon: Settings },
];

export const isActive = (item: NavItem, pathname: string) =>
  item.exact
    ? pathname === item.href
    : pathname === item.href || pathname.startsWith(`${item.href}/`);

/** Every page as one list, a group's children after it. */
export const NAV_FLAT: NavItem[] = NAV.flatMap((i) => [i, ...(i.children ?? [])]);
export const NAV_HREFS = NAV_FLAT.map((i) => i.href);
