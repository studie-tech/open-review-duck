<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./public/reviewduck-readme-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./public/reviewduck-readme-light.svg" />
    <img src="./public/reviewduck-readme-light.svg" width="100%" alt="ReviewDuck.ai — For those of us who still have to review all the AI slop." />
  </picture>
</p>

AI can produce code faster than most teams can review it. Someone still has to
understand the change well enough to approve it.

ReviewDuck helps you work through a pull request in dependency order. It groups
related edits into review units and starts with the code that other changes
depend on. Sign-offs survive new commits when the code you reviewed has not
changed, so an updated pull request does not send you back to the beginning.

It works with GitHub, GitLab, Azure DevOps, and Bitbucket Cloud. You can comment,
approve, make the other review decisions supported by your provider, and keep its
review state in sync from the same screen.

After completing a review, you can merge from the completion page. For GitHub
and Azure DevOps, ReviewDuck offers an explicit option to bypass unmet merge
requirements when the connected credential has verified bypass permission.
The option is unchecked by default and requires confirmation; Azure DevOps also
requires a reason saved with the completion. The merge APIs of GitLab and
Bitbucket do not offer an equivalent general bypass. Conflicts, drafts, stale
revisions, and incomplete ReviewDuck reviews remain blocked.

GitHub App connections use your connected personal GitHub account for merge
checks and merges when available, so GitHub evaluates your own bypass rights.
Without a personal account, merges use the shared app installation's rights.
An expired personal authorization must be reconnected before merging.

While the review tab is active, discussions refresh every 45 seconds, including
after code review is complete, until the pull request is merged or closed. The
completion page also refreshes approvals and merge readiness every 45 seconds,
every eight seconds while CI runs, and every three seconds while mergeability
is being computed. GitHub readiness also uses settled GraphQL mergeability for
the same branch revisions when REST still reports an unknown state. Returning
to the tab refreshes provider status too, so external updates appear without a
page reload.

Open Discussions to browse every provider review thread in a full-screen view,
including older threads without a matching current review unit. GitHub PR
conversation comments and non-empty submitted review summaries appear alongside
code threads, including commentary and screenshots. **PR comments** shows just
that conversation; **Open** and **Resolved** count only code threads.
The list starts in **All** when PR comments exist; otherwise it starts with
open threads when any exist, or all threads otherwise. Recent activity comes
first. Search includes every comment, reply, author, and file path; filters
narrow by view, file, participant, or image attachments. Select a conversation
to read its full Markdown contents across the available pane width. Open an
attachment with **View & zoom** to inspect it in the image viewer: scroll or
pinch to zoom, drag to pan, and use **Fit** or **100%** to reset the view.
Keyboard controls include `+` / `-` to zoom, `0` to fit, `1` for actual size,
arrow keys to pan, and `Esc` to close the viewer and return to the discussion.
HTTPS provider attachments load inline; other HTTPS image hosts require an
explicit **Load image** click, and HTTP images remain available as links.
Mermaid diagrams keep their source visible until you choose **Render diagram**,
because rendering a diagram can load external images.
Use **View in code** to reply or manage a thread at its review line, or follow
the provider link when its code is no longer in the current revision.

**About this pull request** also shows screenshots in the description. Select
**View & zoom** to inspect an image with the same viewer and loading controls
as Discussions. Closing the image returns to the description.

The inbox puts pull requests that wait for you first. Under **Settings → Daily
digest** you can have that list posted to Slack, Mattermost, or another chat
with a Slack-compatible incoming webhook, every weekday at an hour you choose.

In the hosted app, **Settings → Team** invites teammates into your workspace
with a link. They review with the same connections and repositories, and pull
requests reach each inbox by the repository's intake: every open one reaches
everyone, assigned ones reach the people they are assigned to. Automatic AI
reviews are shared. Sign-offs, the AI reviews you start, and AI usage stay
personal.

Use the hosted app at [reviewduck.ai](https://reviewduck.ai), or run the local
appliance below.

## Open a pull request from a link

Use `/review/import?url=<encoded-provider-PR-URL>` on your ReviewDuck host.
For example:

```text
https://reviewduck.ai/review/import?url=https%3A%2F%2Fgithub.com%2Fteam%2Frepo%2Fpull%2F42
```

The signed-in reviewer must have access to a workspace where the repository is
already imported. ReviewDuck prepares the latest PR changes, shows import
progress, and redirects to the review when ready. GitHub, GitLab (including
nested groups), Azure DevOps, and Bitbucket Cloud PR URLs are supported.
Existing active import jobs are reused; failed imports can be retried on the
loading screen.

## Run ReviewDuck locally

The Docker image includes ReviewDuck, PostgreSQL 18, migrations, durable
workflows, Tree-sitter grammars, and private file storage. You do not need an
account, an `.env` file, or a separate database.

The supported image generates the authenticated maintenance secret itself, and
`make start` generates one for local development. Startup fails closed without
it so retention cannot silently stop.

```bash
export REVIEWDUCK_IMAGE=ghcr.io/studie-tech/open-review-duck:latest

docker run --pull=always --rm --tty \
  --name open-review-duck \
  -p 127.0.0.1:3000:3000 \
  -v open-review-duck-data:/data \
  "$REVIEWDUCK_IMAGE"
```

`--pull=always` checks the registry before every start, so the `latest` tag does
not get stuck on an older image cached by Docker. Unchanged layers are reused.
Startup prints the ReviewDuck version and a highlighted, clickable owner link.
Open the link within 15 minutes and keep this terminal open while you use
ReviewDuck. Press `Ctrl+C` to stop it. The container is removed automatically,
while your session, reviews, credentials, source files, and backups stay in the
Docker volume for the next run.

To keep the appliance running after the terminal closes and restart it with the
host, use the background form instead:

```bash
docker run --pull=always --detach \
  --name open-review-duck \
  --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v open-review-duck-data:/data \
  "$REVIEWDUCK_IMAGE"

docker logs open-review-duck
```

Every start prints a fresh owner link to the logs. Existing authorized browser
sessions remain valid; the link simply makes it easy to authorize the browser
you are using now. Only the newest unconsumed link remains valid.

Keep the port bound to `127.0.0.1`. The local appliance is meant to run on the
same machine as your browser and rejects non-loopback hosts.

For a reproducible installation, replace `latest` with a version tag or image
digest from the [releases](https://github.com/studie-tech/open-review-duck/releases).

## Connect a code provider

Open Settings, add a connection, and follow the permission guide shown for your
provider. Local credentials are encrypted before they are written to the data
volume.

On the hosted service, GitHub App and GitLab OAuth connections are the easiest
option. If your organization does not allow application authorization, you can
instead use an encrypted personal access token with GitHub or GitLab. Azure
DevOps and Bitbucket connections always use an encrypted access token.

The hosted GitHub App must be configured with read access to organization
members. ReviewDuck uses that permission to verify organization membership
before accepting an installation callback; it does not infer membership from
the installation account alone.

- GitHub needs a fine-grained token with read/write access to repository
  contents and pull requests, and read-only access to commit statuses so CI
  results appear in reviews. The merge check needs write access to them.
  Contents write is required to merge from ReviewDuck.
- GitLab needs an `api`-scoped personal, project, or group token. The token's
  identity must be allowed to approve merge requests if you want to approve
  them from ReviewDuck.
- Azure DevOps needs a token for one organization with Code read/write access.
- Bitbucket Cloud needs an Atlassian API token with the read scopes for user,
  workspace, repository, and pull request, and the write scope for pull requests.
  The hosted service also uses the webhook scopes to hear about new commits.
  Pull requests from forks are not supported, and neither is Bitbucket Data
  Center.

After connecting a provider:

1. Choose which repositories ReviewDuck may access.
2. Pick an intake mode for each repository: manual, assigned to you, or every
   open pull request. ReviewDuck shows what will be added before automation is
   enabled.
3. Open a prepared pull request and follow its review path.
4. Sign off units as you understand them, leave comments where needed, then
   submit your provider review.

Completed work moves out of the active queue. Merged and closed pull requests
stay in history, and a pull request removed from your queue can be restored
later.

## How the review path works

Tree-sitter finds definitions, references, imports, tests, and structural
relationships. ReviewDuck uses those links to place foundational changes before
the code that depends on them. Related edits and removals can appear together
when the relationship is clear enough.

Press `O` for an overview of the pull request. It names the merge risk and the
reasons for it, such as serious findings, a large change, or files that touch
the database, sign-in, payments, deployment or dependencies. Beside it are the
failing checks, conflicts, AI findings and open conversations that still need
you, and the parts of the change in reading order.

There are 63 bundled language grammars, including SQL. The current list lives in
[`tree-sitter-languages.json`](./tree-sitter-languages.json). Grammars load only
when a file needs them, and browser parsing runs in a worker so large diffs do
not block the review screen.

If an exact-revision SCIP index is available, ReviewDuck uses it to improve
definition and reference links. It never applies semantic data from another
revision.

## AI assistance

AI is optional. Ordinary reviews, comments, sign-offs, and provider decisions
work without it.

The assistant can answer a question about the current review unit or investigate
the whole pull request. It uses read-only, revision-bound tools and records the
files and source ranges used for its answer. Long investigations may use up to
64 model steps, with additional limits on time, source volume, tool calls, and
cost.

Pull request reviews follow the guidelines your repository already has.
ReviewDuck reads `AGENTS.md`, `CLAUDE.md` and `REVIEW.md` from the repository
root and from the directories above each changed file. For rules that cover only
some files, add Markdown files under `.reviewduck/rules/`:

```text
---
paths:
  - "src/server/**/*.ts"
---

Every tRPC procedure checks workspace membership before it reads data.
```

A finding that enforces a guideline names the file it came from. A pull request
that edits a guideline is reviewed under the version it started from.

Dismiss a finding that does not apply and say why: it is incorrect, intended, or
not worth it. It stops counting, stays dismissed on later revisions, and later
reviews of the repository are given your answer so they do not raise it again.
The repository's settings list what reviews learned and let you remove an entry.
They also set how severe a finding has to be for reviews to report it.

Each repository can turn on automatic AI reviews in its settings. ReviewDuck
then reviews every new revision it prepares, without waiting for someone to open
the pull request. Drafts wait until they are ready, and after five automatic
reviews in a row a pull request waits until someone starts one. Everyone in the
workspace sees an automatic review and can post, dismiss, or restore its
findings. A review you start yourself is yours alone, and the next automatic
review picks up only the findings you posted from it.

A review reads only the files that changed since the review it continues from,
and keeps what was found in the others. A large pull request can reach the time
limit of one review; the next one continues with the files that are left.

Two more settings decide what a finished review posts to the pull request:
findings can be published as inline comments, and a summary comment can list
them in one place. Each later review updates that same comment. Both are off
until you turn them on.

Checks in a repository's settings are rules of your own in plain words, such as
"a change that users notice has a changelog entry". Each AI review says whether
the pull request meets them, and a reviewer can accept one that does not.

A merge check reports a **ReviewDuck** status on each pull request. It can wait
until no critical (or high) finding is open, every check passes or is accepted,
and every unit is signed off by someone. Require that status in your provider's
branch rules to hold back merges until it passes. On GitHub this takes write
access to commit statuses. The status also says when automatic reviews are
paused and someone has to start the next one, and when the monthly AI allowance
is used up.

Local installations can use Ollama, a local OpenAI-compatible server, OpenAI,
OpenRouter, OpenCode Zen, Amazon Bedrock, or Azure AI Foundry with your own key.
Those settings and credentials remain encrypted on the local volume.

### Results from your CI

What your linters and scanners say about the changed code stands beside its
lines, whether or not you use AI. Annotations of GitHub checks appear on their
own. From any other CI or tool, upload a SARIF 2.1 file with a token from the
repository's settings, naming the newest commit of the pull request:

```bash
curl --fail --data-binary @results.sarif \
  -H "Authorization: Bearer $REVIEWDUCK_TOKEN" \
  "https://www.reviewduck.ai/api/sarif?commit=$COMMIT_SHA"
```

A file over 4 MB can be compressed with gzip first. A later run of the same tool
on the same commit replaces the earlier one.

### Fix findings with your coding agent

Claude Code, Codex, Cursor and other agents can read your reviews over the Model
Context Protocol (MCP). Create a token under **Settings → Coding agents** and copy
the setup for your agent, then ask it to fix the open findings of a pull request:

```bash
claude mcp add --transport http reviewduck https://www.reviewduck.ai/api/mcp \
  --header "Authorization: Bearer $REVIEWDUCK_TOKEN"
```

An agent sees what you see: your inbox, the units that are not signed off, open
findings with suggested fixes, checks that are not met, and results from your CI.
It cannot change anything. Signing off stays with people.

## Back up and upgrade

The appliance provides a small set of administration commands. Run them in a
second terminal while ReviewDuck is running:

```bash
# Check the application, database, worker, disk, and migration state
docker exec open-review-duck reviewduck-local admin status

# Revoke local sessions and print a new one-time owner link
docker exec --tty open-review-duck reviewduck-local admin bootstrap

# Create and verify a database backup
docker exec open-review-duck reviewduck-local admin backup
docker exec open-review-duck reviewduck-local admin verify-backup

# Export review records as JSON
docker exec open-review-duck reviewduck-local admin export
```

When a new image contains schema changes, ReviewDuck creates and verifies a
backup before applying them. The three most recent automatic upgrade backups
are kept in the data volume.

To restore a backup, stop the appliance with `Ctrl+C` and run the same image in
administration mode against its data volume:

```bash
docker run --rm \
  -v open-review-duck-data:/data \
  "$REVIEWDUCK_IMAGE" \
  admin restore /data/backups/<backup>.dump
```

Start ReviewDuck again with the normal command after the restore completes.

## Develop ReviewDuck

You need Node.js 24 or newer, Corepack with the repository-pinned pnpm version,
Git, and Docker. Local development does not need an `.env` file.

```bash
make install
make start
```

`make start` starts PostgreSQL 18, applies migrations, prepares the generated
grammar and rulebook assets, creates the local owner, and runs the app at
[http://localhost:3666](http://localhost:3666). Development state is kept in
the ignored `.reviewduck-dev` directory.

Common commands:

```bash
make bootstrap   # print a fresh one-time owner link
make stop        # stop the development database
make check       # run formatting, linting, type checking, and tests
make build       # create a production build
make migrations  # generate a Drizzle migration after a schema change
pnpm test:integration # run the PostgreSQL suite with DATABASE_URL configured
```

Set `PORT` or `DEV_DATABASE_PORT` if the defaults are already in use. To use an
existing PostgreSQL 18 database:

```bash
make start DEV_DATABASE_MANAGED=0 \
  DEV_DATABASE_URL=postgresql://user:password@localhost:5432/reviewduck
```

Run `pnpm db:migrate` to apply committed migrations and `pnpm db:generate` to
create a migration. Do not use schema push against a shared database.

## Backend monitoring

Configure a keyword monitor to GET `https://www.reviewduck.ai/api/health`
every five minutes. Start an incident when `"healthy":true` is missing. This
also catches an unexpected sign-in or error page that returns HTTP 200.
The endpoint returns HTTP 503 when any required check fails. Open the URL
to see which checks are false.

- `postgres` tests the application connection. `migrations` checks every
  committed Drizzle journal timestamp, and `schema` checks the tables and
  columns declared by the running application. If a check fails after a
  release, inspect the production migration logs and confirm the runtime and
  migration connections target the same database. The probe never applies SQL
  migrations. The Vercel production build runs them before building the app.
- On hosted deployments, `clerk`, `storage` and `workflow` check access to the
  Clerk instance, UploadThing usage and workflow store. `catalog` checks the
  configured model in the application database, `openrouter` verifies access
  and a positive credit balance, and `model` requires an available endpoint
  with tool support. These checks do not run inference, test individual
  workspace keys or dispatch a workflow.
- Hosted service checks share results for up to 30 seconds per instance.
  Database checks run on every request. Local installations keep using the
  local objects directory and PostgreSQL workflow checks without contacting
  hosted services.

## Releases and support

Releases follow semantic versioning. Tagged builds publish signed amd64 and
arm64 images with an SBOM and build provenance. See the
[release policy](./RELEASES.md) for verification and pinning details.

Please use GitHub Issues for reproducible bugs and focused feature requests.
Security reports should follow [SECURITY.md](./SECURITY.md).

More information:

- [Privacy and retention](./docs/PRIVACY.md)
- [Contributing](./CONTRIBUTING.md)
- [Code of conduct](./CODE_OF_CONDUCT.md)
- [Support](./SUPPORT.md)
- [Third-party notices](./THIRD_PARTY_NOTICES.md)

## License

ReviewDuck is licensed under the
[GNU Affero General Public License v3.0](./LICENSE), version 3 only. Commercial
licenses with alternative terms may be offered separately.

### On-demand PR previews

Vercel builds production from `main`. Ordinary PR branches do not deploy.
A collaborator with write, maintain, or admin access can comment
`/create-preview` as the first line of a PR comment to build its current head.
The workflow posts the result URL. Later pushes do not refresh the preview;
repeat the command when an updated preview is needed. A daily sweep deletes the
`reviewduck-preview/pr-N` snapshot branch of every closed PR.

Configure the `PREVIEW_PUSH_TOKEN` Actions secret with a GitHub credential that
can write repository contents. Like TheNinjaRPG's preview workflow, the snapshot
push uses a separate credential so integrations receive the push event. Keep
the Vercel Git integration connected and reserve `reviewduck-preview/` for this
workflow. The command workflow becomes available once it lands on `main`.

Comment composers accept pasted PNG, JPEG, GIF, and WebP images up to 2 MB.
Images upload to the code provider and their Markdown links enter the draft.
GitHub uploads require a personal GitHub.com connection with repository write
access; GitHub App installation tokens and Enterprise Server are unsupported.
For those connections, attach the image on the provider and paste its link.
