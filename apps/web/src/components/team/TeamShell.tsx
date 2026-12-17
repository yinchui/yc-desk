import { PanelLeftCloseIcon, PanelLeftIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

/**
 * C16 component boundary: a presentational shell. The parent container owns the draft,
 * the DeskEvent subscription, the task store, the roster projection and every handler,
 * and passes rendered nodes (TeamSetup / TeamConversation / TaskBoard / sidebar) plus
 * the i18n labels in as props. This component creates no threads and runs no commands.
 */
export type ShellProps = {
  mode: "setup" | "solo" | "team";
  tab: "conversation" | "board";
  setup: ReactNode;
  solo: ReactNode;
  conversation: ReactNode;
  board: ReactNode;
  sidebar: ReactNode;
  labels: { conversation: string; board: string };
  select: (tab: "conversation" | "board") => void;
};

export function TeamShell(p: ShellProps) {
  const gt = useGT();
  const [panelExpanded, setPanelExpanded] = useState(true);
  // The board mounts on first open, then stays mounted (hidden) so its selection and
  // the conversation's subscription both survive the toggle without duplicate controls.
  const [boardMounted, setBoardMounted] = useState(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const drawerCloseRef = useRef<HTMLButtonElement | null>(null);
  // The sidebar node mounts in exactly ONE place: the desktop aside on lg+ screens, the
  // accessible drawer below. Rendering it twice would duplicate every member control.
  const [wideViewport, setWideViewport] = useState(
    () => window.matchMedia("(min-width: 1024px)").matches,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the MediaQueryList breakpoint in step with React state so the sidebar mounts in exactly one place (aside vs drawer)
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    const onChange = () => setWideViewport(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening the narrow-screen drawer moves focus to its close button (the drawer only mounts below lg)
  useEffect(() => {
    if (panelExpanded && !wideViewport) drawerCloseRef.current?.focus();
  }, [panelExpanded, wideViewport]);

  // A solo workspace keeps the single-player surface: nothing team-specific renders.
  if (p.mode === "solo") return <>{p.solo}</>;
  // Setup never falls through to solo: an unconfigured workspace can return from
  // editing straight back to this setup surface.
  if (p.mode === "setup") return <>{p.setup}</>;

  // Arrow keys rove between the two enabled tabs (the workflow tab stays disabled).
  const moveTab = (next: "conversation" | "board") => {
    if (next === "board") setBoardMounted(true);
    p.select(next);
    document.getElementById(`yc-desk-tab-${next}`)?.focus();
  };

  const collapsePanel = () => {
    setPanelExpanded(false);
    // Focus returns to the toggle that stays mounted in the conversation header.
    toggleRef.current?.focus();
  };

  return (
    <div className="absolute inset-0 z-30 flex overflow-hidden bg-desk-shell text-foreground">
      {panelExpanded && !wideViewport ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={gt`Team panel`}
          className="fixed inset-y-0 left-0 z-40 flex w-[328px] max-w-[calc(100vw-2rem)] flex-col"
        >
          <div className="m-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto rounded-2xl border border-white/10 bg-desk-panel p-4 shadow-2xl">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                <T>Team workspace</T>
              </p>
              <Button
                ref={(node) => {
                  drawerCloseRef.current = node;
                }}
                variant="ghost"
                size="icon-sm"
                aria-label={gt`Close team panel`}
                onClick={collapsePanel}
              >
                <XIcon className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col">{p.sidebar}</div>
          </div>
        </div>
      ) : null}

      {panelExpanded && wideViewport ? (
        <aside
          id="yc-desk-team-panel"
          aria-label={gt`Team panel`}
          className="m-4 mr-2 flex w-[328px] shrink-0 flex-col gap-4 overflow-y-auto rounded-2xl border border-white/10 bg-desk-panel p-4"
        >
          {p.sidebar}
        </aside>
      ) : null}

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-border px-4 py-3">
          <Button
            ref={(node) => {
              toggleRef.current = node;
            }}
            variant="ghost"
            size="icon-sm"
            aria-label={panelExpanded ? gt`Hide team panel` : gt`Show team panel`}
            aria-expanded={panelExpanded}
            aria-controls="yc-desk-team-panel"
            onClick={() => setPanelExpanded((current) => !current)}
          >
            {panelExpanded ? (
              <PanelLeftCloseIcon className="size-4" aria-hidden="true" />
            ) : (
              <PanelLeftIcon className="size-4" aria-hidden="true" />
            )}
          </Button>
          <h1 className="truncate text-sm font-semibold">
            {p.tab === "conversation" ? <T>Team conversation</T> : <T>Task board</T>}
          </h1>
          <div
            role="tablist"
            aria-label={gt`Team views`}
            className="ml-auto flex items-center gap-1"
          >
            <button
              type="button"
              role="tab"
              id="yc-desk-tab-conversation"
              aria-controls="yc-desk-panel-conversation"
              aria-selected={p.tab === "conversation"}
              tabIndex={p.tab === "conversation" ? 0 : -1}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight") {
                  event.preventDefault();
                  moveTab("board");
                }
              }}
              onClick={() => p.select("conversation")}
              className={cn(
                "rounded-lg px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                p.tab === "conversation"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50",
              )}
            >
              {p.labels.conversation}
            </button>
            <button
              type="button"
              role="tab"
              id="yc-desk-tab-board"
              aria-controls="yc-desk-panel-board"
              aria-selected={p.tab === "board"}
              tabIndex={p.tab === "board" ? 0 : -1}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  moveTab("conversation");
                }
              }}
              onClick={() => {
                setBoardMounted(true);
                p.select("board");
              }}
              className={cn(
                "rounded-lg px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                p.tab === "board"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50",
              )}
            >
              {p.labels.board}
            </button>
            <button
              type="button"
              role="tab"
              aria-disabled="true"
              disabled
              className="cursor-not-allowed rounded-lg px-3 py-1.5 text-sm text-muted-foreground/60"
            >
              <T>Workflow</T>
            </button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 justify-center">
          <div
            id="yc-desk-panel-conversation"
            role="tabpanel"
            aria-labelledby="yc-desk-tab-conversation"
            className={cn(
              "w-full max-w-[900px] flex-col",
              p.tab === "conversation" ? "flex" : "hidden",
            )}
          >
            {p.conversation}
          </div>
          {!boardMounted ? null : (
            <div
              id="yc-desk-panel-board"
              role="tabpanel"
              aria-labelledby="yc-desk-tab-board"
              className={cn(
                "min-h-0 w-full max-w-[900px] flex-col",
                p.tab === "board" ? "flex" : "hidden",
              )}
            >
              {p.board}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
