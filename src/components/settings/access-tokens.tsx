"use client";

import { Check, Copy, Trash2 } from "lucide-react";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";

const fieldClassName =
  "bg-surface text-cloud focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 h-10 w-full min-w-0 rounded-xl border border-line px-3 text-sm outline-none transition disabled:opacity-60";

const dates = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

interface AccessToken {
  id: string;
  label: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

/** Copies a text, or asks for a manual copy where that is not allowed. */
function CopyButton({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  /** Puts the text on the clipboard. */
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      toast.error("Select the text and copy it by hand");
    }
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      className="shrink-0"
      aria-label={label}
      onClick={copy}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

/** Shows a command or a piece of configuration to copy, under its caption. */
export function CodeToCopy({
  children,
  code,
  label,
}: {
  /** Says what to do with the code. */
  children: ReactNode;
  code: string;
  label: string;
}) {
  return (
    <div>
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">{children}</div>
        <CopyButton key={code} label={label} text={code} />
      </div>
      <pre className="bg-surface-subtle text-cloud mt-2 rounded-xl border border-line p-3 font-mono text-[11px] leading-5 break-all whitespace-pre-wrap">
        {code}
      </pre>
    </div>
  );
}

/** Lists tokens to revoke, shows a new one once, and creates more. */
export function AccessTokens({
  created,
  creating,
  hint,
  kind,
  onCreate,
  onRevoke,
  placeholder,
  revoking,
  tokens,
}: {
  /** The token that was just created. */
  created: string | undefined;
  creating: boolean;
  /** Says where a new token goes. */
  hint: string;
  /** What the tokens are called, such as "upload token". */
  kind: string;
  /** Creates a token, and calls back once that worked. */
  onCreate: (label: string, done: () => void) => void;
  onRevoke: (id: string) => void;
  placeholder: string;
  revoking: boolean;
  tokens: readonly AccessToken[];
}) {
  const labelId = useId();
  const [label, setLabel] = useState("");
  /** Creates a token under the name that was typed. */
  function submit(event: FormEvent) {
    event.preventDefault();
    onCreate(label, () => setLabel(""));
  }
  return (
    <>
      {tokens.length > 0 && (
        <ul
          aria-label={`Existing ${kind}s`}
          className="mt-4 divide-y divide-line border-y border-line"
        >
          {tokens.map((known) => (
            <li key={known.id} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="text-sm break-words">{known.label}</p>
                <p className="text-mist text-xs leading-5">
                  {known.lastUsedAt
                    ? `Last used ${dates.format(known.lastUsedAt)}`
                    : `Created ${dates.format(known.createdAt)}, not used yet`}
                </p>
              </div>
              <Button
                size="icon"
                variant="ghost"
                className="size-8 shrink-0"
                aria-label={`Revoke ${known.label}`}
                title="Revoke"
                disabled={revoking}
                onClick={() => onRevoke(known.id)}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {created && (
        <div className="mt-4">
          <p className="text-xs leading-5">{hint} It is not shown again.</p>
          <div className="mt-2 flex items-center gap-2">
            <input
              readOnly
              aria-label={`Created ${kind}`}
              value={created}
              onFocus={(event) => event.target.select()}
              className={`${fieldClassName} font-mono text-xs`}
            />
            <CopyButton key={created} label="Copy the token" text={created} />
          </div>
        </div>
      )}
      <form className="mt-4 grid gap-2" onSubmit={submit}>
        <label htmlFor={labelId} className="text-xs font-medium">
          New {kind}
        </label>
        <div className="flex items-center gap-2">
          <input
            id={labelId}
            required
            maxLength={160}
            value={label}
            placeholder={placeholder}
            onChange={(event) => setLabel(event.target.value)}
            className={fieldClassName}
          />
          <Button
            type="submit"
            size="sm"
            className="h-10 shrink-0"
            loading={creating}
            disabled={!label.trim()}
          >
            Create
          </Button>
        </div>
      </form>
    </>
  );
}
