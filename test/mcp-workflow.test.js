// Automatic memory workflow across fresh agent sessions.
//
// Simulates the intended loop: search for context, retrieve a prior decision,
// do work, save a concise verified result, then prove a brand-new session can
// retrieve it without any in-process state.

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { mkTmp, rm, createKey } = require("./_support");
const { startBackend, startMcp, callTool, textOf } = require("./_mcp");

const PROJECT = "workflowproj";
const DECISION =
  "Architecture decision: the MCP adapter reuses the authenticated REST API so exactly one process owns SQLite and the embedding model.";
const TASK =
  "Task status: MCP protocol, memory, isolation and persistence tests are implemented; full regression suite is still running.";
const SUMMARY =
  "Implementation summary: recall_remember, recall_search, recall_update_memory and recall_forget are wired to /v1/memories and verified with two independent stdio clients.";

let dir;
let backend;
let key;

before(async () => {
  dir = mkTmp("recall-mcp-workflow-");
  key = createKey(dir, { tenant: "workflow", container: PROJECT });
  backend = await startBackend({ dir });
});

after(async () => {
  if (backend) await backend.stop();
  rm(dir);
});

test("context survives across three separate agent sessions", async () => {
  // Session 1: search before work, then record decisions and progress.
  const s1 = await startMcp({ port: backend.port, key, project: PROJECT, name: "session-1" });
  let decisionId;
  let taskId;
  try {
    const initial = await callTool(s1.client, "recall_search", {
      query: "project context architecture release blockers",
    });
    assert.notEqual(initial.isError, true, textOf(initial));
    assert.equal(initial.structuredContent.results.length, 0);

    const decision = await callTool(s1.client, "recall_remember", {
      content: DECISION,
      category: "architecture_decision",
      importance: "high",
      source: "codex",
    });
    assert.notEqual(decision.isError, true, textOf(decision));
    decisionId = decision.structuredContent.memoryId;

    const task = await callTool(s1.client, "recall_remember", {
      content: TASK,
      category: "task_status",
      importance: "medium",
      source: "codex",
    });
    assert.notEqual(task.isError, true, textOf(task));
    taskId = task.structuredContent.memoryId;

    const bug = await callTool(s1.client, "recall_remember", {
      content:
        "Bug and resolution: a nested storage transaction created a duplicate supersession; the fix reuses one transaction and re-checks the old row.",
      category: "bug_and_resolution",
      importance: "high",
      source: "codex",
    });
    assert.notEqual(bug.isError, true, textOf(bug));

    const resume = await callTool(s1.client, "recall_search", {
      query: "task status regression suite running",
    });
    const hit = resume.structuredContent.results.find((r) => r.id === taskId);
    assert.ok(hit);
    assert.equal(hit.category, "task_status");
  } finally {
    await s1.close();
  }

  // Session 2 (different process): retrieve prior context, then revise status
  // and record the verified implementation result.
  const s2 = await startMcp({ port: backend.port, key, project: PROJECT, name: "session-2" });
  try {
    const prior = await callTool(s2.client, "recall_search", {
      query: "one process owns SQLite embedding model",
    });
    assert.ok(prior.structuredContent.results.some((r) => r.id === decisionId));

    const fetched = await callTool(s2.client, "recall_get_memory", { id: decisionId });
    assert.equal(fetched.structuredContent.memory.text, DECISION);

    const revised = await callTool(s2.client, "recall_update_memory", {
      id: taskId,
      content:
        "Task status: MCP implementation and all targeted tests are complete; the full regression suite passed and the branch is ready for review.",
      importance: "high",
    });
    assert.notEqual(revised.isError, true, textOf(revised));
    assert.equal(revised.structuredContent.contentChanged, true);

    const summary = await callTool(s2.client, "recall_remember", {
      content: SUMMARY,
      category: "implementation",
      importance: "high",
      source: "claude-code",
    });
    assert.notEqual(summary.isError, true, textOf(summary));
  } finally {
    await s2.close();
  }

  // Session 3: a fresh client must find the summary and the revised status.
  const s3 = await startMcp({ port: backend.port, key, project: PROJECT, name: "session-3" });
  try {
    const summary = await callTool(s3.client, "recall_search", {
      query: "implementation summary two independent stdio clients",
    });
    const hit = summary.structuredContent.results.find((r) => r.text === SUMMARY);
    assert.ok(hit, "a fresh session must retrieve the summary saved by another agent");
    assert.equal(hit.category, "implementation");
    assert.equal(hit.memorySource, "claude-code");

    const status = await callTool(s3.client, "recall_search", {
      query: "full regression suite passed ready for review",
    });
    assert.ok(
      status.structuredContent.results.some((r) => r.text.includes("full regression suite passed")),
      "the revised task status must supersede the stale one"
    );
    assert.ok(
      !status.structuredContent.results.some((r) => r.text === TASK),
      "the stale task status must not be returned"
    );
  } finally {
    await s3.close();
  }
});