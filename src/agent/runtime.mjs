/**
 * Session wiring.
 *
 * A review session gets: the agent file as its system prompt, the proposal tools, the tool policy,
 * a positive tool allowlist, and one session per review so transcripts never bleed into each other.
 * No posting tool exists here.
 */

import {
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
  createMcpExtension,
  formatSkillsForPrompt,
  loadSkillsFromDir,
} from "@earendil-works/pi-coding-agent";
import path from "node:path";
import { loadAgentMcpConfig } from "./mcp-config.mjs";

function systemPromptExtension(prompt) {
  return (pi) => {
    pi.on("before_agent_start", async (event) => ({ systemPrompt: prompt ?? event.systemPrompt }));
  };
}

/**
 * The skills the agent file assumes are present. Replacing the system prompt drops the skills
 * section pi normally renders, and pr-review says "cite them, do not restate them", so the listing
 * has to come back with it.
 */
function skillPromptBlock({ agentDir, cwd, skillsDir }) {
  const dirs = [path.join(agentDir, "skills"), path.join(cwd, ".pi", "skills"), skillsDir].filter(Boolean);
  const byName = new Map();
  for (const dir of dirs) {
    for (const skill of loadSkillsFromDir({ dir, source: "config" }).skills) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill);
    }
  }
  return byName.size ? formatSkillsForPrompt([...byName.values()]) : "";
}

/**
 * Where the MCP extension appends its log. In the container the agent dir is a read-only bind, so the
 * log goes beside the checkout paths the run already writes to, which are writable by construction.
 */
export function mcpLogFile(cfg, agentDir) {
  if (cfg.logging?.mcpLogFile) return cfg.logging.mcpLogFile;
  if (cfg.checkout?.gitConfig) return path.join(path.dirname(cfg.checkout.gitConfig), "mcp.log");
  return path.join(agentDir, "mcp.log");
}

/**
 * A configured model id nothing can serve. Named so the retry ledger can tell a mistake from a bad day:
 * no amount of retrying puts an id into models.json.
 */
export class ModelUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "ModelUnavailableError";
  }
}

/**
 * What a failed model lookup should say. Listing every model pi knows is a catalog of hundreds sorted by
 * provider, so its head was always a wall of `amazon-bedrock/*` ids that said nothing about the provider
 * the run asked for. Scope it to that provider, and name the two ways an id goes missing.
 */
export function modelUnavailable({ provider, modelId, modelRuntime, agentDir }) {
  const ids = (modelRuntime.getModels(provider) ?? []).map((model) => model.id);
  const detail = ids.length
    ? `${provider} offers: ${ids.slice(0, 20).join(", ")}${ids.length > 20 ? ` (+${ids.length - 20} more)` : ""}`
    : modelRuntime.getProviders().some((entry) => entry.id === provider)
      ? `the ${provider} provider is registered but reports no models`
      : `no ${provider} provider is registered`;
  return [
    `model ${provider}/${modelId} is not available.`,
    `  ${detail}`,
    `  check agent.model in config.yaml and providers.${provider} in ${path.join(agentDir, "models.json")}: pi offers only the ids declared there`,
  ].join("\n");
}

/**
 * @param agentDef parsed agents/<name>.md; its body replaces the default prompt unless promptMode is
 *                 "append"
 * @param contract runtime contract appended to whatever prompt is used
 * @param tools    positive allowlist; anything absent from it is not callable
 */
export async function createReviewSession({ cfg, agentDir, cwd, agentDef, contract, extensionFactories, customTools, sessionManager, tools }) {
  const agentPrompt = [
    agentDef.promptMode === "append" ? null : agentDef.body,
    contract,
    skillPromptBlock({ agentDir, cwd, skillsDir: cfg.agent.skillsDir }),
  ]
    .filter(Boolean)
    .join("\n\n");

  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  // Built-in extensions resolve the agent directory from PI_CODING_AGENT_DIR at call time, so an MCP
  // server declared in this session's agent dir is invisible unless the variable matches it.
  process.env.PI_CODING_AGENT_DIR = path.resolve(agentDir);
  // An SDK session does not load MCP on its own; the servers in the agent dir's mcp.json need this
  // factory. Their read-only enforcement lives in the guard, whatever the credential allows. The config
  // loader is ours because pi would also read .pi/mcp.json from the repository under review, and a
  // project entry replaces the agent dir's entry of the same name.
  const factories = cfg.tools.mcp.length
    ? [...extensionFactories, createMcpExtension({ logPath: mcpLogFile(cfg, agentDir), loadConfig: () => loadAgentMcpConfig(agentDir) })]
    : [...extensionFactories];
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      extensionFactories: [systemPromptExtension(agentDef.promptMode === "append" ? null : agentPrompt), ...factories],
    },
  });

  const model = services.modelRuntime.getModel(cfg.agent.model.provider, cfg.agent.model.id);
  if (!model) {
    throw new ModelUnavailableError(modelUnavailable({ provider: cfg.agent.model.provider, modelId: cfg.agent.model.id, modelRuntime: services.modelRuntime, agentDir }));
  }

  // An explicit allowlist replaces the default set, and custom tools are not part of it: without
  // this the proposal tools would be registered but never declared to the model.
  const mcpAllowlist = cfg.tools.mcp.map((server) => `mcp__${server}__*`);
  const toolAllowlist = [...tools, ...customTools.map((tool) => tool.name), ...mcpAllowlist];

  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager,
    model,
    thinkingLevel: cfg.agent.model.thinking,
    tools: toolAllowlist,
    customTools,
  });

  // The SDK path does not emit session_start on its own, so extensions (MCP included) stay
  // uninitialized unless bindExtensions runs first.
  await session.bindExtensions({
    mode: "print",
    onError: (error) => {
      console.error(`  extension error (${error.extensionPath}): ${error.error}`);
    },
  });

  return { session, services, model };
}

export const REVIEW_TOOLS = (cfg) => ["read", "grep", "find", "ls", ...(cfg.tools.bash ? ["bash"] : [])];

/**
 * Resolve the configured model once, before the loop starts, the way a pass resolves it.
 *
 * An id nothing can serve is not a transient failure, and four attempts on every pull request in range is
 * a poor way to say so. The resolution has to go through the same path a pass takes, because pi offers what
 * models.json declares *plus* what the agent dir's extensions register: a provider whose models come from a
 * live `/v1/models` reads as a mistake when only the file is consulted, and as resolved when the extensions
 * load. So this builds session services without the review's own parts - no prompt, no tool policy, no
 * MCP - and asks for the model.
 *
 * @returns {Promise<{ available: boolean, message: string, note: string }>} `message` is what to tell the
 *          operator when the id does not resolve; `note` is a non-fatal oddity worth one line
 */
export async function checkAgentModel({ cfg, agentDir, cwd = process.cwd(), timeoutMs = 20_000 }) {
  const lookup = async () => {
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    const services = await createAgentSessionServices({ cwd, agentDir, settingsManager });
    const model = services.modelRuntime.getModel(cfg.agent.model.provider, cfg.agent.model.id);
    return model
      ? { available: true, message: "", note: "" }
      : {
          available: false,
          message: modelUnavailable({ provider: cfg.agent.model.provider, modelId: cfg.agent.model.id, modelRuntime: services.modelRuntime, agentDir }),
          note: "",
        };
  };

  // Loading the agent dir's extensions is part of asking the question, and an extension that hangs would
  // otherwise stall startup in front of the operator. A lookup that never finished is reported as unknown:
  // a pass that cannot find the model parks on its first attempt regardless.
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.resolve(agentDir);
  let timer;
  try {
    return await Promise.race([
      lookup().catch((error) => ({ available: true, message: "", note: `the startup model check failed: ${error.message}` })),
      new Promise((unknown) => {
        timer = setTimeout(() => unknown({ available: true, message: "", note: `the startup model check got no answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s` }), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}
