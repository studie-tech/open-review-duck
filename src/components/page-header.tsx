"use client";

import { Info } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";

const headerClassName =
  "mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-4 sm:mb-8";
const actionsClassName =
  "flex w-full min-w-0 flex-wrap items-center gap-2 sm:min-h-11 sm:w-auto";

/** Opens a page with its title, what the page is for, and its main actions. */
export function PageHeader({
  about,
  children,
  className,
  title,
}: {
  /** What someone can do here, behind the button beside the title. */
  about: ReactNode;
  /** The page's actions or status, opposite the title where they fit. */
  children?: ReactNode;
  className?: string;
  title: string;
}) {
  return (
    <header className={cn(headerClassName, className)}>
      <div className="relative flex min-h-11 items-center gap-1">
        <h1 className="text-3xl font-semibold tracking-tight text-cloud sm:text-4xl">
          {title}
        </h1>
        <AboutPage title={title}>{about}</AboutPage>
      </div>
      {children && <div className={actionsClassName}>{children}</div>}
    </header>
  );
}

/** Holds the place of a page's header while the page loads. */
export function PageHeaderSkeleton({ children }: { children?: ReactNode }) {
  return (
    <div className={headerClassName}>
      <Skeleton className="h-11 w-56 max-w-full" />
      {children && <div className={actionsClassName}>{children}</div>}
    </div>
  );
}

/** Explains a page on hover, and stays open after a click or tap. */
function AboutPage({
  children,
  title,
}: {
  children: ReactNode;
  title: string;
}) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const open = hovered || pinned;

  useEffect(() => {
    if (!open) return;
    /** Hides the explanation whichever way it was opened. */
    function close() {
      setHovered(false);
      setPinned(false);
    }
    /** Closes on Escape wherever the focus is. */
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    /** Closes on a press or focus outside the button and its explanation. */
    function onOutside(event: Event) {
      if (!rootRef.current?.contains(event.target as Node)) close();
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
    };
  }, [open]);

  // The panel lines up with the button where it fits beside the title, and
  // with the title on narrower screens.
  return (
    <div
      ref={rootRef}
      className="md:relative"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
    >
      <Button
        variant="ghost"
        size="icon"
        aria-label={`About ${title}`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setPinned((current) => !current)}
      >
        <Info className="size-5" aria-hidden="true" />
      </Button>
      {open && (
        <div
          id={panelId}
          className="absolute top-full left-0 z-50 w-96 max-w-[calc(100vw-2.5rem)] pt-2"
        >
          <div className="space-y-2 rounded-xl border border-line bg-surface p-4 text-sm leading-6 text-mist shadow-lg [&_:is(ol,ul)]:space-y-1.5 [&_:is(ol,ul)]:pl-5 [&_ol]:list-decimal [&_ul]:list-disc">
            {children}
          </div>
        </div>
      )}
    </div>
  );
}
