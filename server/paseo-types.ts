import type { AgentToolContext } from "@getpaseo/plugin/server";

/**
 * Derive PaseoApi directly from the host-provided `@getpaseo/plugin/server` SDK
 * and keep the parent-agent label constant local so managed Git/npm installs
 * never require installing `@getpaseo/client` or `@getpaseo/protocol` at runtime.
 */
export type PaseoApi = AgentToolContext["paseo"];
export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
