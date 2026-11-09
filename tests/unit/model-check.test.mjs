/**
 * The startup model lookup.
 *
 * It exists so a wrong agent.model id is on the first screen instead of arriving four times per pull
 * request as "review failed", and it has to ask the question the way a pass does: what pi offers is
 * models.json plus whatever the agent dir's extensions register.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import test from "node:test";
import path from "node:path";
import { checkAgentModel } from "../../src/agent/runtime.mjs";

function agentDirWith(models) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laidback-agent-"));
  fs.writeFileSync(
    path.join(dir, "models.json"),
    JSON.stringify({ providers: { strata: { api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", models } } }, null, 2),
  );
  return dir;
}

const declared = { name: "Qwen3.8-Flash-Next-IQ3_S", id: "qwen3.8-flash-next-iq3_s", contextWindow: 397312, reasoning: true };

test("a declared model id resolves at startup", () => {
  const agentDir = agentDirWith([declared]);
  return checkAgentModel({ cfg: { agent: { model: { provider: "strata", id: declared.id } } }, agentDir, cwd: agentDir }).then((r) => {
    assert.equal(r.available, true);
    assert.equal(r.message, "");
    assert.equal(r.note, "");
  });
});

test("an id models.json does not declare is named, with the ids that are declared", async () => {
  const agentDir = agentDirWith([declared]);
  const r = await checkAgentModel({ cfg: { agent: { model: { provider: "strata", id: "qwen3.8-flash-next-ud31" } } }, agentDir, cwd: agentDir });

  assert.equal(r.available, false);
  assert.match(r.message, /^model strata\/qwen3\.8-flash-next-ud31 is not available\./);
  assert.match(r.message, /strata offers: qwen3\.8-flash-next-iq3_s/);
  assert.match(r.message, /providers\.strata in .*models\.json/);
});

test("an unknown provider says so instead of listing other providers", async () => {
  const agentDir = agentDirWith([declared]);
  const r = await checkAgentModel({ cfg: { agent: { model: { provider: "vllm", id: "anything" } } }, agentDir, cwd: agentDir });

  assert.equal(r.available, false);
  assert.match(r.message, /no vllm provider is registered/);
});

test("a lookup that never finishes is a note, not a blocked startup", async () => {
  const agentDir = agentDirWith([declared]);
  const r = await checkAgentModel({ cfg: { agent: { model: { provider: "strata", id: declared.id } } }, agentDir, cwd: agentDir, timeoutMs: 1 });

  assert.equal(r.available, true, "unknown is not a verdict, so nothing gets parked on it");
  assert.equal(r.message, "");
  assert.match(r.note, /got no answer within 1s/);
});
