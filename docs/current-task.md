# StackMap Current Task

## Theme and infrastructure discovery

- **Status:** Complete (implementation). PR #57. Release is the separate authorized Tracker task `413487e4-3560-4e1b-8730-9c9ec8724905`.
- **Tracker task:** `3ae9135f-b618-40a4-8a0d-fd8b2372409f` - StackMap - dark mode and infrastructure discovery
- **Authoritative plan:** Project Tracker document `stackmap/theme-and-connections.md`
- **Implementation branch:** `codex/theme-and-discovery`
- **Datastore authority:** SQLite at `/config/stackmap.db` remains the sole production-authoritative inventory and provenance datastore.
- **Goal:** Add light/dark/system themes and unified discovery that retains Portainer and adds restricted Docker Engine inventory plus safe Compose YAML paste/upload, reusing the existing preview, duplicate protection, and explicit create-only confirmation.

### Scope

- Theme: light, dark, and system preferences across the production and demo UIs, persisted only in production; the public demo keeps session-only state and its no-persistence isolation.
- Discovery UI: one panel with Portainer, Docker, and Compose tabs, each gated by its server status endpoint. Portainer remains the default tab.
- Docker: operator-configured targets via `STACKMAP_DOCKER_TARGETS`; fixed inventory-only endpoints; explicit field allowlist; no raw socket, generic proxy, client-supplied URL, or secret collection.
- Compose: server-side safe YAML parsing with no execution or interpolation; explicit field allowlist that ignores secrets, configs, labels, commands, and environment; host-scoped preview; create-only import with duplicate and revision guards.
- Preserve existing SQLite data, manual fields, Portainer behavior, backup/restore, and demo isolation. No broader synchronization or other providers.

### Explicit exclusions

No Docker socket access, generic Docker passthrough, unauthenticated remote Docker over plain HTTP, SSH/Podman/Proxmox/Kubernetes providers, polling, background refresh, automatic import, update/overwrite import, authentication or accounts, cloud sync, release, deployment, DNS, or credential changes.

### Validation

- `npm run lint`, `npm test`, `npm run build`, `npm run build:demo`, applicable production and demo E2E, and `git diff --check`.
- Focused server tests for Docker target validation, Docker projection/redaction, Compose parsing and confirmation, and the API error mappings.
- Focused frontend tests for theme resolution/persistence, Compose conflict recomputation, and DiscoveryPanel source gating.

### Prior plan

The StackMap v1.3.0 Portainer bind-mount purpose-inference plan in
`docs/v1.3.0-portainer-bind-mount-purpose-inference-plan.md` is Complete and released. This task preserves that behavior.
