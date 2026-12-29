/**
 * Agent discovery and configuration
 *
 * Adapted for the Pi Mobile bridge from the official Pi subagent extension
 * example (earendil-works/pi, packages/coding-agent/examples/extensions/
 * subagent), distributed under the MIT License. See NOTICE in this directory
 * for the full attribution and license text.
 *
 * Pi Mobile modifications vs. the official example:
 *   - Agent definitions bundled with this extension (./agents, relative to
 *     this file) are always discovered as a lowest-precedence fallback, so
 *     scout/planner/worker/reviewer work without any user installation and
 *     without shadowing the user's own agents.
 *   - Precedence (same name): project (.pi/agents, when the scope includes
 *     it) > user (~/.pi/agent/agents) > bundled (./agents).
 *   - `AgentConfig.source` / `details.results[].agentSource` therefore gain
 *     the "bundled" value.
 *   - `discoverAgents` accepts optional directory overrides (test/bridge
 *     seam); defaults are exactly the paths above.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentScope = "user" | "project" | "both";

/**
 * Where an agent definition came from. "bundled" ships with this extension
 * and has the lowest precedence; see the header comment.
 */
export type AgentSource = "bundled" | "user" | "project";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
	/** Directory the bundled fallback agents were loaded from. */
	bundledAgentsDir: string;
}

/**
 * Agent definitions packaged with this extension, resolved relative to this
 * file so the bridge can load the extension from any location
 * (`pi --extension <...>/subagent/index.ts`) and still find them.
 */
export const BUNDLED_AGENTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "agents");

export interface DiscoverAgentsOptions {
	/** Override the bundled agents directory (tests / bridge packaging). */
	bundledAgentsDir?: string;
	/** Override the user agents directory (tests); defaults to `<agentDir>/agents`. */
	userAgentsDir?: string;
}

/**
 * Raw agent frontmatter. Values are `unknown` because `parseFrontmatter` runs a
 * real YAML parser, so any scalar or collection can appear here.
 *
 * A type alias rather than an interface: `parseFrontmatter` constrains its
 * parameter to `Record<string, unknown>`, and only an alias picks up the
 * implicit index signature that satisfies it.
 */
type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
};

/**
 * Normalize a frontmatter `tools` value to a list of tool names.
 *
 * Both spellings are valid YAML and both are in use:
 *
 *     tools: read, bash        # string
 *     tools: [read, bash]      # array
 *
 * so accept either. Anything else (a number, a map, a nested list) yields no
 * tools rather than throwing: this runs inside agent discovery, where a single
 * bad file must not take down every other agent in the same directory.
 */
function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

function loadAgentsFromDir(dir: string, source: AgentSource): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);

		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
			continue;
		}

		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: parseToolList(frontmatter.tools),
			model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/**
 * Discover agent definitions for `cwd`.
 *
 * `scope` controls which of the user/project directories participate, exactly
 * as in the official example ("user" is the default there and here). The
 * bundled agents (./agents) always participate as a fallback, regardless of
 * scope, so the packaged scout/planner/worker/reviewer are available even
 * when the user installed nothing. Precedence for the same agent name:
 * project (when the scope includes it) > user > bundled. A user or project
 * definition therefore always overrides the bundled one of the same name;
 * nothing of the user's is shadowed or replaced.
 */
export function discoverAgents(
	cwd: string,
	scope: AgentScope,
	options?: DiscoverAgentsOptions,
): AgentDiscoveryResult {
	const userDir = options?.userAgentsDir ?? path.join(getAgentDir(), "agents");
	const bundledAgentsDir = options?.bundledAgentsDir ?? BUNDLED_AGENTS_DIR;
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	const bundledAgents = loadAgentsFromDir(bundledAgentsDir, "bundled");
	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents = scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");

	const agentMap = new Map<string, AgentConfig>();

	// Lowest precedence first; later sets overwrite earlier ones by name.
	for (const agent of bundledAgents) agentMap.set(agent.name, agent);
	for (const agent of userAgents) agentMap.set(agent.name, agent);
	for (const agent of projectAgents) agentMap.set(agent.name, agent);

	return { agents: Array.from(agentMap.values()), projectAgentsDir, bundledAgentsDir };
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}): ${a.description}`).join("; "),
		remaining,
	};
}
