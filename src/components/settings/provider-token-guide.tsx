"use client";

import { ChevronDown, ExternalLink, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";

export type CodeProvider = "github" | "gitlab" | "azure_devops" | "bitbucket";

type ProviderGuide = {
  label: string;
  tokenKind: string;
  summary: string;
  steps: Array<
    | string
    | {
        before: string;
        linkLabel: string;
        after: string;
      }
  >;
  permissions: Array<{
    name: string;
    access: string;
    reason: string;
  }>;
  docsUrl: string;
  docsLabel: string;
};

const providerGuides: Record<CodeProvider, ProviderGuide> = {
  github: {
    label: "GitHub",
    tokenKind: "Fine-grained personal access token",
    summary:
      "A fine-grained token can access private repositories for one resource owner. Add a separate ReviewDuck connection for each user or organization you review for.",
    steps: [
      {
        before: "Open ",
        linkLabel: "GitHub’s fine-grained token page",
        after: " and choose Generate new token.",
      },
      "Name it “ReviewDuck”, add a practical expiration date, and select the user or organization that owns the repositories.",
      "Under Repository access, choose Only select repositories and select each repository you want available in ReviewDuck.",
      "Under Repository permissions, grant Contents: Read and write, Pull requests: Read and write, and Commit statuses: Read-only. Metadata read access is added automatically. Contents write is what lets ReviewDuck merge a finished pull request.",
      "Generate the token, copy it immediately, and paste it into ReviewDuck. GitHub only shows the value once.",
    ],
    permissions: [
      {
        name: "Repository access",
        access: "Selected repositories",
        reason: "Prevents the token from reaching unrelated code.",
      },
      {
        name: "Contents",
        access: "Read and write",
        reason:
          "Reads source files at the pull request revision and merges when the review is finished.",
      },
      {
        name: "Pull requests",
        access: "Read and write",
        reason:
          "Reads review state, publishes inline comments, and submits approvals or change requests.",
      },
      {
        name: "Commit statuses",
        access: "Read-only",
        reason:
          "Shows CI results and merge readiness for the reviewed revision. The merge check needs Read and write.",
      },
      {
        name: "Metadata",
        access: "Read-only · automatic",
        reason: "Lists and identifies the selected repositories.",
      },
    ],
    docsUrl:
      "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens",
    docsLabel: "GitHub token documentation",
  },
  gitlab: {
    label: "GitLab",
    tokenKind: "Personal, project, or group access token",
    summary:
      "Use a project or group token when company policy prefers a dedicated bot identity over a personal token.",
    steps: [
      {
        before: "For a personal token, open ",
        linkLabel: "GitLab’s personal access token page",
        after:
          ". For a project token, open the project and choose Settings → Access tokens.",
      },
      "Name it “ReviewDuck” and choose the shortest practical expiration date.",
      "Select the api scope. The read_repository and write_repository scopes alone do not authorize merge-request API comments.",
      "For project or group tokens, assign the Developer role or higher so the token identity can approve merge requests. Approval rules can further restrict who is eligible.",
      "Create the token, copy it immediately, and paste it into ReviewDuck. GitLab does not show the value again.",
    ],
    permissions: [
      {
        name: "Scope",
        access: "api",
        reason:
          "Reads merge-request state, creates diff discussions, submits or withdraws approvals, and merges finished requests.",
      },
      {
        name: "Access role",
        access: "Developer or higher",
        reason:
          "Makes the token identity eligible for standard merge-request approvals.",
      },
      {
        name: "Token reach",
        access: "Project or group preferred",
        reason: "Keeps the integration limited to its intended projects.",
      },
    ],
    docsUrl: "https://docs.gitlab.com/user/profile/personal_access_tokens/",
    docsLabel: "GitLab token documentation",
  },
  azure_devops: {
    label: "Azure DevOps",
    tokenKind: "Personal access token",
    summary:
      "Create the token for the same organization URL you enter below and avoid all-organization access.",
    steps: [
      {
        before: "Open ",
        linkLabel: "your Azure DevOps token settings",
        after:
          ", choose New Token, name it “ReviewDuck”, select the specific organization, and set a practical expiration date.",
      },
      "Choose Custom defined scopes and enable Code: Read & write. Azure DevOps requires code-write access to submit approval, reject, wait, or reset votes.",
      "Create the token, copy it immediately, and paste it into ReviewDuck. Azure DevOps only shows it once.",
    ],
    permissions: [
      {
        name: "Code",
        access: "Read & write",
        reason:
          "Reads repositories, publishes comments, manages review votes, and completes pull requests.",
      },
      {
        name: "Organization",
        access: "One organization",
        reason:
          "Avoids granting access to unrelated Azure DevOps organizations.",
      },
    ],
    docsUrl:
      "https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate?view=azure-devops",
    docsLabel: "Azure DevOps PAT documentation",
  },
  bitbucket: {
    label: "Bitbucket",
    tokenKind: "Atlassian API token with scopes",
    summary:
      "An API token reaches the Bitbucket Cloud workspaces your Atlassian account belongs to. Pull requests from forks are not available, because Bitbucket keeps their code in the fork.",
    steps: [
      {
        before: "Open ",
        linkLabel: "your Atlassian API tokens",
        after: " and choose Create API token with scopes.",
      },
      "Name it “ReviewDuck”, set a practical expiration date, and select Bitbucket as the app.",
      "Select the scopes listed below. A token without scopes cannot reach Bitbucket.",
      "Create the token, copy it immediately, and paste it into ReviewDuck. Atlassian only shows it once.",
    ],
    permissions: [
      {
        name: "Account",
        access: "read:user:bitbucket · read:workspace:bitbucket",
        reason: "Identifies you and finds the workspaces you belong to.",
      },
      {
        name: "Repositories",
        access: "read:repository:bitbucket",
        reason:
          "Lists repositories, reads source files at the pull request revision, and reports the merge check.",
      },
      {
        name: "Pull requests",
        access: "read:pullrequest:bitbucket · write:pullrequest:bitbucket",
        reason:
          "Reads review state, publishes comments, submits approvals or change requests, and merges finished pull requests.",
      },
      {
        name: "Webhooks",
        access:
          "read:webhook:bitbucket · write:webhook:bitbucket · delete:webhook:bitbucket",
        reason:
          "Optional. Lets ReviewDuck hear about new commits as they are pushed.",
      },
    ],
    docsUrl:
      "https://support.atlassian.com/bitbucket-cloud/docs/create-an-api-token/",
    docsLabel: "Bitbucket API token documentation",
  },
};

/** Returns the token-management URL for a code provider connection. */
function providerTokenUrl(provider: CodeProvider, baseUrl?: string) {
  if (provider === "azure_devops") {
    if (baseUrl) {
      try {
        return `${new URL(baseUrl).href.replace(/\/+$/, "")}/_usersSettings/tokens`;
      } catch {
        // Fall through to the Azure DevOps organization picker.
      }
    }
    return "https://dev.azure.com/";
  }

  if (provider === "bitbucket") {
    return "https://id.atlassian.com/manage-profile/security/api-tokens";
  }

  let origin: string | undefined;
  if (baseUrl) {
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      origin = undefined;
    }
  }

  if (provider === "gitlab") {
    return `${origin ?? "https://gitlab.com"}/-/user_settings/personal_access_tokens`;
  }

  if (origin) return `${origin}/settings/personal-access-tokens/new`;
  return "https://github.com/settings/personal-access-tokens/new?name=ReviewDuck&description=Pull%20request%20review%20in%20ReviewDuck&contents=write&pull_requests=write&statuses=read";
}

const personalTokenRequirements: Record<
  CodeProvider,
  Array<{ name: string; access: string }>
> = {
  github: [
    { name: "Token type", access: "Fine-grained personal access token" },
    { name: "Repository access", access: "The repositories you review" },
    { name: "Pull requests", access: "Read and write" },
  ],
  gitlab: [
    { name: "Token type", access: "Personal access token" },
    { name: "Scope", access: "api" },
  ],
  azure_devops: [
    { name: "Organization", access: "This connection’s organization" },
    { name: "Code", access: "Read & write" },
  ],
  bitbucket: [
    { name: "Token type", access: "Atlassian API token with scopes" },
    {
      name: "Account",
      access: "read:user:bitbucket · read:workspace:bitbucket",
    },
    { name: "Repositories", access: "read:repository:bitbucket" },
    {
      name: "Pull requests",
      access: "read:pullrequest:bitbucket · write:pullrequest:bitbucket",
    },
  ],
};

/** Lists what a reviewer’s own token needs to post and decide as them. */
export function PersonalTokenRequirements({
  provider,
  baseUrl,
}: {
  provider: CodeProvider;
  baseUrl?: string;
}) {
  const guide = providerGuides[provider];
  return (
    <div className="border-cyan/20 bg-cyan/[.025] rounded-xl border px-4 py-3">
      <p className="text-cloud text-xs font-medium">The token needs</p>
      <dl className="mt-2 grid gap-1.5 text-[11px] leading-4">
        {personalTokenRequirements[provider].map((requirement) => (
          <div key={requirement.name} className="flex flex-wrap gap-x-2">
            <dt className="text-mist">{requirement.name}:</dt>
            <dd className="text-cloud font-medium">{requirement.access}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
        <a
          href={providerTokenUrl(provider, baseUrl)}
          target="_blank"
          rel="noreferrer"
          className="text-cyan inline-flex items-center gap-1.5 text-[11px] font-medium underline decoration-cyan/35 underline-offset-2 transition hover:decoration-cyan"
        >
          Open {guide.label} token settings
          <ExternalLink className="size-3" aria-hidden="true" />
          <span className="sr-only">(opens in a new tab)</span>
        </a>
        <a
          href={guide.docsUrl}
          target="_blank"
          rel="noreferrer"
          className="text-mist hover:text-cloud inline-flex items-center gap-1.5 text-[11px] transition"
        >
          {guide.docsLabel}
          <ExternalLink className="size-3" aria-hidden="true" />
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      </div>
    </div>
  );
}

/** Renders the provider token guide interface. */
export function ProviderTokenGuide({
  provider,
  baseUrl,
  defaultOpen = true,
}: {
  provider: CodeProvider;
  baseUrl?: string;
  defaultOpen?: boolean;
}) {
  const guide = providerGuides[provider];
  const [open, setOpen] = useState(defaultOpen);

  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group/guide border-cyan/20 bg-cyan/[.025] overflow-hidden rounded-2xl border"
    >
      <summary className="hover:bg-cyan/[.035] flex cursor-pointer list-none items-center gap-3 px-4 py-4 transition marker:hidden sm:px-5">
        <span className="bg-cyan/10 grid size-9 shrink-0 place-items-center rounded-xl">
          <ShieldCheck className="text-cyan size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="text-cloud block text-sm font-medium">
            Create {guide.label === "Azure DevOps" ? "an" : "a"} {guide.label}{" "}
            access token
          </span>
          <span className="text-mist mt-0.5 block text-[11px]">
            {guide.tokenKind} · about 3 minutes
          </span>
        </span>
        <ChevronDown className="text-mist size-4 shrink-0 transition-transform group-open/guide:rotate-180" />
      </summary>

      <div className="@container/guide border-t border-cyan/15 px-4 py-5 sm:px-5">
        <p className="text-mist text-xs leading-5">{guide.summary}</p>

        <div className="mt-5">
          <p className="text-mist text-[11px] font-semibold tracking-[.12em] uppercase">
            How to create it
          </p>
          <ol className="mt-3 space-y-3">
            {guide.steps.map((step, index) => (
              <li
                key={typeof step === "string" ? step : step.linkLabel}
                className="flex gap-3"
              >
                <span className="border-cyan/20 bg-cyan/[.06] text-cyan grid size-5 shrink-0 place-items-center rounded-full border font-mono text-[11px]">
                  {index + 1}
                </span>
                <p className="text-mist pt-px text-xs leading-5">
                  {typeof step === "string" ? (
                    step
                  ) : (
                    <>
                      {step.before}
                      <a
                        href={providerTokenUrl(provider, baseUrl)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-cyan underline decoration-cyan/35 underline-offset-2 transition hover:decoration-cyan"
                      >
                        {step.linkLabel}
                      </a>
                      {step.after}
                    </>
                  )}
                </p>
              </li>
            ))}
          </ol>
        </div>

        <div className="mt-6">
          <p className="text-mist text-[11px] font-semibold tracking-[.12em] uppercase">
            Required access
          </p>
          <div className="mt-3 overflow-hidden rounded-xl border border-line">
            {guide.permissions.map((permission) => (
              <div
                key={permission.name}
                className="bg-surface/60 grid gap-x-3 gap-y-1.5 border-b border-line px-3 py-3 last:border-b-0 @lg/guide:grid-cols-[minmax(0,9rem)_minmax(0,1fr)] @lg/guide:items-start"
              >
                <span className="text-cloud text-xs font-medium @lg/guide:pt-1">
                  {permission.name}
                </span>
                <div className="min-w-0">
                  <Badge className="w-fit normal-case">
                    {permission.access}
                  </Badge>
                  <p className="text-mist mt-1.5 text-[11px] leading-4">
                    {permission.reason}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-4 flex flex-col gap-2 @md/guide:flex-row @md/guide:items-center">
          <a
            href={providerTokenUrl(provider, baseUrl)}
            target="_blank"
            rel="noreferrer"
            className="bg-cyan text-ink hover:bg-cyan/90 inline-flex h-9 items-center justify-center gap-2 rounded-lg px-3 text-xs font-medium transition"
          >
            Open {guide.label} token settings
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
          <a
            href={guide.docsUrl}
            target="_blank"
            rel="noreferrer"
            className="text-mist hover:text-cloud inline-flex h-9 items-center justify-center gap-2 rounded-lg px-3 text-xs transition hover:bg-surface-subtle"
          >
            {guide.docsLabel}
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </div>
      </div>
    </details>
  );
}
