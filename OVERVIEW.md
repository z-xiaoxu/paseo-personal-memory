# Personal Memory

Local-first shared hierarchical memory plugin for Paseo multi-agent collaboration, with optional encrypted peer-to-peer cross-host sync.

## How it works

Personal Memory stores durable user preferences, repository conventions, architectural decisions, and workspace collaboration notes as private local Markdown files and a validated JSON catalog under `~/.personal-memory` (or `PMEM_HOME`).

When Paseo opens an interactive agent session, the plugin injects scoped memory instructions (without creating disk files when a session is in `read-only` or `off` mode), attaches five native tools to primary agents (`memory_search`, `memory_read`, `memory_save`, `memory_feedback`, `memory_forget`), and attaches three tools (`memory_search`, `memory_read`, `memory_save`) to subagents and background helpers.

Memory lifecycle management combines real-time organization with configurable periodic scheduled maintenance:

- Real-time inline stewardship: primary agents proactively call `memory_save` and `memory_feedback` during normal turns (with a zero-cost local explicit-request fallback), incurring zero extra background sessions per turn.
- Periodic scheduled LRU & compaction: supports multiple independent scheduled tasks in plugin settings. Tasks can perform local multi-dimensional weighted-LRU eviction (scoring recency of last query/read, cumulative query frequency, origin, feedback, and importance against an active capacity cap) plus physical disk garbage collection of stale inactive files and orphan agent indexes, or run scheduled deduplication/compaction using any user-selected Paseo agent provider and model.

Subagents and background helpers skip automatic turn extraction and share discoveries explicitly by calling `memory_save`. When a workspace is archived, high-value decisions, helpful notes, and high-importance entries (`importance >= 0.8`) can be promoted to project scope while temporary collaboration notes expire automatically.

## Setup

No external database, third-party cloud backend, or separate local model daemon is required. The plugin runs inside the local Paseo daemon on macOS, Linux, and Windows and requires Paseo 0.17.6 or later.

Optional settings in Settings > Plugins > Personal Memory control multiple scheduled maintenance jobs (interval, task type, target Paseo agent provider, and specific model), optional cross-host periodic peer-to-peer sync (off by default, configurable interval defaulting to every 4 hours, manual Sync Now, loopback/LAN/Tailscale HTTP exchange endpoint, and local 32-byte AES-256-GCM pairing key in `~/.personal-memory/sync.key`), active LRU capacity limits, physical garbage-collection grace days, AES-256-GCM at-rest encryption, automatic workspace promotion on archive, and timeline notices.

## Capabilities and limits

- Reads and writes local files inside `~/.personal-memory` (or `PMEM_HOME`) using private `0700` directory and `0600` file permissions, with crash-recovery journaling and zero disk writes during `read-only` or `off` sessions.
- Registers `workspace.create.after`, `workspace.archive.after`, `agent.create.after`, `agent.open.before`, `agent.turn.before`, `agent.turn.after`, `agent.close.after`, and `agent.archive.after` hooks.
- Attaches native agent tools for searching, reading, saving, and (on primary agents) rating or forgetting visible memories, tracking query and read activity in writable `on` sessions to keep frequently referenced memories alive.
- Provides a sidebar Memory screen, a workspace Shared Memory panel, a composer memory-mode control, `/memory` slash commands, and a plugin settings screen across desktop, web, and mobile clients.
- Stores all memory files locally by default and never connects to third-party memory cloud backends. When you explicitly enable optional Cross-Host Periodic Sync, the plugin exchanges AES-256-GCM encrypted snapshots (`Global` and Git `remote:` project memories only; `Workspace` notes and sensitive memories are excluded) directly with the peer URL you configure over LAN/Tailscale or an SSH tunnel, using an independent 32-byte pairing key stored in `~/.personal-memory/sync.key` (`0600`) and a listener that defaults to `127.0.0.1` (wildcard `0.0.0.0` is blocked).
- Note that scoped memory instructions, tool results (`memory_search` and `memory_read`), imported shared memories, and prompts for optional scheduled compaction jobs are sent to whichever AI agent providers you configure and run in Paseo.
