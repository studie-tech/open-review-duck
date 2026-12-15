import { formatTokenCount } from "~/lib/token-usage";

/** Formats a duration in seconds as a rough, human figure: "≈ 45 min". */
export function formatRunDuration(seconds: number) {
  if (seconds < 60) return "under a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `≈ ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `≈ ${hours} h` : `≈ ${hours} h ${rest} min`;
}

/** Formats a token range compactly, sharing the unit when both ends do. */
export function formatTokenRange(low: number, high: number) {
  const lowLabel = formatTokenCount(low);
  const highLabel = formatTokenCount(high);
  const unit = /[km]$/.exec(highLabel)?.[0];
  if (unit && lowLabel.endsWith(unit)) {
    return `${lowLabel.slice(0, -1)}–${highLabel}`;
  }
  return `${lowLabel}–${highLabel}`;
}

/** Formats a share of an allowance as a whole percentage, never "0%". */
export function formatAllowanceShare(share: number) {
  if (share > 0 && share < 0.01) return "under 1%";
  return `${Math.round(share * 100)}%`;
}

/** Formats a byte count as KB or MB for the estimate's footnote. */
export function formatSourceBytes(bytes: number) {
  if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1_000))} KB`;
  return `${(bytes / 1_000_000).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** Names a repository run kind the way the cockpit refers to it. */
export function repositoryRunName(purpose: string | null | undefined) {
  return purpose === "compliance" ? "compliance check" : "code audit";
}

/** Names a run status for display; a cancelled run reads as stopped. */
export function repositoryRunStatusLabel(status: string) {
  return status === "cancelled" ? "stopped" : status.replaceAll("_", " ");
}
