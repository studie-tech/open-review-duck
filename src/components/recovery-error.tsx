"use client";

import { ArrowLeft, RefreshCw } from "lucide-react";
import { useEffect, useTransition } from "react";
import { RecoveryLink, RecoveryPanel } from "~/components/recovery-panel";
import { Button } from "~/components/ui/button";

interface RecoveryErrorProps {
  backHref: string;
  backLabel: string;
  description: string;
  error: unknown;
  eyebrow: string;
  layout?: "screen" | "section";
  logLabel: string;
  /** Re-fetches the failed segment from the server and renders it again. */
  retry: () => void;
  title: string;
}

/** Presents a recoverable application failure without exposing infrastructure details. */
export function RecoveryError({
  backHref,
  backLabel,
  description,
  error,
  eyebrow,
  layout = "screen",
  logLabel,
  retry,
  title,
}: RecoveryErrorProps) {
  const [retrying, startRetry] = useTransition();
  useEffect(() => {
    console.error(logLabel, error);
  }, [error, logLabel]);

  return (
    <RecoveryPanel
      layout={layout}
      eyebrow={eyebrow}
      title={title}
      description={description}
      actions={
        <>
          <Button loading={retrying} onClick={() => startRetry(retry)}>
            {!retrying && <RefreshCw className="size-4" />}
            Try again
          </Button>
          <RecoveryLink href={backHref} icon={ArrowLeft} label={backLabel} />
        </>
      }
    />
  );
}
