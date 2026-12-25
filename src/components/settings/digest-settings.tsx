"use client";

import { CircleAlert, CircleCheck, Send } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { PageContainer } from "~/components/page-container";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { isHttpUrl } from "~/lib/http-url";
import { countLabel } from "~/lib/plural";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api, type RouterOutputs } from "~/trpc/react";

type Digest = RouterOutputs["digest"]["current"];
type Preview = RouterOutputs["digest"]["preview"];

const DEFAULT_HOUR = 9;
const HOURS = Array.from({ length: 24 }, (_, hour) => ({
  hour,
  label: `${String(hour).padStart(2, "0")}:00`,
}));
const fieldClassName =
  "bg-surface text-cloud focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 h-11 w-full rounded-xl border border-line px-4 text-sm outline-none transition disabled:opacity-60";

/** Lets a reviewer have what waits for them posted to a chat every weekday. */
export function DigestSettings({
  initialDigest,
  initialPreview,
  localMode,
}: {
  initialDigest: Digest;
  initialPreview: Preview;
  localMode: boolean;
}) {
  const router = useRouter();
  const [digest, setDigest] = useState(initialDigest);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [hour, setHour] = useState(initialDigest?.hour ?? DEFAULT_HOUR);
  const [timeZone, setTimeZone] = useState(initialDigest?.timeZone);
  const webhookId = useId();
  const hourId = useId();

  // Only the browser knows the reviewer's time zone, so a new digest reads it
  // after the first paint.
  useEffect(() => {
    setTimeZone(
      (current) =>
        current ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
    );
  }, []);

  const save = api.digest.save.useMutation({
    onSuccess: (saved, input) => {
      setDigest(saved);
      setWebhookUrl("");
      router.refresh();
      toast.success(
        input.webhookUrl
          ? `Connected to ${saved.webhookHost}`
          : saved.enabled
            ? "Daily digest saved"
            : "Daily digest paused",
      );
    },
  });
  const sendNow = api.digest.sendNow.useMutation({
    onSuccess: ({ sent }) => {
      router.refresh();
      if (sent) toast.success("Digest sent");
      else toast.info("Nothing waits for you, so there was nothing to send");
    },
    onError: (error) =>
      toast.error("The digest was not sent", {
        description: userFacingErrorMessage(error),
      }),
  });
  const remove = api.digest.remove.useMutation({
    onSuccess: () => {
      setDigest(null);
      setWebhookUrl("");
      router.refresh();
      toast.success("Daily digest removed");
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const pending = save.isPending || sendNow.isPending || remove.isPending;
  const address = webhookUrl.trim();
  const changed =
    address !== "" ||
    (digest !== null && (digest.hour !== hour || digest.timeZone !== timeZone));

  /** Saves the form, sending a new address along only when one was entered. */
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !timeZone) return;
    save.mutate({
      enabled: digest?.enabled ?? true,
      hour,
      timeZone,
      webhookUrl: address || undefined,
    });
  }

  return (
    <PageContainer className="@container/digest">
      <p className="text-lime text-xs font-semibold tracking-[.18em] uppercase">
        Settings
      </p>
      <h1 className="font-editorial mt-3 text-4xl font-medium tracking-[-.04em]">
        Daily digest
      </h1>
      <p className="text-mist mt-2 max-w-2xl text-sm leading-6">
        Get the pull requests that wait for you in your team chat every weekday.
        On days when nothing waits, no message is sent.
      </p>
      <div className="mt-9 grid items-start gap-5 @min-[56rem]/digest:grid-cols-2">
        <form
          noValidate
          onSubmit={submit}
          className="bg-surface/70 rounded-3xl border border-line p-5 sm:p-6"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">Delivery</h2>
              <DeliveryStatus digest={digest} />
            </div>
            {digest && (
              <Switch
                label="Send the daily digest"
                checked={digest.enabled}
                disabled={pending}
                onCheckedChange={(enabled) =>
                  save.mutate({
                    enabled,
                    hour: digest.hour,
                    timeZone: digest.timeZone,
                  })
                }
              />
            )}
          </div>
          <div className="mt-6 grid gap-5">
            <div className="grid gap-2">
              <label htmlFor={webhookId} className="text-xs font-medium">
                {digest ? "Replace the webhook address" : "Webhook address"}
              </label>
              <input
                id={webhookId}
                type="password"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={webhookUrl}
                disabled={pending}
                aria-describedby={`${webhookId}-hint`}
                onChange={(event) => {
                  setWebhookUrl(event.target.value);
                  save.reset();
                }}
                placeholder="https://hooks.slack.com/services/…"
                className={fieldClassName}
              />
              <p
                id={`${webhookId}-hint`}
                className="text-mist text-xs leading-5"
              >
                Use an incoming webhook from Slack, Mattermost, or Google Chat.
                For Discord, add <code>/slack</code> to the end of the address.{" "}
                {localMode
                  ? "It is stored encrypted in your local data volume."
                  : "It is stored encrypted and never shown again."}
              </p>
            </div>
            <div className="grid gap-2">
              <label htmlFor={hourId} className="text-xs font-medium">
                Weekdays at
              </label>
              <div className="flex items-center gap-3">
                <select
                  id={hourId}
                  value={hour}
                  disabled={pending}
                  onChange={(event) => setHour(Number(event.target.value))}
                  className={`${fieldClassName} max-w-32`}
                >
                  {HOURS.map((option) => (
                    <option key={option.hour} value={option.hour}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <TimeZoneNote timeZone={timeZone} onChange={setTimeZone} />
              </div>
            </div>
          </div>
          {save.error && (
            <div
              role="alert"
              className="border-coral/30 bg-coral/[.065] mt-5 flex gap-3 rounded-xl border px-4 py-3"
            >
              <CircleAlert className="text-coral mt-0.5 size-4 shrink-0" />
              <p className="text-xs leading-5">
                {userFacingErrorMessage(save.error)}
              </p>
            </div>
          )}
          <div className="mt-6 flex flex-wrap items-center gap-2">
            {digest && !changed ? (
              <Button
                type="button"
                variant="secondary"
                loading={sendNow.isPending}
                disabled={pending}
                onClick={() => sendNow.mutate()}
              >
                {!sendNow.isPending && <Send className="size-4" />}
                Send now
              </Button>
            ) : (
              <Button
                type="submit"
                loading={save.isPending}
                disabled={
                  pending ||
                  !timeZone ||
                  (address === "" ? !digest : !isHttpUrl(address))
                }
              >
                {digest ? "Save" : "Connect"}
              </Button>
            )}
            {digest && (
              <Button
                type="button"
                variant="ghost"
                disabled={pending}
                onClick={() => remove.mutate()}
              >
                Remove
              </Button>
            )}
          </div>
        </form>
        <DigestPreview preview={initialPreview} />
      </div>
    </PageContainer>
  );
}

/** Says where the digest goes and how the last delivery went. */
function DeliveryStatus({ digest }: { digest: Digest }) {
  if (!digest) {
    return (
      <p className="text-mist mt-1 text-sm">
        A short test message confirms the address when you connect.
      </p>
    );
  }
  if (digest.lastError) {
    return (
      <p role="status" className="text-coral mt-1 text-sm">
        The last digest was not delivered. {digest.lastError}
      </p>
    );
  }
  return (
    <p className="text-mist mt-1 flex flex-wrap items-center gap-x-1.5 text-sm">
      <CircleCheck
        aria-hidden="true"
        className={digest.enabled ? "text-lime size-4" : "size-4"}
      />
      {digest.enabled ? "Posting to" : "Paused ·"} {digest.webhookHost}
      {digest.lastSentAt && (
        <span suppressHydrationWarning>
          · last sent{" "}
          {digest.lastSentAt.toLocaleString("en-US", {
            timeZone: digest.timeZone,
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          })}
        </span>
      )}
    </p>
  );
}

/** Names the digest's time zone and offers the browser's when they differ. */
function TimeZoneNote({
  onChange,
  timeZone,
}: {
  onChange: (timeZone: string) => void;
  timeZone: string | undefined;
}) {
  const [here, setHere] = useState<string>();
  useEffect(() => {
    setHere(Intl.DateTimeFormat().resolvedOptions().timeZone);
  }, []);
  if (!timeZone) return null;
  return (
    <p className="text-mist text-xs leading-5">
      {timeZone.replaceAll("_", " ")} time
      {here && here !== timeZone && (
        <button
          type="button"
          onClick={() => onChange(here)}
          className="text-cloud ml-2 underline"
        >
          Use {here.replaceAll("_", " ")}
        </button>
      )}
    </p>
  );
}

/** Shows what the digest would say right now. */
function DigestPreview({ preview }: { preview: Preview }) {
  const unlisted = preview.waiting - preview.listed.length;
  const rest = [
    unlisted > 0 ? `${unlisted} more waiting for you` : null,
    preview.ready > 0 ? `${preview.ready} ready to start` : null,
  ].filter(Boolean);
  return (
    <section
      aria-labelledby="digest-preview"
      className="bg-surface/70 rounded-3xl border border-line p-5 sm:p-6"
    >
      <h2 id="digest-preview" className="text-lg font-semibold">
        If it went out now
      </h2>
      {preview.waiting === 0 ? (
        <p className="text-mist mt-1 text-sm leading-6">
          Nothing waits for you, so no message would be sent.
        </p>
      ) : (
        <div className="bg-ink/25 mt-4 rounded-2xl border border-line px-4 py-4 text-sm">
          <p className="font-semibold">
            {countLabel(preview.waiting, "pull request")}{" "}
            {preview.waiting === 1 ? "waits" : "wait"} for you
          </p>
          <ul className="mt-3 grid gap-3">
            {preview.listed.map((pullRequest) => (
              <li key={pullRequest.id}>
                <p className="leading-5 break-words">{pullRequest.title}</p>
                <p className="text-mist mt-0.5 text-xs leading-5 break-words">
                  {pullRequest.reference} · {pullRequest.details}
                </p>
              </li>
            ))}
          </ul>
          {rest.length > 0 && (
            <p className="text-mist mt-3 text-xs">{rest.join(" · ")}</p>
          )}
        </div>
      )}
    </section>
  );
}
