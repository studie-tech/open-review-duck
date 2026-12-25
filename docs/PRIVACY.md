# Privacy and data retention

ReviewDuck processes repository metadata, changed source, review state,
comments, and optional AI prompts/results to deliver a review. AI is optional.

In SaaS, source-provider authorization uses a GitHub App, GitLab.com OAuth, or a
provider personal access token supplied by a workspace administrator. Azure
DevOps and Bitbucket support access tokens only. ReviewDuck does not accept user
model keys. OAuth credentials, provider PATs, service subkeys, and AI
transcripts are encrypted with workspace-derived keys rooted in a Vercel
Sensitive Environment Variable.
Losing or replacing that root makes the encrypted records unreadable.
Source and SCIP artifacts are private UploadThing objects in Frankfurt; object
metadata contains no repository path, commit, or user.
Authorized browsers receive a non-persisted 60-second signed URL and download
directly from UploadThing.

SaaS AI uses one deployment-managed model through a service-owned OpenRouter
workspace subkey and requires Zero Data Retention. Free and subscribed accounts
use the same model with different monthly token allowances. SaaS users never
provide model credentials or select a provider or model.

Workflow event payloads contain identifiers, hashes, counters, and statuses
only. Source, prompts, tool output, model output, credentials, and signed URLs
remain in application storage. Hard deletion removes turns, tool records,
evidence, chunks, and final results.

SaaS source snapshots are pruned after 30 days or when more than five snapshots
exist for a pull request by default. Within those limits, ReviewDuck keeps the
newest and the previous snapshot of a pull request, and an older one only while
it holds a sign-off, comment or AI run that no newer snapshot repeats.
Operators can reduce both limits with
`SOURCE_RETENTION_DAYS` and `SOURCE_RETENTION_SNAPSHOTS`, and each repository's
settings can lower them further or export its review records as JSON.
Unreferenced objects
are transactionally claimed, deleted, and reconciled daily.

A reviewer can have a weekday digest of their inbox posted to a chat webhook
they enter in settings. It holds the titles, repositories, and numbers of the
pull requests that wait for them, never source code or findings. The webhook
address is stored encrypted and is deleted when the reviewer removes the
digest.

Members of a workspace see each other's name, email address, and picture, and
the pull requests of its repositories with the comments written on them. Each
member's sign-offs, AI reviews, and AI conversations are visible to them alone.
A finding a member dismisses is the exception: its title, file, and the reason
given are stored encrypted, shown to the other members in the repository's
settings, and included in later AI reviews of that repository.
Results that linters and scanners upload are stored encrypted for 30 days. The
names of the tools and the commit are not encrypted. Upload tokens are stored
only as hashes.

A coding agent connected with one of your tokens can read the title, links,
findings and changed units of every pull request you can open. What it sends to
its own model provider is outside ReviewDuck's control. These tokens are stored
only as hashes too, and stop working as soon as you revoke them.

An invitation link is stored only as a hash, works once, and expires after
seven days. Removing a member ends their access and deletes the provider
accounts they connected to that workspace.

Sentry receives errors, sampled traces, releases, and redacted structured
completion events with default PII disabled. Source, prompts, output,
credentials, OAuth data, storage identifiers, signed URLs, repository paths,
request bodies, cookies, and authorization headers are prohibited.

The local appliance itself sends no telemetry and performs no network request
during startup or ordinary non-AI use. Docker contacts GHCR before startup when
the documented `--pull=always` option checks for a newer image. All state
remains in the `/data` volume. Optional provider or AI credentials are
encrypted there. Locally configured providers are contacted only after
explicit selection.

Every local start prints a fresh 15-minute owner link without revoking existing
browser sessions. Only the newest unconsumed startup link remains valid. The
explicit bootstrap administration command revokes existing sessions before
printing a replacement, so either command's output must be treated as a
credential until it expires or is exchanged.

Operators accepting other users' data must publish their controller identity,
subprocessors, regional scope, contact address, and legally required
deletion/export timelines.
