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

In Settings > Plugins > Personal Memory, use Device sync to pair devices, check connectivity and preview eligible counts. Sync is off by default. One initiator syncs both ways, manually or on a schedule (default interval 4 hours). Maintenance controls local cleanup, history retention and AI merging. For a paired setup, let one device merge shared memories, normally the receiver.

## Capabilities and limits

- **Local storage**: Reads and writes only under `~/.personal-memory` (or `PMEM_HOME`) with `0700` directory and `0600` file permissions. Uses crash-recovery journaling and performs zero disk writes during `read-only` or `off` sessions.
- **Device sync (off by default)**: Never connects to third-party memory cloud services. When enabled, it talks only to the peer URL you configure (LAN, Tailscale, or SSH tunnel) and encrypts every exchange with AES-256-GCM using `~/.personal-memory/sync.key` (`0600`).
- **Sync boundaries**: Syncs only `Global` memories and projects linked by Git remote or an explicit folder alias. Workspace notes and sensitive memories stay local. The listener defaults to `127.0.0.1` and blocks `0.0.0.0`.
- **Data sent to AI providers**: Scoped memory instructions, `memory_search`/`memory_read` results, imported shared memories, and optional scheduled compaction prompts are sent to whichever AI agent providers you configure and run in Paseo.
- **Hooks, tools, and UI**: Registers `workspace.create.after`, `workspace.archive.after`, `agent.create.after`, `agent.open.before`, `agent.turn.before`, `agent.turn.after`, `agent.close.after`, and `agent.archive.after` hooks, attaches native memory tools, and adds a sidebar Memory screen, workspace Shared Memory panel, composer mode control, `/memory` slash commands, and plugin settings across desktop, web, and mobile.
