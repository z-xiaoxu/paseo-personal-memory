# Personal Memory

Local-only shared hierarchical memory plugin for Paseo multi-agent collaboration.

## How it works

Personal Memory stores durable user preferences, repository conventions, architectural decisions, and workspace collaboration notes as private local Markdown files and a validated JSON catalog under `~/.personal-memory` (or `PMEM_HOME`).

When Paseo opens an interactive agent session, the plugin injects scoped memory instructions (without creating disk files when a session is in `read-only` or `off` mode), attaches five native tools to primary agents (`memory_search`, `memory_read`, `memory_save`, `memory_feedback`, `memory_forget`), and attaches three tools (`memory_search`, `memory_read`, `memory_save`) to subagents and background helpers.

Memory lifecycle management combines real-time organization with configurable periodic scheduled maintenance:

- Real-time inline stewardship: primary agents proactively call `memory_save` and `memory_feedback` during normal turns (with a zero-cost local explicit-request fallback), incurring zero extra background sessions per turn.
- Periodic scheduled LRU & compaction: supports multiple independent scheduled tasks in plugin settings. Tasks can perform local multi-dimensional weighted-LRU eviction (scoring recency of last query/read, cumulative query frequency, origin, feedback, and importance against an active capacity cap) plus physical disk garbage collection of stale inactive files and orphan agent indexes, or run scheduled deduplication/compaction using any user-selected Paseo agent provider and model.

Subagents and background helpers skip automatic turn extraction and share discoveries explicitly by calling `memory_save`. When a workspace is archived, high-value decisions, helpful notes, and high-importance entries (`importance >= 0.8`) can be promoted to project scope while temporary collaboration notes expire automatically.

## Setup

No external database, standalone server, or separate local model daemon is required. The plugin runs inside the local Paseo daemon on macOS, Linux, and Windows and requires Paseo 0.17.6 or later.

Optional settings in Settings > Plugins > Personal Memory control multiple scheduled maintenance jobs (interval, task type, target Paseo agent provider, and specific model), active LRU capacity limits, physical garbage-collection grace days, AES-256-GCM at-rest encryption, automatic workspace promotion on archive, and timeline notices.

## Capabilities and limits

- Reads and writes local files inside `~/.personal-memory` (or `PMEM_HOME`) using private `0700` directory and `0600` file permissions, with crash-recovery journaling and zero disk writes during `read-only` or `off` sessions.
- Registers `workspace.create.after`, `workspace.archive.after`, `agent.create.after`, `agent.open.before`, `agent.turn.before`, `agent.turn.after`, `agent.close.after`, and `agent.archive.after` hooks.
- Attaches native agent tools for searching, reading, saving, and (on primary agents) rating or forgetting visible memories, tracking query and read activity in writable `on` sessions to keep frequently referenced memories alive.
- Provides a sidebar Memory screen, a workspace Shared Memory panel, a composer memory-mode control, `/memory` slash commands, and a plugin settings screen across desktop, web, and mobile clients.
- Stores all memory files strictly on local disk and never connects to third-party memory backends. Note that scoped memory instructions, tool results (`memory_search` and `memory_read`), and prompts for optional scheduled compaction jobs are sent to whichever AI agent providers you configure and run in Paseo.
