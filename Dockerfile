# =============================================================================
# Archon - Remote Agentic Coding Platform
# Multi-stage build: deps -> web build -> production image
# =============================================================================

# ---------------------------------------------------------------------------
# Stage 1: Install dependencies
# ---------------------------------------------------------------------------
FROM oven/bun:1.3.11-slim AS deps

WORKDIR /app

# Copy root package files and lockfile
COPY package.json bun.lock ./

# Copy ALL workspace package.json files (monorepo lockfile depends on all of them)
COPY packages/adapters/package.json ./packages/adapters/
COPY packages/canary-suite/package.json ./packages/canary-suite/
COPY packages/grimoire-mcp/package.json ./packages/grimoire-mcp/
COPY packages/cli/package.json ./packages/cli/
COPY packages/core/package.json ./packages/core/
COPY packages/security-watchdog/package.json ./packages/security-watchdog/
# docs-web source is NOT copied - it's a static site deployed separately
# (see .github/workflows/deploy-docs.yml). package.json is included only
# so Bun's workspace lockfile resolves correctly.
COPY packages/docs-web/package.json ./packages/docs-web/
# fusion source is not yet wired into runtime; package.json only, mirrors docs-web pattern
COPY packages/fusion/package.json ./packages/fusion/
COPY packages/git/package.json ./packages/git/
COPY packages/isolation/package.json ./packages/isolation/
COPY packages/overseer/package.json ./packages/overseer/
COPY packages/paths/package.json ./packages/paths/
COPY packages/providers/package.json ./packages/providers/
COPY packages/server/package.json ./packages/server/
COPY packages/smart-cauldron/package.json ./packages/smart-cauldron/
COPY packages/web/package.json ./packages/web/
COPY packages/workflows/package.json ./packages/workflows/
COPY packages/persona-context-loader/package.json ./packages/persona-context-loader/
COPY packages/companion-mcp/package.json ./packages/companion-mcp/

# Install ALL dependencies (including devDependencies needed for web build)
# --linker=hoisted: Bun's default "isolated" linker stores packages in
# node_modules/.bun/ with symlinks that Vite/Rollup cannot resolve during
# production builds. Hoisted layout gives classic flat node_modules.
RUN bun install --frozen-lockfile --linker=hoisted

# ---------------------------------------------------------------------------
# Stage 2: Build web UI (Vite + React)
# ---------------------------------------------------------------------------
FROM deps AS web-build

# Copy full source (needed for workspace resolution and web build)
COPY . .

# Build the web frontend - output goes to packages/web/dist/
RUN bun run build:web && \
    test -f packages/web/dist/index.html || \
    (echo "ERROR: Web build produced no index.html" >&2 && exit 1)

# ---------------------------------------------------------------------------
# Stage 3: Production image
# ---------------------------------------------------------------------------
FROM oven/bun:1.3.11-slim AS production

# OCI Labels for GHCR
LABEL org.opencontainers.image.source="https://github.com/coleam00/Archon"
LABEL org.opencontainers.image.description="Control AI coding assistants remotely from Telegram, Slack, Discord, and GitHub"
LABEL org.opencontainers.image.licenses="MIT"

# Prevent interactive prompts during installation
ENV DEBIAN_FRONTEND=noninteractive
ARG ARCHON_BUILD_SHA=unknown
ENV ARCHON_BUILD_SHA=${ARCHON_BUILD_SHA}
LABEL org.opencontainers.image.revision="${ARCHON_BUILD_SHA}"
ARG TERRAFORM_VERSION=1.8.5
ARG NODE26_VERSION=26.13.0
ARG NODE26_SHA256=d28a96af6c38596f6d9d97c0ee531c13d238d757742387d1928de822d959e997
ARG PNPM_VERSION=12.14.0
ARG PNPM_SHA256=ea206e35474bf87be9564a85ca70ed1c8ebdc45da55aafb0a3bf09d1ba69b179
ARG PNPM_NATIVE_SHA256=1de98ed2e9621113b0887b06322b461efb9df73d913fc1d151039b10b7117a41

WORKDIR /app

# Install system dependencies + gosu for privilege dropping in entrypoint
RUN apt-get update && apt-get install -y \
    curl \
    git \
    bash \
    ca-certificates \
    gnupg \
    gosu \
    # jq is load-bearing: lane read-spec bash nodes parse GitHub API JSON with it
    # (2026-07-10 outage #2: image shipped without jq -> read-spec exit 127)
    jq \
    # ripgrep + fd-find: agent code search. Both respect .gitignore, so searches
    # skip node_modules by default. The win is CONTEXT, not wall-clock -- plain
    # `grep -rn` returns node_modules noise that lands in the agent's context
    # window and costs tokens on every search, on every node, on every run.
    # fd-find installs the binary as `fdfind` on Debian; symlinked to `fd` below.
    ripgrep \
    fd-find \
    # shellcheck: Cauldron lanes are mostly bash nodes, and our recorded failure
    # modes are bash-shaped (unquoted expansions, E2BIG spawn, heredoc quoting,
    # `|| echo` swallowing real errors). Static-check that class before a run
    # spends 20 minutes discovering it.
    shellcheck \
    postgresql-client \
    # Required by Python WO tests; keep the distro-managed pytest runtime.
    python3-pytest \
    # PyYAML for the lanes' canonical-stage parser (bdc-harness#1532); system-wide so it
    # does not depend on a per-user pip install on the mounted appuser home.
    python3-yaml \
    unzip \
    # Chromium for agent-browser E2E testing (drives browser via CDP)
    chromium \
    && rm -rf /var/lib/apt/lists/* \
    # Debian ships fd-find's binary as `fdfind` (name clash with an unrelated
    # package). Agents and docs say `fd`, so expose it under the expected name.
    && ln -sf "$(command -v fdfind)" /usr/local/bin/fd

# bubblewrap for the Overseer reviewer sandbox (WO-HARNESS-REVIEW-SANDBOX-BUBBLEWRAP-01).
# codex >= 0.159 builds a filesystem-restricted sandbox with bwrap (legacy
# Landlock refuses it). Pinned to Debian bookworm's bubblewrap 0.8.0-2+deb12u1
# (sha256-verified), not trixie's 0.12.0: inside Docker a fresh /proc mount is
# always refused (masked /proc paths), and codex 0.159.2 only falls back to
# "no new /proc" when bwrap's error names "/newroot/proc", which 0.12 no longer
# prints. Not setuid; it relies on unprivileged user namespaces, and the
# AppArmor profile docker/apparmor/archon-bwrap lets only /usr/bin/bwrap mount.
ARG BUBBLEWRAP_DEB_SNAPSHOT_URL=https://snapshot.debian.org/file/75e7579318581f9d6633957a5482f63b7aa36c7c
ARG BUBBLEWRAP_DEB_POOL_URL=https://deb.debian.org/debian/pool/main/b/bubblewrap/bubblewrap_0.8.0-2+deb12u1_amd64.deb
ARG BUBBLEWRAP_DEB_SHA256=3cc9134a3286ad01a323dcd924ba123eb634cefaeec82d774257e06308aeaadb
RUN { curl -fsSL --retry 3 -o /tmp/bubblewrap.deb "${BUBBLEWRAP_DEB_SNAPSHOT_URL}" \
      || curl -fsSL --retry 3 -o /tmp/bubblewrap.deb "${BUBBLEWRAP_DEB_POOL_URL}"; } \
    && echo "${BUBBLEWRAP_DEB_SHA256}  /tmp/bubblewrap.deb" | sha256sum -c - \
    && apt-get update \
    && apt-get install -y --no-install-recommends --allow-downgrades /tmp/bubblewrap.deb \
    && apt-mark hold bubblewrap \
    && rm -rf /var/lib/apt/lists/* /tmp/bubblewrap.deb \
    && test "$(command -v bwrap)" = /usr/bin/bwrap \
    && test ! -u /usr/bin/bwrap \
    && test "$(bwrap --version)" = "bubblewrap 0.8.0"

# Install GitHub CLI
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
    && apt-get update \
    && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/*

# gh merge guard (bdc-xo#1491): shim ahead of /usr/bin/gh in PATH denies merge
# verbs to every container subprocess (build agents included). The Overseer
# merge-steward is unaffected -- it merges via octokit in-process, not gh.
COPY scripts/container/gh-merge-guard.sh /usr/local/bin/gh
RUN chmod 755 /usr/local/bin/gh \
    && gh --version \
    && if ARCHON_TEST_OUT=$(gh pr merge 1 2>&1); then echo "gh-merge-guard failed to block" && exit 1; else echo "$ARCHON_TEST_OUT" | grep -q 'gh-merge-guard: BLOCKED'; fi

# gitleaks: the OpenRouter review fence (WO-HARNESS-OPENROUTER-REVIEW-DIFF-SCAN-01)
# scans the diff + prompt of every customer-repo OpenRouter review before send.
# Pinned to the same 8.30.1 / default-ruleset the customer CI (lspro-react
# secrets-scan.yml) runs. Checksum-verified like the bwrap install above; a
# missing binary makes the fence fail closed (reroute), so assert it at build.
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_LINUX_X64_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
RUN curl -fsSL --retry 3 -o /tmp/gitleaks.tar.gz \
      "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" \
    && echo "${GITLEAKS_LINUX_X64_SHA256}  /tmp/gitleaks.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/gitleaks.tar.gz -C /tmp gitleaks \
    && install -m 755 /tmp/gitleaks /usr/local/bin/gitleaks \
    && rm -f /tmp/gitleaks.tar.gz /tmp/gitleaks \
    && test "$(command -v gitleaks)" = /usr/local/bin/gitleaks \
    && gitleaks version

# Install Terraform for deployment-factory planning workflows.
RUN curl -fsSLo /tmp/terraform.zip "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" \
    && unzip -o /tmp/terraform.zip -d /usr/local/bin \
    && chmod +x /usr/local/bin/terraform \
    && terraform version \
    && rm -f /tmp/terraform.zip

# The current Node LTS (ARG NODE26_VERSION, read live from nodejs.org/dist/index.json,
# never from memory) is the ONLY Node in the image: Debian nodejs/npm are not installed.
# /opt/node26/bin leads the global PATH below, so node, npm and npx resolve to it for
# root and appuser. /usr/local/bin/pnpm still selects the pinned pnpm per project.
RUN apt-get update && apt-get install -y --no-install-recommends xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSLo /tmp/node26.tar.xz "https://nodejs.org/dist/v${NODE26_VERSION}/node-v${NODE26_VERSION}-linux-x64.tar.xz" \
    && echo "${NODE26_SHA256}  /tmp/node26.tar.xz" | sha256sum -c - \
    && mkdir -p /opt/node26 \
    && tar -xJf /tmp/node26.tar.xz -C /opt/node26 --strip-components=1 \
    && rm -f /tmp/node26.tar.xz \
    && curl -fsSLo /tmp/pnpm.tgz "https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz" \
    && echo "${PNPM_SHA256}  /tmp/pnpm.tgz" | sha256sum -c - \
    && mkdir -p "/opt/pnpm-${PNPM_VERSION}" \
    && tar -xzf /tmp/pnpm.tgz -C "/opt/pnpm-${PNPM_VERSION}" --strip-components=1 \
    && rm -f /tmp/pnpm.tgz \
    && curl -fsSLo /tmp/pnpm-native.tgz "https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-${PNPM_VERSION}.tgz" \
    && echo "${PNPM_NATIVE_SHA256}  /tmp/pnpm-native.tgz" | sha256sum -c - \
    && mkdir -p /tmp/pnpm-native \
    && tar -xzf /tmp/pnpm-native.tgz -C /tmp/pnpm-native \
    && install -m 755 /tmp/pnpm-native/package/pnpm "/opt/pnpm-${PNPM_VERSION}/pnpm" \
    && rm -rf /tmp/pnpm-native /tmp/pnpm-native.tgz \
    && chmod -R a+rX /opt/node26 "/opt/pnpm-${PNPM_VERSION}"

# Make the LTS Node the default for every user, and keep it reachable from env -i
# contexts that use the minimal /usr/local/bin:/usr/bin:/bin PATH (the Overseer
# reviewer sandbox), which used to find Debian's /usr/bin/node. python follows the
# Debian python-is-python3 convention (builders call bare `python`).
ENV PATH=/opt/node26/bin:${PATH}
RUN ln -sf /opt/node26/bin/node /usr/local/bin/node \
    && ln -sf /opt/node26/bin/npm /usr/local/bin/npm \
    && ln -sf /opt/node26/bin/npx /usr/local/bin/npx \
    && ln -sf /usr/bin/python3 /usr/local/bin/python

# Install agent-browser CLI (Vercel Labs) for E2E testing workflows
# - Uses npm (not bun) because postinstall script downloads the native Rust binary
# - npm and npx come from the LTS Node installed above: WO tests require them at runtime.
# - The npm entry point is a Node.js wrapper; the native binary works standalone
# - agent-browser auto-detects Docker (via /.dockerenv) and adds --no-sandbox to Chromium
RUN npm install -g agent-browser@0.22.1 \
    && AB_ROOT="$(npm root -g)/agent-browser" \
    && NATIVE_BIN=$(find "$AB_ROOT" -name 'agent-browser-*' -type f -executable 2>/dev/null | head -1) \
    && if [ -n "$NATIVE_BIN" ]; then \
         cp "$NATIVE_BIN" /usr/local/bin/agent-browser-native \
         && chmod +x /usr/local/bin/agent-browser-native \
         && ln -sf /usr/local/bin/agent-browser-native /usr/local/bin/agent-browser; \
       else \
         echo "ERROR: agent-browser native binary not found after npm install" >&2 && exit 1; \
       fi \
    && npm cache clean --force \
    && rm -rf "$AB_ROOT" /opt/node26/bin/agent-browser \
    && rm -rf /var/lib/apt/lists/*

# Point agent-browser to system Chromium (avoids ~400MB Chrome for Testing download)
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium

# Install the Cursor CLI (cursor-agent) for the Overseer `cursor` judge rung and
# the `cursor` agent provider (PR #848). The official installer drops a
# self-contained bundle (it ships its own node runtime) under
# $HOME/.local/share/cursor-agent plus a launcher at
# $HOME/.local/bin/cursor-agent. Install under a fixed, world-readable HOME so
# appuser can execute it, then expose it on PATH. No credential is baked in:
# auth comes at runtime from ~/.cursor (seeded by the entrypoint) or CURSOR_API_KEY.
ARG CURSOR_AGENT_INSTALL_URL=https://cursor.com/install
RUN mkdir -p /opt/cursor-agent \
    && HOME=/opt/cursor-agent bash -c "curl -fsSL '${CURSOR_AGENT_INSTALL_URL}' | bash" \
    && test -x /opt/cursor-agent/.local/bin/cursor-agent \
    && ln -sf /opt/cursor-agent/.local/bin/cursor-agent /usr/local/bin/cursor-agent \
    && chmod -R a+rX /opt/cursor-agent \
    && cursor-agent --version

# CLAUDE_BIN_PATH is set at container startup (docker-entrypoint.sh).
# The entrypoint pins the glibc variant to bypass the SDK's musl-first resolver.

# Create non-root user for running Claude Code
# Claude Code refuses to run with --dangerously-skip-permissions as root for security
RUN groupadd --gid 1002 reviewer \
    && useradd --create-home --uid 1002 --gid 1002 --shell /usr/sbin/nologin reviewer \
    && useradd -m -u 1001 -s /bin/bash appuser \
    && usermod --append --groups reviewer appuser \
    && chown -R appuser:appuser /app

# Create Archon directories
RUN mkdir -p /.archon/workspaces /.archon/worktrees /run/secrets /var/lib/overseer-review \
    && chown -R appuser:appuser /.archon \
    && chmod 0750 /.archon /.archon/workspaces \
    && chown root:appuser /run/secrets \
    && chmod 0750 /run/secrets \
    && chown appuser:reviewer /var/lib/overseer-review \
    && chmod 2770 /var/lib/overseer-review

# Copy root package files and lockfile
COPY package.json bun.lock ./

# Copy ALL workspace package.json files
COPY packages/adapters/package.json ./packages/adapters/
COPY packages/canary-suite/package.json ./packages/canary-suite/
COPY packages/grimoire-mcp/package.json ./packages/grimoire-mcp/
COPY packages/cli/package.json ./packages/cli/
COPY packages/core/package.json ./packages/core/
COPY packages/security-watchdog/package.json ./packages/security-watchdog/
# docs-web source is NOT copied - it's a static site deployed separately
# (see .github/workflows/deploy-docs.yml). package.json is included only
# so Bun's workspace lockfile resolves correctly.
COPY packages/docs-web/package.json ./packages/docs-web/
# fusion source is not yet wired into runtime; package.json only, mirrors docs-web pattern
COPY packages/fusion/package.json ./packages/fusion/
COPY packages/git/package.json ./packages/git/
COPY packages/isolation/package.json ./packages/isolation/
COPY packages/overseer/package.json ./packages/overseer/
COPY packages/paths/package.json ./packages/paths/
COPY packages/providers/package.json ./packages/providers/
COPY packages/server/package.json ./packages/server/
COPY packages/smart-cauldron/package.json ./packages/smart-cauldron/
COPY packages/web/package.json ./packages/web/
COPY packages/workflows/package.json ./packages/workflows/
COPY packages/persona-context-loader/package.json ./packages/persona-context-loader/
COPY packages/companion-mcp/package.json ./packages/companion-mcp/

# Install production dependencies only (--ignore-scripts skips husky prepare hook)
RUN bun install --frozen-lockfile --production --ignore-scripts --linker=hoisted

# Execute the lockfile-installed native CLI, not just its package metadata.
COPY scripts/claude-version-guard.ts scripts/claude-model-probe.ts ./scripts/
RUN bun run scripts/claude-version-guard.ts

# Copy application source (Bun runs TypeScript directly, no compile step needed)
COPY packages/adapters/ ./packages/adapters/
COPY packages/canary-suite/ ./packages/canary-suite/
COPY packages/grimoire-mcp/ ./packages/grimoire-mcp/
COPY packages/cli/ ./packages/cli/
COPY packages/core/ ./packages/core/
COPY packages/git/ ./packages/git/
COPY packages/isolation/ ./packages/isolation/
COPY packages/overseer/ ./packages/overseer/
COPY packages/paths/ ./packages/paths/
COPY packages/providers/ ./packages/providers/
COPY packages/security-watchdog/ ./packages/security-watchdog/
COPY packages/server/ ./packages/server/
COPY packages/smart-cauldron/ ./packages/smart-cauldron/
COPY packages/workflows/ ./packages/workflows/
COPY packages/persona-context-loader/ ./packages/persona-context-loader/

# Copy pre-built web UI from build stage
COPY --from=web-build /app/packages/web/dist/ ./packages/web/dist/

# Copy config, migrations, and bundled defaults
# config/ is the BDC Cauldron config layer (router.yaml, and future gate-registry / evidence-ledger).
# It must be an explicit COPY -- Stage 3 never receives it from Stage 2 (web-build).
COPY config/ ./config/
COPY .archon/ ./.archon/
COPY migrations/ ./migrations/
COPY tsconfig*.json ./

# Entrypoints used by the container GitHub transport and credential preflight.
COPY scripts/github-service-token.ts scripts/github-service-exec.ts scripts/github-service-login.ts scripts/run-completion-report.ts ./scripts/
COPY scripts/overseer-review-sandbox-smoke.ts scripts/overseer-reviewer-broker.ts ./scripts/
# Live proof tool for the worktree copy rule (WO-HARNESS-WORKTREE-SYNC-NO-TRACKED-OVERWRITE-01, bdc-xo#5527):
# docker exec archon-app-1 bun run /app/scripts/worktree-copy-proof.ts
COPY scripts/worktree-copy-proof.ts ./scripts/
# Operator command: re-enqueue one exact head whose newest review row failed
# (docs/operations/overseer-re-review.md; WO-HARNESS-OVERSEER-REREVIEW-FAILED-HEAD-COMMAND-01).
COPY scripts/overseer/re-enqueue-review.ts ./scripts/overseer/
# Operator command: one-time XO mailbox cleanup, dry run by default
# (docs/operations/dispatch-mailbox-lifecycle.md; WO-HARNESS-XO-MAILBOX-LIFECYCLE-01).
# Its imports, packages/core/src/db/, are already in the image above.
COPY scripts/dispatch/mailbox-lifecycle.ts ./scripts/dispatch/
# Operator command: expire named stale Taskmaster fire-custody rows, dry run by default
# (docs/operations/taskmaster-reset.md; bdc-xo 7161). Imports only packages/core/src/db/.
COPY scripts/taskmaster/expire-stale-fire-custody.ts ./scripts/taskmaster/

# Evidence-only repair helper run by the bdc-feature-development lanes as
# /app/scripts/evidence-repair.ts (bdc-harness PR 1609). Its one non-builtin import,
# packages/workflows/src/reliability/, is already in the image above.
COPY scripts/evidence-repair.ts ./scripts/

# Shared shell cores SOURCED by the bdc-feature-development lane YAMLs
# (prep-dependencies / run-stop-tests source /app/scripts/lane/dprep.sh).
COPY scripts/lane/ ./scripts/lane/
RUN sed -i 's/\r$//' /app/scripts/lane/*.sh

# Fix permissions for appuser
RUN chown -R appuser:appuser /app

# Create .codex directory for Codex authentication
RUN mkdir -p /home/appuser/.codex /home/appuser/.config/gh \
    && chown -R appuser:appuser /home/appuser \
    && chmod 0750 /home/appuser \
    && chmod 0700 /home/appuser/.codex /home/appuser/.config/gh

# Create .cursor directory for cursor-agent authentication. Populated at startup
# from the read-only host mount /run/secrets/cursor-config (docker-entrypoint.sh)
# or left empty when CURSOR_API_KEY is used instead.
RUN mkdir -p /home/appuser/.cursor && chown appuser:appuser /home/appuser/.cursor \
    && chmod 0700 /home/appuser/.cursor

# Configure git to trust all directories for both root and appuser.
# Uses the git-native '*' wildcard (standalone token, not a shell glob) which
# means "trust all repos regardless of ownership" (CVE-2022-24765 safe.directory).
# The prior specific-path entries ('/.archon/workspaces/*' etc.) do NOT recurse --
# git only matches them as literal strings, not as filesystem globs. The wildcard
# covers worktrees created at arbitrary depths after container startup.
RUN git config --global --add safe.directory '*' && \
    gosu appuser git config --global --add safe.directory '*' && \
    gosu reviewer git config --global --add safe.directory '*'

COPY scripts/container/project-pnpm.sh /usr/local/bin/pnpm
RUN sed -i 's/\r$//' /usr/local/bin/pnpm && chmod 755 /usr/local/bin/pnpm

# Fail the image build if the final runtime loses a lane test runner.
RUN gosu appuser node --version \
    && gosu appuser npm --version \
    && gosu appuser npx --version \
    && gosu appuser pytest --version

# The default node, pnpm exec node and npm/npx all run the pinned LTS Node; bun stays put.
RUN set -eu; \
    scratch="$(mktemp -d)"; \
    printf '%s\n' '{"packageManager":"pnpm@12.14.0"}' > "$scratch/package.json"; \
    chown -R appuser:appuser "$scratch"; \
    pnpm_ver="$(gosu appuser sh -c "cd '$scratch' && pnpm --version")"; \
    node26_ver="$(gosu appuser sh -c "cd '$scratch' && pnpm exec node --version")"; \
    default_node="$(gosu appuser node --version)"; \
    default_path="$(gosu appuser sh -c 'command -v node')"; \
    bun_ver="$(gosu appuser bun --version)"; \
    test "$pnpm_ver" = "12.14.0"; \
    test "$node26_ver" = "v${NODE26_VERSION}"; \
    test "$default_node" = "v${NODE26_VERSION}"; \
    test "$default_path" = "/opt/node26/bin/node"; \
    test "$bun_ver" = "1.3.11"; \
    rm -rf "$scratch"

# Copy entrypoint script (fixes volume permissions, drops to appuser)
# sed strips Windows CRLF in case .gitattributes eol=lf was bypassed
COPY docker-entrypoint.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
    && chmod +x /usr/local/bin/docker-entrypoint.sh

# Default port (matches .env.example PORT=3000)
EXPOSE 3000

ENTRYPOINT ["docker-entrypoint.sh"]
