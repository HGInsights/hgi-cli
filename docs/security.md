# Security model

`hgi` signs you in through your browser and stores a session on your machine. This page states what is stored, what protects it, and which risks are accepted.

## Accepted risk: the credentials file

`hgi auth login` writes your session to `~/.config/hgi/credentials-<host>.json`. It holds a 1-hour access token and a **30-day refresh token**, in a file with mode `0600` inside a directory with mode `0700`.

**An AI agent (or any program) running as the same operating-system user can read that file.** That is common for command-line tools that keep a login, and it is accepted for `hgi`.

- Risk owner: the Office of the CTO, HG Insights. Accepted 2026-09-30.
- What this means for you: treat any agent that runs shell commands as you as able to act as you against HG Insights for up to 30 days, until you run `hgi auth logout`.
- Future work, not in this release: shorter token lifetimes and OS keychain storage.

`hgi` never prints a token. Tokens are masked in every output, error and `--debug` log, and your agent's instructions (`SKILL.md`) tell it not to read the file.

## How the credentials file is protected

- Created atomically with mode `0600` from the first write (a temporary file opened with `O_EXCL`, then renamed), in a `0700` directory.
- A pre-existing symlink at the credentials path, or a symlinked `~/.config/hgi` directory, is refused. `hgi` never follows it.
- Stored under `~/.config/hgi/` (or `$XDG_CONFIG_HOME/hgi`), never in a project directory. `HGI_CONFIG_DIR`, `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` overrides inside a git working tree are refused.
- One file per server, and a token is only ever sent to the server it was issued by. OAuth endpoints found through discovery must be on the same origin as the base URL, and `hgi` never follows an HTTP redirect on an auth or MCP request, so a token cannot be replayed to another host.
- Several `hgi` processes share a lock around refresh, so parallel commands do not invalidate each other's sessions.
- Run-cap budget files (`hgi call --max-credits`) live in `~/.config/hgi/budgets/`, with the same protections as the credentials file (mode `0600` in a `0700` directory, atomic writes, symlinks refused, a lock across processes). They are named by a hash of the budget id and hold spend counters only, no tokens.

## Signing in and out

- Sign-in uses the OAuth authorization-code flow with PKCE (S256). The loopback listener binds `127.0.0.1` only, on a random port, and accepts exactly one callback with an exact `state` match. With `--no-browser`, a pasted callback URL must match the exact redirect URI and state and is used once.
- `hgi auth logout` asks the server to revoke both tokens and deletes the file. If the server cannot be reached it keeps the file and tells you so (you are **not** signed out). `--force` deletes the local file anyway and warns that the server-side session may stay valid for up to 30 days.
- A repeat `hgi auth login` revokes the previous session after saving the new one. If that revoke cannot be delivered, login still succeeds and warns you.
- After a revoke, the access token stops working at once on the userinfo endpoint. The MCP endpoint may accept it for up to about 30 seconds (the server caches validated tokens briefly).

### Residual risks

- If you suspect a token has been stolen, run `hgi auth logout` and ask your administrator or your HG Insights representative to revoke your sessions.
- A refresh response lost after the server rotated the refresh token consumes it. You will be asked to sign in again.
- The refresh lock is an advisory file lock with a 30-second stale window and an ownership check before every credential write. A process that is suspended for longer than that at an unlucky instant (for example a laptop asleep between the last check and the final rename) could still overwrite credentials a newer `hgi` process just saved. No advisory lock can exclude this. The cost is signing in again; it cannot expose a token.

## What `call` and `run` do

- `hgi call` only runs tools the server marks `readOnlyHint: true`, decided against a fresh tool list on every invocation. `hgi run` runs everything else, including tools with no annotations. There is no `--yes` flag, so a host permission rule on `hgi call *` approves only lookups.
- `--out <file>` never overwrites an existing file on `hgi call`, never follows symlinks, and refuses paths inside hgi's config and cache directories. `--input @file` and `--ids @file` refuse hgi's own credential and cache files (including through symlinks and hard links), and read only regular files. An allowlisted agent can still write a **new** file or send any other file it can read to HG Insights as tool input; scope your allowlist accordingly.
- Credit cost is reported after each call (with `--ids` or `--all-pages`, once for the whole run, as the sum) and recorded in the local [credit ledger](#the-credit-ledger), one line per call (with `--ids`, one per batch call; with `--all-pages`, one per page), and one per attempt when `hgi call --retries` re-sends a `governance_unavailable` refusal (each attempt also counts against a run cap). Credits are billed to your organization. `--ids` sends batches one at a time and `--all-pages` sends pages one at a time; both stop at the first fatal error, so a run that hits a credit limit or an expired sign-in does not keep sending. Each extra page of `--all-pages` is a separate, billed call, capped by `--max-pages` (default 10 per page object).

## `hgi lookup`

- **Read-only tools only, checked live.** `hgi lookup` sends only the catalogue tools in its kind table (`src/lookup/kinds.ts`), and only after a fresh tool list shows each one marked `readOnlyHint: true`, the same rule as `hgi call`. A tool that is missing or not read-only fails with exit 2 (`lookup_unavailable`) and nothing is sent. Products are looked up with `product_search_and_enrich` `action: "search"` only; the billed `enrich` action is never sent. Every call goes through `hgi call`'s send path: no re-send of a call that may have run, and one ledger row per call sent.
- **`--file`** reads names with the same guard as `--input @file`: hgi's own credential and cache files are refused (protected paths, symlinks and hard links), and only regular files are read.
- **The lookup cache** lives under the cache directory (`lookup/<host>-<org>-<user hash>/`), which is a protected path for `--out`, `--input @file`, `--ids @file` and `--file`. Each entry is a `0600` file written atomically, named by a hash of the tool name and its input (so no server-supplied text is in a file name), and holds only the time, the server's MCP version (when it is a plain version string) and the normalised candidates: names, ids and parents, passed through the same redaction as error output, at most 200 per call. No token, no user input beyond the name looked up. Entries are scoped to one server, organization and user, expire after 24 hours, and an unreadable or malformed entry is ignored, never trusted. Deleting the directory is safe at any time.

## The credit ledger

`hgi call` and `hgi run` append one line per tool call that got a result back (a re-sent `governance_unavailable` refusal counts once per attempt) to a local ledger, which `hgi usage` summarizes. It is the one local write `hgi call` makes (`hgi lookup` also writes its cache, [above](#hgi-lookup)).

- **What it holds:** the time, the server host, `call`/`run`, the tool name, your `--label`, the credit cost, `HGI_BUDGET_ID`, the MCP version and `ok`/`tool_error`. Never the tool input, the result, your user or organization, or any token: every text field is passed through the same redaction as error output, and the server-supplied MCP version is kept only when it is a short plain version string. See [output formats](output-formats.md#the-ledger-record) for the record format.
- **Where:** `~/.config/hgi/ledger.jsonl` (or `$XDG_CONFIG_HOME/hgi`, `HGI_CONFIG_DIR`). `HGI_LEDGER=<path>` moves it; a path inside a git working tree (as given, or after following symlinks) is refused before anything is sent. If you keep `~/.config` in a dotfiles repository, exclude `hgi/` from it: the ledger records which tools you used and when.
- **Protection:** the same as the credentials file. The directory is `0700`, the file `0600` from the first write (a pre-existing file with looser permissions is tightened), and a symlink or non-regular file at the ledger path is refused, never followed. Appends from parallel `hgi` processes are serialized with a lock on `<ledger>.lock` and written with one `O_APPEND` write each.
- **Never fails a call:** if the ledger cannot be written (lock timeout, unsafe path, disk full), `hgi` prints a warning and keeps the call's normal output and exit code, because the tool already ran and was billed.
- **Off:** `HGI_LEDGER=off` keeps no history: nothing is written and nothing is locked.
- **Deleting it:** deleting or truncating the file is safe at any time; it only resets the local history `hgi usage` reports.

## Network

- `https` is required except for loopback hosts used in tests.
- Proxies are honored (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`). Corporate TLS inspection needs `NODE_EXTRA_CA_CERTS`. TLS and proxy failures name their cause.
- `hgi` sends the User-Agent `hgi/<version>` and nothing else about you. No telemetry.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting on this repository (Security tab), or contact your HG Insights representative.
