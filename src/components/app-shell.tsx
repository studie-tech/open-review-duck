"use client";

import { UserButton } from "@clerk/nextjs";
import {
  ArrowRight,
  Flame,
  FlaskConical,
  GitBranch,
  GitPullRequest,
  Keyboard,
  LayoutDashboard,
  MoreHorizontal,
  PlugZap,
  Search,
  Settings,
  Sparkles,
  Trophy,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { AiUsageChip } from "~/components/ai-usage-chip";
import { BrandMark } from "~/components/brand-mark";
import {
  CommandCenter,
  type CommandCenterItem,
  type CommandCenterMode,
  ShortcutHint,
  ShortcutSequenceIndicator,
  useCommandCenterBindings,
} from "~/components/command-center";
import { usePendingNavigation } from "~/components/navigation-progress";
import { PageCommandCenterProvider } from "~/components/page-command-center";
import { ThemeToggle } from "~/components/theme-toggle";
import { LinkNavigationStatus } from "~/components/ui/link-status";
import { Spinner } from "~/components/ui/spinner";
import { WorkspaceAccessProvider } from "~/components/workspace-access";
import { WorkspaceSwitcher } from "~/components/workspace-switcher";
import type { DeploymentMode } from "~/lib/deployment";
import {
  commandMenuShortcut,
  type KeyboardShortcut,
  shortcutHelpShortcut,
} from "~/lib/keyboard-shortcuts";
import { sidebarGuidance } from "~/lib/sidebar-guidance";
import { cn } from "~/lib/utils";
import { scheduleWhileVisible } from "~/lib/visible-schedule";
import { api, type RouterOutputs } from "~/trpc/react";

const allNavigation = [
  {
    href: "/dashboard",
    label: "Dashboard",
    mobileLabel: "Home",
    icon: LayoutDashboard,
    shortcut: [{ key: "g" }, { key: "d" }],
    eagerPrefetch: true,
    primary: true,
  },
  {
    href: "/pullrequests",
    label: "Pull requests",
    mobileLabel: "Reviews",
    icon: GitPullRequest,
    shortcut: [{ key: "g" }, { key: "r" }],
    // The inbox refreshes whatever the stale time considers old on mount,
    // so a full prefetch can never pin stale data to the screen.
    eagerPrefetch: true,
    primary: true,
  },
  {
    href: "/repo-reviews",
    label: "Repo reviews",
    mobileLabel: "Repos",
    icon: GitBranch,
    shortcut: [{ key: "g" }, { key: "b" }],
    eagerPrefetch: true,
    primary: true,
  },
  {
    href: "/dashboard/achievements",
    label: "Achievements",
    mobileLabel: "Progress",
    icon: Trophy,
    shortcut: [{ key: "g" }, { key: "p" }],
    eagerPrefetch: true,
    primary: false,
  },
  {
    href: "/settings/ai",
    label: "AI assistant",
    mobileLabel: "AI",
    icon: Sparkles,
    shortcut: [{ key: "g" }, { key: "a" }],
    keywords: ["configure", "models", "model provider", "assistance"],
    eagerPrefetch: false,
    primary: false,
  },
  {
    href: "/evaluations",
    label: "Evaluations",
    mobileLabel: "Evals",
    icon: FlaskConical,
    shortcut: [{ key: "g" }, { key: "e" }],
    eagerPrefetch: false,
    primary: false,
  },
  {
    href: "/settings",
    label: "Settings",
    mobileLabel: "Settings",
    icon: Settings,
    shortcut: [{ key: "g" }, { key: "s" }],
    eagerPrefetch: false,
    primary: false,
  },
] satisfies Array<{
  href: string;
  label: string;
  mobileLabel: string;
  icon: typeof LayoutDashboard;
  shortcut: KeyboardShortcut;
  keywords?: string[];
  eagerPrefetch: boolean;
  primary: boolean;
}>;

/** Checks whether a navigation item matches the current route. */
function isNavigationActive(pathname: string, href: string) {
  if (href === "/dashboard") {
    return pathname === href;
  }
  if (href === "/pullrequests") {
    return pathname === href;
  }
  if (href === "/settings") {
    // The AI assistant has its own navigation item.
    return (
      pathname === href ||
      (pathname.startsWith(`${href}/`) && !pathname.startsWith("/settings/ai"))
    );
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Renders one desktop sidebar destination with its navigation state. */
function DesktopNavigationLink({
  item,
  active,
  showShortcut,
}: {
  item: (typeof allNavigation)[number];
  active: boolean;
  showShortcut: boolean;
}) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      prefetch={item.eagerPrefetch || undefined}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm transition",
        active
          ? "bg-surface-hover text-cloud"
          : "text-mist hover:bg-surface-subtle hover:text-cloud",
      )}
    >
      <LinkNavigationStatus
        idle={
          <Icon
            className={cn("size-4", active && "text-lime")}
            aria-hidden="true"
          />
        }
        pending={<Spinner className="navigation-pending-reveal size-4" />}
      />
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      <ShortcutHint
        shortcut={item.shortcut}
        className={cn(
          "transition",
          showShortcut ? "opacity-100" : "opacity-0 group-hover:opacity-100",
        )}
      />
    </Link>
  );
}

// Phones stack the icon over a short label when the row gets narrow; wider
// rows and the tablet header put both on one line. The label carries the type
// size because buttons inherit their font from the page.
const compactNavigationItemClassName =
  "flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-1.5 transition @min-[20rem]/sections:flex-row @min-[20rem]/sections:gap-1.5 @min-[20rem]/sections:py-2 md:px-3";
const compactNavigationLabelClassName =
  "whitespace-nowrap text-[11px] leading-4 @min-[20rem]/sections:text-xs";

type Guidance = RouterOutputs["workspace"]["guidance"];
type AiConfiguration = RouterOutputs["ai"]["configuration"];
type AiPlanUsage = RouterOutputs["ai"]["planUsage"];
const INBOX_RECONCILIATION_INTERVAL_MS = 5 * 60_000;
// A reconciliation pass walks every workspace repository, so rapid tab
// switching must not fire one per return to the page.
const INBOX_REFOCUS_MIN_INTERVAL_MS = 60_000;

/** Renders the app shell interface. */
export function AppShell({
  children,
  deploymentMode,
  initialGuidance,
  initialAiConfiguration,
  initialAiPlanUsage,
  canEvaluate = false,
  workspaces = [],
}: {
  canEvaluate?: boolean;
  children: ReactNode;
  deploymentMode: DeploymentMode;
  initialGuidance: Guidance;
  initialAiConfiguration?: AiConfiguration;
  initialAiPlanUsage?: AiPlanUsage;
  /** Every workspace the reviewer can switch to, the current one included. */
  workspaces?: RouterOutputs["team"]["workspaces"];
}) {
  const navigation = useMemo(
    () =>
      allNavigation.filter(
        (item) => item.href !== "/evaluations" || canEvaluate,
      ),
    [canEvaluate],
  );
  const pathname = usePathname();
  const { navigate } = usePendingNavigation();
  const utils = api.useUtils();
  const reconcileIntake = api.provider.reconcileWorkspaceIntake.useMutation({
    onSuccess: (result) => {
      if (result.queued === 0 && result.stateChanges === 0) return;
      void Promise.all([
        utils.review.activeSyncs.invalidate(),
        utils.review.dashboard.invalidate(),
        utils.provider.listImportedRepositories.invalidate(),
        utils.provider.listOpenPullRequests.invalidate(),
        utils.provider.listUnimportedPullRequests.invalidate(),
      ]);
    },
  });
  const reconcileIntakeRef = useRef(reconcileIntake);
  const reconcileRepositories = api.repoReviews.reconcile.useMutation({
    onSuccess: (result) => {
      if (result.queued === 0 && result.recovered === 0) return;
      void Promise.all([
        utils.repoReviews.list.invalidate(),
        utils.repoReviews.runProgress.invalidate(),
      ]);
    },
  });
  const reconcileRepositoriesRef = useRef(reconcileRepositories);
  useEffect(() => {
    reconcileIntakeRef.current = reconcileIntake;
    reconcileRepositoriesRef.current = reconcileRepositories;
  }, [reconcileIntake, reconcileRepositories]);
  useEffect(
    () =>
      scheduleWhileVisible(
        () => {
          if (!reconcileIntakeRef.current.isPending) {
            reconcileIntakeRef.current.mutate();
          }
          if (!reconcileRepositoriesRef.current.isPending) {
            reconcileRepositoriesRef.current.mutate();
          }
        },
        {
          intervalMs: INBOX_RECONCILIATION_INTERVAL_MS,
          minReturnGapMs: INBOX_REFOCUS_MIN_INTERVAL_MS,
        },
      ),
    [],
  );
  const guidanceQuery = api.workspace.guidance.useQuery(undefined, {
    initialData: initialGuidance,
  });
  const guidance = sidebarGuidance(guidanceQuery.data);
  const GuidanceIcon =
    guidance?.kind === "provider"
      ? PlugZap
      : guidance?.kind === "ai"
        ? Sparkles
        : Flame;
  const [commandCenterMode, setCommandCenterMode] =
    useState<CommandCenterMode>();
  const [pageCommands, setPageCommands] = useState<CommandCenterItem[][]>([]);
  // Loaded the first time quick actions open, then kept for a minute, so
  // the palette can jump straight to a repository or pull request.
  const jumpTargets = api.workspace.jumpTargets.useQuery(undefined, {
    enabled: commandCenterMode === "commands",
    staleTime: 60_000,
  });
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const mobileMoreRef = useRef<HTMLDivElement>(null);
  const mobileMoreButtonRef = useRef<HTMLButtonElement>(null);
  const mobileMoreMenuId = useId();
  const openCommands = useCallback(() => setCommandCenterMode("commands"), []);
  const openShortcuts = useCallback(
    () => setCommandCenterMode("shortcuts"),
    [],
  );
  const registerPageCommands = useCallback((next: CommandCenterItem[]) => {
    // Merge rather than replace: a page composed of several regions (the
    // repository cockpit plus its selected monitor) registers one array each,
    // and every registration must stay live until its own region unmounts.
    setPageCommands((current) =>
      current.includes(next) ? current : [...current, next],
    );
    return () =>
      setPageCommands((current) => current.filter((item) => item !== next));
  }, []);
  const commands = useMemo<CommandCenterItem[]>(() => {
    const generalCommands: CommandCenterItem[] = [
      {
        id: "open-quick-actions",
        label: "Open quick actions",
        description:
          commandCenterMode === "commands"
            ? "You are here"
            : "Search destinations and actions for this page",
        group: "General",
        icon: <Search className="size-4" />,
        shortcut: commandMenuShortcut,
        disabled: commandCenterMode === "commands",
        onSelect: openCommands,
      },
      {
        id: "show-keyboard-shortcuts",
        label: "Show keyboard shortcuts",
        description:
          commandCenterMode === "shortcuts"
            ? "You are here"
            : "List every shortcut available on this page",
        group: "General",
        icon: <Keyboard className="size-4" />,
        shortcut: shortcutHelpShortcut,
        disabled: commandCenterMode === "shortcuts",
        onSelect: openShortcuts,
      },
    ];
    return [
      // The shortcut help leads with the shortcuts that work everywhere.
      ...(commandCenterMode === "shortcuts" ? generalCommands : []),
      ...navigation.map(({ href, label, icon: Icon, shortcut, keywords }) => ({
        id: `navigate-${href}`,
        label: `Go to ${label}`,
        description: href === pathname ? "You are here" : undefined,
        group: "Navigate",
        keywords,
        icon: <Icon className="size-4" />,
        shortcut,
        disabled: href === pathname,
        onSelect: () => navigate(href),
      })),
      {
        id: "navigate-providers",
        label: "Manage code providers",
        description:
          pathname === "/settings/providers"
            ? "You are here"
            : "Connect repositories and provider accounts",
        group: "Workspace",
        icon: <PlugZap className="size-4" />,
        shortcut: [{ key: "g" }, { key: "c" }],
        disabled: pathname === "/settings/providers",
        onSelect: () => navigate("/settings/providers"),
      },
      ...(commandCenterMode === "shortcuts" ? [] : generalCommands),
      ...pageCommands.flat(),
      ...(jumpTargets.data?.monitors ?? []).map(
        (monitor): CommandCenterItem => ({
          id: `jump-monitor-${monitor.id}`,
          label: `${monitor.owner}/${monitor.name}`,
          description: `Repo review · ${monitor.branch}`,
          group: "Repositories",
          keywords: [monitor.name, monitor.branch, "repository"],
          icon: <GitBranch className="size-4" />,
          searchOnly: true,
          onSelect: () =>
            navigate(`/repo-reviews?monitor=${encodeURIComponent(monitor.id)}`),
        }),
      ),
      ...(jumpTargets.data?.pullRequests ?? []).map(
        (pullRequest): CommandCenterItem => ({
          id: `jump-pull-request-${pullRequest.id}`,
          label: pullRequest.title,
          description: `${pullRequest.owner}/${pullRequest.name} #${pullRequest.number}${pullRequest.state === "draft" ? " · draft" : ""}`,
          group: "Pull requests",
          keywords: [`#${pullRequest.number}`, String(pullRequest.number)],
          icon: <GitPullRequest className="size-4" />,
          searchOnly: true,
          onSelect: () =>
            navigate(`/review/${encodeURIComponent(pullRequest.id)}`),
        }),
      ),
    ];
  }, [
    jumpTargets.data,
    commandCenterMode,
    navigate,
    navigation,
    openCommands,
    openShortcuts,
    pageCommands,
    pathname,
  ]);
  const pendingShortcut = useCommandCenterBindings({
    commands,
    onOpen: openCommands,
    onOpenShortcuts: openShortcuts,
  });
  const showNavigationShortcuts =
    pendingShortcut?.prefix.length === 1 &&
    pendingShortcut.prefix[0]?.key.toLowerCase() === "g";
  const primaryNavigation = navigation.filter(({ primary }) => primary);
  const secondaryNavigation = navigation.filter(({ primary }) => !primary);
  const mobileMoreActive = secondaryNavigation.some(({ href }) =>
    isNavigationActive(pathname, href),
  );

  useEffect(() => {
    if (!mobileMoreOpen) return;
    /** Closes the compact navigation menu once interaction leaves it. */
    function closeOutside(event: Event) {
      if (!mobileMoreRef.current?.contains(event.target as Node)) {
        setMobileMoreOpen(false);
      }
    }
    /** Closes the compact navigation menu on Escape and restores focus. */
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setMobileMoreOpen(false);
      if (mobileMoreRef.current?.contains(document.activeElement)) {
        mobileMoreButtonRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [mobileMoreOpen]);

  return (
    <div className="bg-ink min-h-dvh">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[80] focus:rounded-xl focus:bg-lime focus:px-4 focus:py-2.5 focus:text-sm focus:font-semibold focus:text-accent-foreground focus:shadow-[0_18px_60px_var(--app-shadow)]"
      >
        Skip to content
      </a>
      <aside className="bg-panel fixed inset-y-0 left-0 z-20 hidden w-64 flex-col overflow-y-auto overscroll-contain border-r border-line p-5 lg:flex">
        <Link
          href="/dashboard"
          className="flex shrink-0 items-center gap-3 px-2"
        >
          <BrandMark className="size-10" />
          <span className="font-semibold tracking-tight">ReviewDuck.ai</span>
        </Link>
        {workspaces.length > 1 && (
          <WorkspaceSwitcher
            className="mt-6 shrink-0"
            workspaces={workspaces}
          />
        )}
        <nav
          aria-label="Workspace"
          className="mt-10 space-y-1 [@media(max-height:45rem)]:mt-6"
        >
          <p className="text-fog px-3 pb-2 text-[10px] font-semibold tracking-[.12em] uppercase">
            Workspace
          </p>
          {primaryNavigation.map((item) => (
            <DesktopNavigationLink
              key={item.href}
              item={item}
              active={isNavigationActive(pathname, item.href)}
              showShortcut={showNavigationShortcuts}
            />
          ))}
          <div className="my-4 border-t border-line" />
          <p className="text-fog px-3 pb-2 text-[10px] font-semibold tracking-[.12em] uppercase">
            Workspace tools
          </p>
          {secondaryNavigation.map((item) => (
            <DesktopNavigationLink
              key={item.href}
              item={item}
              active={isNavigationActive(pathname, item.href)}
              showShortcut={showNavigationShortcuts}
            />
          ))}
        </nav>
        {guidance && (
          <div className="mt-auto pt-6">
            <Link
              href={guidance.href}
              aria-label={`${guidance.action}: ${guidance.title}`}
              className="border-lime/20 bg-lime/[.055] hover:border-lime/35 hover:bg-lime/[.085] group block rounded-2xl border p-4 transition [@media(max-height:45rem)]:p-3.5"
            >
              <div className="flex items-start justify-between gap-3">
                <span className="bg-lime/10 text-lime grid size-8 shrink-0 place-items-center rounded-lg [@media(max-height:45rem)]:hidden">
                  <GuidanceIcon className="size-4" aria-hidden="true" />
                </span>
                <span className="text-lime pt-1 text-[10px] font-semibold tracking-[.1em] uppercase [@media(max-height:45rem)]:pt-0">
                  {guidance.eyebrow}
                </span>
              </div>
              <p className="mt-4 text-lg font-semibold leading-6 [@media(max-height:45rem)]:mt-1 [@media(max-height:45rem)]:text-base">
                {guidance.title}
              </p>
              <p className="text-mist mt-1.5 text-xs leading-5 [@media(max-height:45rem)]:hidden">
                {guidance.description}
              </p>
              <span className="text-lime mt-3 flex items-center gap-1.5 text-xs font-semibold [@media(max-height:45rem)]:mt-2">
                {guidance.action}
                <LinkNavigationStatus
                  idle={
                    <ArrowRight
                      className="size-3.5 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  }
                  pending={
                    <Spinner className="navigation-pending-reveal size-3.5" />
                  }
                />
              </span>
            </Link>
          </div>
        )}
      </aside>
      <div className="flex min-h-dvh flex-col lg:pl-64">
        <header className="bg-ink/88 sticky top-0 z-10 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 border-b border-line px-5 backdrop-blur-xl sm:px-8 md:grid-cols-[auto_minmax(0,1fr)_auto] lg:flex lg:justify-end">
          <Link
            href="/dashboard"
            className="flex h-16 items-center gap-2 font-semibold lg:hidden"
          >
            <BrandMark className="size-9" />
            <span className="sr-only">ReviewDuck.ai</span>
          </Link>
          <nav
            aria-label="Workspace"
            className="@container/sections col-span-2 row-start-2 -mx-5 border-t border-line px-4 py-1.5 sm:-mx-8 sm:px-7 md:col-span-1 md:col-start-2 md:row-start-1 md:mx-0 md:border-t-0 md:p-0 lg:hidden"
          >
            <div className="grid grid-cols-4 gap-1 md:flex md:items-center">
              {primaryNavigation.map(
                ({ href, label, mobileLabel, icon: Icon }) => {
                  const active = isNavigationActive(pathname, href);

                  return (
                    <Link
                      key={href}
                      href={href}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        compactNavigationItemClassName,
                        active
                          ? "bg-surface-hover text-cloud"
                          : "text-mist hover:text-cloud",
                      )}
                    >
                      <LinkNavigationStatus
                        idle={
                          <Icon
                            className="size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        }
                        pending={
                          <Spinner className="navigation-pending-reveal size-3.5" />
                        }
                      />
                      <span
                        className={cn(
                          compactNavigationLabelClassName,
                          "@min-[28rem]/sections:hidden",
                        )}
                      >
                        {mobileLabel}
                      </span>
                      <span
                        className={cn(
                          compactNavigationLabelClassName,
                          "hidden @min-[28rem]/sections:inline",
                        )}
                      >
                        {label}
                      </span>
                    </Link>
                  );
                },
              )}
              <div ref={mobileMoreRef} className="relative">
                <button
                  ref={mobileMoreButtonRef}
                  type="button"
                  aria-label="More navigation"
                  aria-expanded={mobileMoreOpen}
                  aria-controls={mobileMoreMenuId}
                  onClick={() => setMobileMoreOpen((open) => !open)}
                  className={cn(
                    compactNavigationItemClassName,
                    "w-full",
                    mobileMoreActive || mobileMoreOpen
                      ? "bg-surface-hover text-cloud"
                      : "text-mist hover:text-cloud",
                  )}
                >
                  <MoreHorizontal
                    className="size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className={compactNavigationLabelClassName}>More</span>
                </button>
                <div
                  id={mobileMoreMenuId}
                  hidden={!mobileMoreOpen}
                  className="bg-panel absolute top-[calc(100%+.65rem)] right-0 z-30 w-52 overflow-hidden rounded-2xl border border-line p-1.5 shadow-[0_18px_60px_var(--app-shadow)] md:left-0 md:right-auto"
                >
                  {workspaces.length > 1 && (
                    <WorkspaceSwitcher
                      className="mb-1.5"
                      workspaces={workspaces}
                    />
                  )}
                  {secondaryNavigation.map(({ href, label, icon: Icon }) => {
                    const active = isNavigationActive(pathname, href);
                    return (
                      <Link
                        key={href}
                        href={href}
                        onClick={() => setMobileMoreOpen(false)}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm transition",
                          active
                            ? "bg-surface-hover text-cloud"
                            : "text-mist hover:bg-surface-subtle hover:text-cloud",
                        )}
                      >
                        <Icon className="size-4" aria-hidden="true" />
                        {label}
                      </Link>
                    );
                  })}
                </div>
              </div>
            </div>
          </nav>
          <div className="col-start-2 row-start-1 flex h-16 items-center justify-end gap-3 md:col-start-3">
            <button
              type="button"
              onClick={openCommands}
              aria-label="Open quick actions"
              title="Quick actions"
              className="text-mist hover:text-cloud hover:bg-surface-hover grid size-10 place-items-center rounded-xl border border-line bg-surface/75 transition lg:flex lg:h-9 lg:w-auto lg:items-center lg:gap-2 lg:px-3 lg:text-xs"
            >
              <Search className="size-3.5" aria-hidden="true" />
              <span className="hidden text-xs lg:inline">Quick actions</span>
              <ShortcutHint
                shortcut={commandMenuShortcut}
                className="hidden lg:inline-flex"
              />
            </button>
            <AiUsageChip
              deploymentMode={deploymentMode}
              initialConfiguration={initialAiConfiguration}
              initialPlanUsage={initialAiPlanUsage}
            />
            <ThemeToggle />
            {deploymentMode === "saas" && (
              <UserButton
                appearance={{
                  // The header's other controls are 40px squares; the
                  // default 28px avatar is a small target beside them.
                  elements: {
                    avatarBox: { width: "2.5rem", height: "2.5rem" },
                  },
                }}
              />
            )}
          </div>
        </header>
        <div
          id="main-content"
          tabIndex={-1}
          className="flex-1 scroll-mt-32 outline-none md:scroll-mt-16"
        >
          <PageCommandCenterProvider
            pendingShortcut={pendingShortcut}
            register={registerPageCommands}
          >
            <WorkspaceAccessProvider workspaces={workspaces}>
              {children}
            </WorkspaceAccessProvider>
          </PageCommandCenterProvider>
        </div>
        <footer className="text-fog flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-t border-line px-5 py-6 text-[11px]">
          <span>© 2026 ReviewDuck</span>
          <a
            href="https://github.com/studie-tech/open-review-duck"
            target="_blank"
            rel="noreferrer"
            className="hover:text-cloud inline-flex min-h-8 items-center transition"
          >
            Source
          </a>
          <a
            href="https://github.com/studie-tech/open-review-duck/blob/main/LICENSE"
            target="_blank"
            rel="noreferrer"
            className="hover:text-cloud inline-flex min-h-8 items-center transition"
          >
            AGPL-3.0
          </a>
          <span>No warranty</span>
        </footer>
      </div>
      <CommandCenter
        commands={commands}
        mode={commandCenterMode}
        onClose={() => setCommandCenterMode(undefined)}
      />
      <ShortcutSequenceIndicator sequence={pendingShortcut} />
    </div>
  );
}
