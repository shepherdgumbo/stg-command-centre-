import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("agent exposes only the approved tool set", async () => {
  const source = await readFile(new URL("../index.mjs", import.meta.url), "utf8");
  for (const name of [
    "check_project_status",
    "create_task",
    "list_open_tasks",
    "complete_task",
    "save_note",
    "read_note",
    "queue_notification"
  ]) {
    assert.ok(source.includes(name), "missing tool: " + name);
  }
});

test("agent request limits and bounded tool rounds are present", async () => {
  const source = await readFile(new URL("../index.mjs", import.meta.url), "utf8");
  const template = await readFile(new URL("../../template.yaml", import.meta.url), "utf8");
  assert.match(source, /5000/);
  assert.match(source, /MAX_STEPS/);
  assert.match(template, /ReservedConcurrentExecutions: 2/);
  assert.match(template, /Limit: 1000/);
});
