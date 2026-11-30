# Personal Memory

Local-only shared hierarchical memory plugin for Paseo multi-agent collaboration.

## How it works

Personal Memory stores durable user preferences, repository conventions, architectural decisions, and workspace collaboration notes as private local Markdown files and a validated JSON catalog under `~/.personal-memory` (or `PMEM_HOME`).

When Paseo opens an interactive agent session, the plugin injects scoped memory instructions (without creating disk files when a session is in `read-only` or `off` mode), attaches five native tools to primary agents (`memory_search`, `memory_read`, `memory_save`, `memory_feedback`, `memory_forget`), and attaches three tools (`memory_search`, `memory_read`, `memory_save`) to subagents and background helpers.

After a primary agent completes an eligible turn, the plugin asynchronously extracts durable memories using a local offline heuristic extractor by default or an optional local loopback OpenAI-compatible endpoint configured in plugin settings. Subagents and background helpers skip automatic extraction and share discoveries explicitly by calling `memory_save`.

When a workspace is archived, high-value workspace decisions, explicit saves, and helpful notes can be promoted to project scope while temporary collaboration notes expire automatically.

## Setup

No remote service, account, or external database is required. The plugin runs inside the local Paseo daemon on macOS, Linux, and Windows and requires Paseo 0.17.6 or later.

Optional settings in Settings > Plugins > Personal Memory control AES-256-GCM at-rest encryption, retention policies, automatic workspace promotion on archive, timeline notices, and an optional local loopback OpenAI-compatible extractor endpoint.

## Capabilities and limits

- Reads and writes local files inside `~/.personal-memory` (or `PMEM_HOME`) using private `0700` directory and `0600` file permissions, with crash-recovery journaling and zero disk writes during read-only queries or `read-only` / `off` sessions.
- Registers `workspace.create.after`, `workspace.archive.after`, `agent.create.after`, `agent.open.before`, `agent.turn.before`, `agent.turn.after`, `agent.close.after`, and `agent.archive.after` hooks.
- Attaches native agent tools for searching, reading, saving, and (on primary agents) rating or forgetting visible memories.
- Provides a sidebar Memory screen, a workspace Shared Memory panel, a composer memory-mode control, `/memory` slash commands, and a plugin settings screen across desktop, web, and mobile clients.
- Never sends data to remote servers; the optional OpenAI-compatible extractor accepts only pinned local loopback addresses (`127.0.0.0/8`, `localhost`, or `[::1]`) without proxy inheritance or redirect following.
