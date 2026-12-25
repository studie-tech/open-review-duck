"use client";

import { useState } from "react";
import { toast } from "sonner";
import { PageContainer } from "~/components/page-container";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api, type RouterOutputs } from "~/trpc/react";
import { AccessTokens, CodeToCopy } from "./access-tokens";

/** Writes how each agent is told where ReviewDuck is. */
function configurations(address: string, token: string) {
  return [
    {
      name: "Claude Code",
      where: "Run this in a terminal.",
      code: `claude mcp add --transport http reviewduck \\\n  ${address} \\\n  --header "Authorization: Bearer ${token}"`,
    },
    {
      name: "Codex",
      where:
        "Add this to ~/.codex/config.toml, and set REVIEWDUCK_TOKEN to the token where Codex runs.",
      code: `[mcp_servers.reviewduck]\nurl = "${address}"\nbearer_token_env_var = "REVIEWDUCK_TOKEN"`,
    },
    {
      name: "Cursor and others",
      where: "Add this to the MCP configuration, such as ~/.cursor/mcp.json.",
      code: JSON.stringify(
        {
          mcpServers: {
            reviewduck: {
              url: address,
              headers: { Authorization: `Bearer ${token}` },
            },
          },
        },
        null,
        2,
      ),
    },
  ];
}

/** Lets someone connect the coding agents they work with. */
export function AgentSettings({
  address,
  initialTokens,
}: {
  /** Where agents reach ReviewDuck. */
  address: string;
  initialTokens: RouterOutputs["agent"]["tokens"];
}) {
  const [created, setCreated] = useState<{ id: string; token: string }>();
  const token = created?.token;
  const utils = api.useUtils();
  const tokens = api.agent.tokens.useQuery(undefined, {
    initialData: initialTokens,
  });
  /** Rereads the list once it changed. */
  const refresh = () => utils.agent.tokens.invalidate();
  const create = api.agent.createToken.useMutation({
    onSuccess: async (created) => {
      setCreated(created);
      await refresh();
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const revoke = api.agent.revokeToken.useMutation({
    onSuccess: async (_revoked, { id }) => {
      setCreated((shown) => (shown?.id === id ? undefined : shown));
      await refresh();
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  return (
    <PageContainer className="@container/agents">
      <p className="text-lime text-xs font-semibold tracking-[.18em] uppercase">
        Settings
      </p>
      <h1 className="font-editorial mt-3 text-4xl font-medium tracking-[-.04em]">
        Coding agents
      </h1>
      <p className="text-mist mt-2 max-w-2xl text-sm leading-6">
        Let the agent you code with read your reviews, so you can ask it to fix
        what was found. It connects over the Model Context Protocol (MCP).
      </p>
      <div className="mt-9 grid items-start gap-5 @min-[56rem]/agents:grid-cols-2">
        <div className="grid gap-5">
          <section
            aria-labelledby="agent-tokens"
            className="bg-surface/70 min-w-0 rounded-3xl border border-line p-5 sm:p-6"
          >
            <h2 id="agent-tokens" className="text-lg font-semibold">
              Access tokens
            </h2>
            <p className="text-mist mt-1 text-sm leading-6">
              Each agent signs in as you with a token. Revoke one to cut it off.
            </p>
            <AccessTokens
              kind="access token"
              hint="The instructions on this page now include the new token."
              placeholder="Such as Work laptop"
              tokens={tokens.data}
              created={token}
              creating={create.isPending}
              revoking={revoke.isPending}
              onCreate={(label, done) =>
                create.mutate({ label }, { onSuccess: done })
              }
              onRevoke={(id) => revoke.mutate({ id })}
            />
          </section>
          <section
            aria-labelledby="agent-abilities"
            className="bg-surface/70 rounded-3xl border border-line p-5 sm:p-6"
          >
            <h2 id="agent-abilities" className="text-lg font-semibold">
              What it can read
            </h2>
            <ul className="text-mist mt-3 grid list-disc gap-2 pl-5 text-sm leading-6">
              <li>The open pull requests in your inbox</li>
              <li>
                How far your review is, and which units are not signed off
              </li>
              <li>
                Open findings with suggested fixes, checks that are not met, and
                results from your CI
              </li>
            </ul>
            <p className="text-mist mt-3 text-sm leading-6">
              It cannot change anything. Signing off stays with you.
            </p>
          </section>
        </div>
        <section
          aria-labelledby="agent-connect"
          className="bg-surface/70 min-w-0 rounded-3xl border border-line p-5 sm:p-6"
        >
          <h2 id="agent-connect" className="text-lg font-semibold">
            Connect an agent
          </h2>
          <div className="mt-4 grid gap-6">
            {configurations(address, token ?? "YOUR_TOKEN").map(
              ({ code, name, where }) => (
                <CodeToCopy
                  key={name}
                  code={code}
                  label={`Copy the setup for ${name}`}
                >
                  <h3 className="text-sm font-medium">{name}</h3>
                  <p className="text-mist mt-0.5 text-xs leading-5">{where}</p>
                </CodeToCopy>
              ),
            )}
          </div>
          <p className="text-mist mt-6 text-sm leading-6">
            Then ask, for example: “Fix the open ReviewDuck findings of this
            branch's pull request.”
          </p>
        </section>
      </div>
    </PageContainer>
  );
}
