# Wizard Troubleshooter

Wizard's backup line: open it, tap **My Wizard is down, please fix it**, and an AI using the sign-in held by
your Wizard connection apps (Claude, ChatGPT or Tinfoil) fixes the server. It lives at `/troubleshoot/` on the owner's private Wizard address. It depends only on the
private network and the HTTPS front door; the sign-in bridge, Wizard shell, Agent Service and Hermes can
all be down and it still works.

- **Calm, single-focus screen**: one quiet status line at the top (a still dot and one sentence: "Everything is
  working" / "Something's wrong: <one thing>" / "Fixing…"; the dot breathes gently only while fixing, and not at all
  with reduced motion), the conversation as the main area, and one primary action (**Fix it**) only when a check
  fails. Each run of agent checks folds into one "N steps" line. Everything else (all checks, sign-ins, manual fixes,
  recent rescues) sits behind **Details**, a sheet. The look borrows "The Monospace Web" (a printout on a character
  grid) in plain CSS: monospace type, thin rules, one restrained amber accent. It follows the shared app rules
  (wizard-os `style/APP-DESIGN-RULES.md`): the window is the page, layout by window width with container queries, no
  title in a window, pop-ups are `.wz-sheet` (×, Esc, outside, Back, swipe). It must work while the rest of Wizard is
  down, so `web/index.html` is self-contained: its own colour tokens in one `:root` block (light and dark), the sheet
  behaviour inlined, no fonts or external URLs (the optional shell app client only adds skin roles for the diagnosed
  sign-in path). In a Wizard window it takes the shell's light/dark choice (Appearance v1).
- **Repair chats, always starting fresh (#73, on for everyone).** Every open is a fresh chat: the page never writes
  the chat into the URL and ignores a `#r=`/`#past=` hash a restored frame might carry (the shell can't reopen an old
  chat by accident). The one deep link is `#open=<id>` (the guardian's "a repair needs your OK" post uses it),
  cleared once used. The header has **New chat** (stops nothing that runs) and **Repair chats** (its own view, newest
  50, "started automatically" for guardian runs, running ones marked). A running repair is a banner, "A repair is
  still running · Open it", instead of taking over. Back walks chat → list → fresh chat → Wizard. Every repair
  conversation is kept as one scrubbed JSON file in `<state>/conversations/` (newest 100 kept; never the running one
  removed; no tokens or Claude session ids exposed): `GET /api/repairs?limit=1..50` lists them newest first (date,
  first line, origin), `GET /api/repair/<id>` returns one thread. Browser check: `tests/ui/fresh-chat-qa.cjs`.
- **Status**: plain-language checks of every link (Tailscale, HTTPS front door + certificate, sign-in check,
  app screens, Agent Service, Hermes, disk, memory). `node bin/status.mjs --accounts`.
- **One-tap fixes**: a fixed list of restarts plus "Undo last Agent Service update". No free-form commands.
- **Repair chat**: the owner talks straight to a model provider using the sign-in held by the box's Wizard
  connection apps. No Hermes and no Agent Service in the path. A **model picker** sits right above the message box:
  one segment per provider with the model it actually uses in quieter text (Claude · Opus 5.5 read from Claude Code's
  own init event, ChatGPT · `CHATGPT_MODEL`, Tinfoil · the chat model the app offers). Default is the first provider
  that is signed in (Claude first). The choice is saved on the server (`prefs.json` in the state dir, `POST
  /api/engine`), so every device shows the same one. Providers that can't answer are shown disabled with a short
  reason. Each answer is labelled with provider and model. If the picked provider's sign-in is missing or expired,
  the chat says so plainly. An expired sign-in or usage-limit notice (including assistant-text notices) is not
  an answer: the next provider takes over with a visible note. The saved preference stays unchanged. A missing
  connection still offers **Ask <next> instead**. The header shows one **Sign in to Claude again** (or ChatGPT)
  link from App Manager's existing connection-app registry; no separate login page or normal-agent dependency. The Guardian's automatic repairs still use the order Claude, then ChatGPT, then Tinfoil. Runs survive the browser disconnecting. Briefed by `REPAIR_PROMPT.md`, with this
  box's wiring filled in from configuration.
  - **Claude** (Claude app): Claude Code runs with built-in tools disabled and only the shared repair MCP tools, using the login directory the Claude
    app's engine mounts (`~/.claude`, or `CLAUDE_CONFIG_DIR`). Used in place. Claude Code renews it itself.
  - **ChatGPT** (ChatGPT app): the ChatGPT app keeps no token of its own. It signs in through the agent's credential
    store (`credential_owner: hermes`), the file `~/.hermes/auth.json` (`CHATGPT_AUTH_FILE`). The Troubleshooter
    reads the current access token from that file at call time and calls the ChatGPT Codex endpoint directly. Hermes
    does not need to be running. It never refreshes or copies the token: refresh tokens are single-use. If the
    current sign-in is rate-limited or rejected, the next pooled sign-in in the same store is tried. Legacy boxes
    whose sign-in is in Codex use `CODEX_BIN`/`CODEX_HOME` through an ephemeral, read-only JSON-turn adapter.
    Its shell, execution, MCP, hooks, plugins and web tools are disabled; only the shared owner-approved tools run.
  - **Tinfoil** (Tinfoil app, private): the Tinfoil key never leaves the app. The Troubleshooter calls the app's
    box-only, attested `/v1/chat/completions` gateway with the app's local gateway credential, which it reads from the
    app's store at call time (`docker exec … cat /data/private/gateway-token.json`, or `TINFOIL_TOKEN_FILE`).
  - All providers share `toolDefs()` and `callTool()` in `lib/toolloop.mjs`. Claude uses a token-gated loopback MCP bridge; ChatGPT and Tinfoil use a **bounded tool loop** (12 steps). There is no provider-specific privileged shell. They have `check_status`, `run_fix` (the fixed one-tap fixes, refused for a link
    that is working right now), and read-only `service_status`, `journal_tail`, `docker_ps`, `docker_logs`,
    `disk_usage` and `memory_usage`, with fixed argument shapes. Tool output is size-capped and scrubbed of
    token-shaped strings. Conversations and logs never contain a token, key or gateway credential.
  - The shared `repair_scope`, `read_file`, `write_file`, and `run_command` tools provide bounded host repair. Configure `REPAIR_POLICY_FILE` to an owner/admin-controlled JSON file with exact `files` and fixed `commands`. No policy means no file or command grants, not unrestricted access. Writes and command execution require an explicit **Approve this exact action** click in the owner-gated page; the model cannot approve itself. Denial, timeout (five minutes), Stop, or service restart fail closed. Guardian chats cannot approve these operations. Existing one-tap targets are retained; repair-chat `run_fix` now also requires owner approval before executing. `REPAIR_STANDBY_LOCK` fences mutations when the host is standby; `REPAIR_PROTECT_HERMES=1` refuses the gateway self-stop path (use an idle out-of-band operator). The Troubleshooter cannot restart itself from a running repair.
  - Example policy (use your own exact paths): `{"files":["/home/wizard/repair-fixtures/config.json"],"commands":{"verify_config":{"executable":"/usr/bin/node","args":["/home/wizard/repair-fixtures/verify.cjs"],"cwd":"/home/wizard/repair-fixtures"}}}`. Policy commands are administrative authority: review the executable/script and arguments before granting them; never grant a general shell or a script that an allowed file edit can change. The model supplies only the command id, not argv. No API can expand policy. File edits are limited to existing small (4 KiB), non-secret regular files, deny symlinks/hardlinks and protected agent/sign-in/database paths, require a fresh SHA-256, retain a private backup, and read back the result. File content/command approval details are shown to the owner before execution.
  - **Repair plans (on by default since 9 Nov 2026; off by default before, #37).** The repair policy is `REPAIR_POLICY_FILE`, default `~/.config/wizard-troubleshooter/repair-policy.json`; no file (every fresh install) or a policy without `"plans"` means on, `"plans": false` turns them off, an unreadable policy is off. They let the repair AI read code and logs (`inspect_file`, `list_dir`, `search_text`, read-only, never private agents, Messenger, recordings or sign-in files) and propose ONE concrete repair with `propose_repair`: exact bash commands and/or exact file edits plus verify commands. The page shows the exact plan with **Approve and run** / Don't run; the tap sends back the plan's sha256 digest, and a changed, dismissed, expired (24 h) or already-approved plan is refused. `bin/execute-plan.mjs` runs it in its own transient user unit (`systemd-run --user`), so it survives restarts of Hermes, the Agent Service or the Troubleshooter (the unit inherits nothing, so the repair policy and box layout settings are passed to it with `--setenv`; tokens never are); it backs up every touched file, writes a transcript, runs the plan's checks and Hermes/Agent Service health, and **Undo** restores the backups. The switch is read on every call: `"plans": false` stops new tools, approvals and runs at once (undo of an earlier run still works). Without it nothing changes from the fixed allowlist above.
  - Operational grants may use `files: [{"path":"/exact/unit.conf","writable":false}]` for inspection only, or `{"path":"/exact/repair-delay.conf","writable":true,"format":"restart-delay"}`. The latter accepts **only** `[Service]` + `RestartSec=2..60` + newline, not `ExecStart`, environments, security directives, or other unit fields. Never grant arbitrary writes to a service unit: that would be a shell-equivalent escape. Format and writable grants are rechecked after owner approval and immediately before commit. `bin/host-operations.mjs` is the local administrative target (it resolves the owning user's home and runtime directory, so it works on any box): registry structure summary (not raw registry contents), recovery-config validation/effective systemd readback, user daemon-reload, and only four named auxiliary-unit restarts. It is not itself writable by repair tools. It never changes routes, auth, host roles, deployment targets, or network security. The repair policy file itself stays per-box and opt-in: a fresh box grants nothing until its owner adds reviewed paths and commands.
  - ChatGPT defaults to the subscription-verified `gpt-6.1-sol` (`CHATGPT_MODEL` still overrides it). Returned model substitutions are refused. The saved engine preference remains unchanged during auth/limit fallback. Claude quota/system notices are not stored as successful answers or fake model labels. Auth readiness is not a promise of remaining provider quota.
- **Guardian** (`wizard-guardian.timer`, every minute): restarts a link after 2–3 consecutive failed checks,
  undoes a fresh Agent Service update if a restart doesn't help, and after ~6 failed minutes starts a repair
  chat itself. It waits while an Agent Service deploy holds `deploy.lock`, caps restarts at 3/hour per link,
  and if a restart did not keep a link working for 30 min it does not restart that link again for an hour,
  escalating once instead. The same check failing again within 2 hours of its last outage is a problem that keeps
  coming back (#46): it is logged as such, the guardian still restarts it so Wizard stays usable, but never reports it
  as fixed ("answering again for now ... isn't fixed yet"), and asks the repair chat once for the cause (event-loop
  stalls, one device resending a request, a fresh update).
  **Outages that keep coming back are named and contained (#47, on for everyone; its `recurring-cause` switch was
  removed and a stored value for it is cleared).** A repeat outage also gets
  its cause named from the box's own evidence (`lib/outage-cause.mjs`): the Agent Service's `[event-loop]` journal
  lines (`GUARDIAN_EVENT_LOOP_LOG` reads a file instead) and, if the box keeps one, the gateway's JSON access log
  (`GUARDIAN_ACCESS_LOG`, Caddy `format json`): one device sending at least 1 request a second and most of one route's
  requests is a client loop. It is contained inside Wizard: when the Agent Service's per-device limit
  (wizard-agent-service#513, `client_storm` in `/wizard/health`) covers that route, restarts of it are held for an hour;
  when the Agent Service's own first outage began within 2 h of an Agent Service update, that update is undone (an
  outage of any other check never blames an update, #82). One hotfix a day per cause
  is filed through the WizardOS Tracker on this box (`board_report_bug` on its `/mcp`; `GUARDIAN_TRACKER_URL`, else its
  `apps.json` loopback address; repo `wizard-ux` for a client loop, `wizard-agent-service` for an update,
  `GUARDIAN_HOTFIX_REPO` overrides) with the evidence, never a device address or token. The owner sees one plain status
  ("A phone is resending one request in a loop; Wizard is limiting it; a fix is being built") on the Troubleshooter
  page (not in the Wizard thread: nothing there for the owner to do, #68), until Wizard has gone an hour without an outage
  (#82), the filed issue is merged (`ready-to-test`) or closed, or a week has passed. It names only what was really
  done: nothing about an undo or a fix request that was never tried, and "couldn't" for one that failed.
  Report-only mode says what it would do and files nothing. An Agent Service that answers its front page but is slow with its health check, or
  whose health says Hermes is slow to accept new messages (`queue.hermes_slow_to_accept`), is *busy*, not down:
  never restarted and logged once per episode. The owner's Wizard thread (`GUARDIAN_THREAD`) hears only what he must act on (#68): a
  sign-in to renew, replies stuck until he confirms a restart, or an outage restarts and the repair chat have not
  cleared in 24 h (`GUARDIAN_OWNER_AFTER_H`), naming the one thing to do (approve the waiting repair plan, else open the
  repair chat). One post per problem: once per outage, and not again within a day. Restarts, repairs, pauses, named
  causes and recoveries go to the incident log and the page only.
  **Installed apps that keep crashing (#78; `lib/app-health.mjs`).** Each
  minute the guardian reads the restart state of every app container (label `runtipi.appurn`; Wizard's own pieces have
  their own checks). An app that Docker is waiting to restart on two looks in a row, or that restarted 3 times within
  5 minutes, gets one notification under that app (the Notifications app's `notify` tool, from `apps.json`) with its
  last log line (a private app's log line is left out). The next one comes only after the app ran 3 minutes without a restart and broke anew. The state is also
  written to `app-health.json` beside both `apps.json` files, where the Agent Service's `wizard_apps` tool reads it for
  agents. The guardian never restarts or repairs an app for this, so report-only mode notifies too.
  On by default, rate-limited (#62): it also sends one tiny real message through
  the main agent (`Your agent can reply`) at most once an hour while that works (`REPLY_CHECK_EVERY_MIN`, default
  60), again 5 min after a failure, and at once when Hermes has marked its sign-in failed since the last check (a
  chat just failed on it). A failed run (an error, however fast, an empty answer or anything but OK) is a failed
  reply; an HTTP 200 response containing a provider-auth failure is one too. When the check can't run (Hermes not
  answering, which the Hermes check reports, or this box's key for Hermes's API refused) it is skipped, not red.
  `TROUBLESHOOTER_REPLY_PROBES=0` turns it off; `=1` is the old every-10-min probe plus one to every connected repair
  engine (those stay opt-in). `GET /api/status?fresh=1` forces a new check. After two distinct failed main-agent
  replies, or a red `Your agent's AI sign-in`, it reports the outage and starts the independent backup repair chat.
  A dead sign-in spends no restart budget. Recovery is logged (not posted). Keys and provider output are never
  saved in the probe cache. #17 had switched all of this off (tokens all day); on 24 Nov 2026 that let no chat get a
  reply for six hours while every check was green.

  `Your agent's AI sign-in` (#62, costs nothing) reads Hermes's `config.yaml` for the main provider and then only
  metadata: the credential pool's own marks in `auth.json` (dead, the reason) and the Claude login file's expiry,
  whether it holds a renewal token and when it was written (`CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR` /
  `CLAUDE_CONFIG_DIR` in Hermes's `.env`, else `~/.claude`). It is red when the login the agent uses is missing or
  marked dead and nobody has signed in since. A Claude login folder is the **server sign-in** (renewed with `claude`
  then `/login` in a terminal on the server) unless App Manager bound the Claude app to it (`wam alongside`, the
  `x-wizard-claude-login` override under `RUNTIPI_ROOT`) or it lives in the Claude app's data; only then do rows and
  the reconnect screen send the owner to the Claude app, whose own sign-in is otherwise separate.

Owner gate: the service takes the peer address from the front door and confirms a human (untagged) tailnet principal
via Tailscale whois, the same policy as the sign-in bridge, without depending on it. With `TROUBLESHOOT_OWNERS` set,
only those logins get in.
- Caddy (`TROUBLESHOOT_FRONT=caddy`, default): Caddy sets `X-Private-Peer` from the real connection.
- Tailscale Serve (`TROUBLESHOOT_FRONT=tailscale-serve`): Serve proxies from loopback and replaces `X-Forwarded-For`
  with the peer's tailnet address. Only a loopback connection carrying a single tailnet address is trusted. Serve's
  `Tailscale-User-Login` must agree with whois.

POSTs need the private origin plus `X-Wizard-Troubleshoot: 1`. The guardian uses a loopback-only token.
The sign-in recovery card (opened as `?provider=…&run_id=…`) asks this server, `GET /troubleshoot/api/provider-recovery`,
which asks the Agent Service box-local (`AGENT_PORT`) and passes back only `{ sent, resent }`. With the boundary on it
sends the shell token from `WIZARD_SHELL_TOKEN_FILE` (written by `wam troubleshooter`, read on every call, sent only when
the file holds a token); the page itself never sees it.

With the box's browser owner boundary on (`WIZARD_BROWSER_BOUNDARY`, wizard-os#133), the Wizard shell loads this page
sandboxed, so its calls say `Origin: null`. Such a call counts only with `X-Wizard-Troubleshoot-Page`, the per-box key
the server writes into the page it serves (`$TROUBLESHOOT_STATE/page.key`); only then does it get a CORS answer
(`Access-Control-Allow-Origin: null`). Any other `Origin: null` call is refused. Proof: `tests/sandboxed-page.test.mjs`
and, in real Chromium, `tests/ui/sandboxed-frame-qa.cjs`.

- **App addresses** (`Apps open inside Wizard`, `lib/launchers.mjs`): every installed app that opens at a path on the
  Wizard origin (`/messenger/`, `/files/`) must keep that path as its launcher address in both `apps.json` copies
  (`~/.wizard-os` and the Runtipi share the Agent Service reads). Paths seen in `links.json` or a healthy `apps.json`
  are remembered (`launchers.json` in the state dir), so a run that rewrote both files to a raw port is still caught.
  Only a move off the Wizard origin (a raw port, another host, no address) is a problem: a different Wizard path in
  the registry (a rename, Money → `/money/`) is the app's address now and is re-learned without an alert, and `/` or a
  path another app is registered at is never remembered (#68/#69).
  After 2 failed minutes the fix (`bin/repair-app-addresses.mjs`) backs up the three files to
  `launcher-backups/<time>/` (last 20 kept), runs the box's `wam links --json`, reads the addresses back and logs an
  `app-addresses-repair` incident. It restarts nothing, so the guardian applies it even when report-only
  (`GUARDIAN_HEAL_ADDRESSES=0` keeps report-only strict; `APP_ADDRESSES=0` turns the check off).

The guardian acts unless `GUARDIAN_ACT=0`. With `GUARDIAN_ACT=0` it is report-only: it logs what it would fix and never
restarts, rolls back or starts a repair (app-address repairs excepted, see above). On a box set up by the installer the
owner turns that on with `wam troubleshooter --report-only` (kept across updates) and off again with
`wam troubleshooter --act`.

Install (Tailscale Serve box, e.g. a Runtipi/WAM Wizard): copy the units as below, then use
`deploy/tailscale-serve/troubleshooter.conf` as the drop-in for both services (fill in the names), add
`deploy/tailscale-serve/guardian.conf` to the guardian, and mount the routes with
`deploy/tailscale-serve/routes.sh 8444 8806` (it backs up `tailscale serve status --json` first). The shell's built-in
Troubleshooter app opens `/troubleshoot/` on the same origin, so mount it on every port the shell is served on.

Install (Caddy box): copy `deploy/*.service` and `deploy/wizard-guardian.timer` to `~/.config/systemd/user/`, add a drop-in
with `WIZARD_PUBLIC_NAME` (and `GUARDIAN_THREAD` for the guardian), add `deploy/troubleshoot.caddy` to the
private site block, validate Caddy, reload. Units: `wizard-troubleshooter.service` (port 9691),
`wizard-guardian.service` + `.timer`.
Every new WizardOS box gets this native install from the installer (wizard-app-manager `wam troubleshooter`), pinned to
the commit its release names: units, a generated drop-in with this box's layout (owner login from the box's own
Tailscale sign-in, shell/Agent Service ports and containers from App Manager), the guardian repairing on its own
(`GUARDIAN_ACT=1`; boxes an older App Manager set up report-only switch to repairing on their next update unless the
owner chose report-only with `wam troubleshooter --report-only`), and `/troubleshoot` on every shell HTTPS port. Where Hermes's CLI exists (`HERMES_BIN`, default `$HERMES_HOME/hermes-agent/.hermes/bin/hermes`,
`HERMES_HOME` default `~/.hermes`), **Restart your agent (Hermes)** is the gateway's own drain restart (`hermes gateway restart
--interrupt`, in its own transient unit outside the gateway), not `systemctl restart`, which fenced boxes refuse
(`RefuseManualStop=yes`). A drain takes minutes; while it runs (Hermes's `gateway_state.json` says draining, the journal says
`runtime_draining`, or a restart asked for here hasn't landed) the Hermes check is *busy* "Restart in progress", the guardian
leaves it alone, and the repair chat waits for it to land (`HERMES_RESTART_WAIT_MS`, 60 s) instead of calling an unchanged PID
a failed restart. The drain is bounded (9 Nov 2026: 19 work units, mostly scheduled tasks, held every new message back for
~10 min behind a 30 min cap): `bin/hermes-restart.mjs` stops waiting after `HERMES_FORCE_AFTER_S` (180 s) without a new
process, by SIGTERM to the gateway's main process (`systemctl --user kill --kill-whom=main`, not a stop job, so the fence
allows it; the gateway runs its own bounded shutdown, pausing turns that resume afterwards, and `Restart=always` brings it
back), SIGKILL only if the same process is still there `HERMES_KILL_AFTER_S` (240 s) later; a drain command that fails
restarts directly. While somebody else's drain runs (an update, a reload), the check says how long and on what it waits
and offers **Restart your agent now** (`force-restart:hermes`); the guardian does that itself once the drain has held
messages back (replies not starting) for `GUARDIAN_DRAIN_FORCE_MIN` (10). A unit systemd restarted `CRASH_LOOP_RESTARTS`
(3) times in 15 min is reported as crash-looping with its last error, and the guardian asks the repair chat for the cause
instead of restarting it again. `wizard-run-keeper.service` (where installed) is checked by its socket and restartable.
The **App installer** (Runtipi's `runtipi` container, `RUNTIPI_CONTAINER`; only where `$RUNTIPI_ROOT/docker-compose.yml`
exists) is checked with `docker inspect`; **Start the app installer** runs App Manager's `wam runtipi-start` (starts the
queue and database first, and creates the container again when Docker holds a stale task; `docker start` on an older
App Manager), so after a lost boot race it comes back with one tap or by the guardian (wizard-app-manager#1165).
The guardian also restarts `wizard-troubleshooter.service` when `/troubleshoot/api/ping` misses two minutes in a row,
report-only mode included (`TROUBLESHOOT_UNIT=''` turns that off). The repair chat never sends the owner to Telegram,
a console, SSH or another tool. A box whose Hermes runs as the `hermes-agent` app has no host Hermes port: `HERMES_PORT=0`
judges Hermes from the Agent Service's `upstream_reachable` and `HERMES_CONTAINER` restarts it. `GUARDIAN_TZ` sets the
time zone of the guardian's reports (default: the server's).
State: `~/.local/state/wizard-troubleshooter/` (incidents.jsonl, conversations/, guardian.json).
Tests: `npm test` (service, guardian, provider routing/fallback/sign-ins, Tinfoil and ChatGPT tool loop, owner gate, no secrets in logs); `tests/ui/chat-qa.cjs` (phone-size chat flow in Playwright).

Relation to the isolated app (#2): this is the **native host install**. It runs as user systemd units with host
authority, so it can restart host units and containers and read the connection apps' stores in place. #2 stages the
**isolated Runtipi app** direction, which deliberately has no host powers and reports `ready:false`. Both share the same
code. The provider routing here works the same way once a trusted host component gives the isolated app a
narrow, audited path to those stores.
