import { constants as fsConstants } from "node:fs";
import { withStoreLock } from "./store-lock.js";
import { appendFile, lstat, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { DEFAULT_INTAKE_DIR, LOG_NAMES, REQUIRED_DIRS, STORAGE_SCHEMA_VERSION, VERSION } from "./constants.js";
import { runMigrations } from "./migrations.js";
import { redact } from "./redaction.js";
import { assertSafeId, dateOnly, isoNow, mapInReadBatches, readJson, serializeWrite, writeJsonAtomic, writeTextAtomic } from "./util.js";

import { rawStorePath } from "./raw-paths.js";
import { readBounded } from "./resource-limits.js";

const MAX_RAW_PREVIEW_BYTES = 64 * 1024 * 1024;

export function resolveIntakeDir(flags = {}) {
  return flags.dir || process.env.INTAKE_DIR || DEFAULT_INTAKE_DIR;
}

export function paths(root) {
  return {
    root,
    config: join(root, "config"),
    sources: join(root, "config", "sources.json"),
    policies: join(root, "config", "policies.json"),
    rules: join(root, "config", "rules.json"),
    agents: join(root, "config", "agents.json"),
    settings: join(root, "config", "settings.json"),
    meta: join(root, "config", "meta.json"),
    items: join(root, "items"),
    actions: join(root, "actions"),
    learnings: join(root, "learnings"),
    index: join(root, "index"),
    logs: join(root, "logs"),
    raw: join(root, "raw")
  };
}

export async function initStore(root) {
  return withStoreLock(root, () => initStoreLocked(root));
}

async function initStoreLocked(root) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const dir of REQUIRED_DIRS) {
    await mkdir(join(root, dir), { recursive: true });
  }
  for (const name of LOG_NAMES) {
    await appendFile(join(root, "logs", `${name}.jsonl`), "", "utf8");
  }
  await ensureJson(paths(root).sources, []);
  await ensureJson(paths(root).agents, []);
  await ensureJson(paths(root).policies, defaultPolicies());
  await ensureJson(paths(root).rules, defaultRules());
  await ensureJson(paths(root).settings, defaultSettings());
  await ensureJson(paths(root).meta, defaultMeta());
  await runMigrations(root);
  await writeTextAtomic(
    join(root, "secrets", "README.md"),
    [
      "# Intake Secrets",
      "",
      "Do not store mailbox passwords, webhook tokens, or provider API keys in normal config.",
      "Prefer OS keychain entries or environment references such as `env:INTAKE_SECRET_SOURCE_ID_PASSWORD`.",
      "This folder exists only for local operator notes and is ignored by default."
    ].join("\n") + "\n"
  );
}

async function ensureJson(path, fallback) {
  try {
    await stat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await writeJsonAtomic(path, fallback);
  }
}

export async function loadSources(root) {
  return withStoreLock(root, () => loadSourcesLocked(root));
}

async function loadSourcesLocked(root) {
  return readJson(paths(root).sources, []);
}

export async function saveSources(root, sources) {
  return withStoreLock(root, () => saveSourcesLocked(root, sources));
}

async function saveSourcesLocked(root, sources) {
  await writeJsonAtomic(paths(root).sources, sources, { mode: 0o600 });
}

export async function loadPolicies(root) {
  return withStoreLock(root, () => loadPoliciesLocked(root));
}

async function loadPoliciesLocked(root) {
  return readJson(paths(root).policies, defaultPolicies());
}

export async function savePolicies(root, policies) {
  return withStoreLock(root, () => savePoliciesLocked(root, policies));
}

async function savePoliciesLocked(root, policies) {
  await writeJsonAtomic(paths(root).policies, policies);
}

export async function loadRules(root) {
  return withStoreLock(root, () => loadRulesLocked(root));
}

async function loadRulesLocked(root) {
  return readJson(paths(root).rules, defaultRules());
}

export async function saveRules(root, rules) {
  return withStoreLock(root, () => saveRulesLocked(root, rules));
}

async function saveRulesLocked(root, rules) {
  await writeJsonAtomic(paths(root).rules, rules);
}

export async function loadSettings(root) {
  return withStoreLock(root, () => loadSettingsLocked(root));
}

async function loadSettingsLocked(root) {
  return readJson(paths(root).settings, defaultSettings());
}

export async function saveSettings(root, settings) {
  return withStoreLock(root, () => saveSettingsLocked(root, settings));
}

async function saveSettingsLocked(root, settings) {
  await writeJsonAtomic(paths(root).settings, settings);
}

export async function loadMeta(root) {
  return withStoreLock(root, () => loadMetaLocked(root));
}

async function loadMetaLocked(root) {
  return readJson(paths(root).meta, defaultMeta());
}

export async function saveItem(root, item, options = {}) {
  return withStoreLock(root, () => saveItemLocked(root, item, options));
}

async function saveItemLocked(root, item, options = {}) {
  return serializeWrite(resolve(root, "index", "items.json"), async () => {
    await writeJsonAtomic(recordPath(root, "items", item.id, "item id"), item);
    if (options.rebuildIndex !== false) {
      await upsertItemIndex(root, item);
    }
  });
}

export async function loadItem(root, id) {
  return withStoreLock(root, () => loadItemLocked(root, id));
}

async function loadItemLocked(root, id) {
  const missing = Symbol("missing item");
  const item = await readJson(recordPath(root, "items", id, "item id"), missing);
  if (item === missing) return null;
  return validateStoredItem(item, id);
}

function validateStoredItem(item, id) {
  if (!item || typeof item !== "object" || Array.isArray(item) ||
      !["string", "number"].includes(typeof item.id) || String(item.id) !== String(id)) {
    throw new Error(`invalid stored item identity: ${id}`);
  }
  return item;
}

export async function deleteItem(root, id, options = {}) {
  return withStoreLock(root, () => deleteItemLocked(root, id, options));
}

async function deleteItemLocked(root, id, options = {}) {
  return serializeWrite(resolve(root, "index", "items.json"), async () => {
    await rm(recordPath(root, "items", id, "item id"), { force: true });
    if (options.rebuildIndex !== false) await removeItemFromIndex(root, id);
  });
}

export async function listItems(root, filters = {}) {
  return withStoreLock(root, () => listItemsLocked(root, filters));
}

async function listItemsLocked(root, filters = {}) {
  const dir = join(root, "items");
  let names = [];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
  const criteria = filterCriteria(filters);
  const filenames = names.filter((name) => name.endsWith(".json")).sort();
  const missing = Symbol("missing item");
  const items = await mapInReadBatches(filenames, async (name) => {
    const item = await readJson(join(dir, name), missing);
    if (item === missing) return null;
    validateStoredItem(item, name.slice(0, -5));
    return matchesFilters(item, criteria) ? item : null;
  });
  return paginateRows(items.filter(Boolean).sort(sortItems), filters);
}

export async function listItemIndex(root, filters = {}) {
  return withStoreLock(root, () => listItemIndexLocked(root, filters));
}

async function listItemIndexLocked(root, filters = {}) {
  const rows = await readJson(join(root, "index", "items.json"), null);
  const currentShape = Array.isArray(rows) && rows.every((row) =>
    Object.hasOwn(row, "assigned_human") && Object.hasOwn(row, "assigned_agent") && Object.hasOwn(row, "snoozed_until")
  );
  if (!currentShape) {
    await rebuildItemIndex(root);
    return listItemIndex(root, filters);
  }
  return selectIndexPage(rows, filters);
}

export async function listItemDedupeKeys(root) {
  return withStoreLock(root, () => listItemDedupeKeysLocked(root));
}

async function listItemDedupeKeysLocked(root) {
  const rows = await readJson(join(root, "index", "items.json"), null);
  if (!Array.isArray(rows)) {
    await rebuildItemIndex(root);
    return listItemDedupeKeys(root);
  }
  if (rows.every((row) => row.dedupe_key)) {
    return rows.map((row) => row.dedupe_key);
  }
  const items = await listItems(root);
  await rebuildItemIndex(root);
  return items.map((item) => item.dedupe_key);
}

export async function saveAction(root, action, options = {}) {
  return withStoreLock(root, () => saveActionLocked(root, action, options));
}

async function saveActionLocked(root, action, options = {}) {
  return serializeWrite(resolve(root, "index", "actions.json"), async () => {
    await writeJsonAtomic(recordPath(root, "actions", action.id, "action id"), action);
    if (options.rebuildIndex !== false) await upsertActionIndex(root, action);
  });
}

export async function loadAction(root, id) {
  return withStoreLock(root, () => loadActionLocked(root, id));
}

async function loadActionLocked(root, id) {
  return readJson(recordPath(root, "actions", id, "action id"), null);
}

export async function deleteAction(root, id, options = {}) {
  return withStoreLock(root, () => deleteActionLocked(root, id, options));
}

async function deleteActionLocked(root, id, options = {}) {
  return serializeWrite(resolve(root, "index", "actions.json"), async () => {
    await rm(recordPath(root, "actions", id, "action id"), { force: true });
    if (options.rebuildIndex !== false) await removeRecordFromIndex(root, "actions", id);
  });
}

export async function listActions(root, filters = {}) {
  return withStoreLock(root, () => listActionsLocked(root, filters));
}

async function listActionsLocked(root, filters = {}) {
  const rows = await listActionIndex(root, filters);
  return hydrateRecords(root, "actions", rows.map((row) => row.id), "action id");
}

export async function listActionIndex(root, filters = {}) {
  return withStoreLock(root, () => listActionIndexLocked(root, filters));
}

async function listActionIndexLocked(root, filters = {}) {
  return listRecordIndex(root, "actions", filters, rebuildActionIndex);
}

export async function saveLearning(root, learning, options = {}) {
  return withStoreLock(root, () => saveLearningLocked(root, learning, options));
}

async function saveLearningLocked(root, learning, options = {}) {
  return serializeWrite(resolve(root, "index", "learnings.json"), async () => {
    await writeJsonAtomic(recordPath(root, "learnings", learning.id, "learning id"), learning);
    if (options.rebuildIndex !== false) await upsertLearningIndex(root, learning);
  });
}

export async function loadLearning(root, id) {
  return withStoreLock(root, () => loadLearningLocked(root, id));
}

async function loadLearningLocked(root, id) {
  return readJson(recordPath(root, "learnings", id, "learning id"), null);
}

export async function deleteLearning(root, id, options = {}) {
  return withStoreLock(root, () => deleteLearningLocked(root, id, options));
}

async function deleteLearningLocked(root, id, options = {}) {
  return serializeWrite(resolve(root, "index", "learnings.json"), async () => {
    await rm(recordPath(root, "learnings", id, "learning id"), { force: true });
    if (options.rebuildIndex !== false) await removeRecordFromIndex(root, "learnings", id);
  });
}

export async function listLearnings(root, filters = {}) {
  return withStoreLock(root, () => listLearningsLocked(root, filters));
}

async function listLearningsLocked(root, filters = {}) {
  const rows = await listLearningIndex(root, filters);
  return hydrateRecords(root, "learnings", rows.map((row) => row.id), "learning id");
}

export async function listLearningIndex(root, filters = {}) {
  return withStoreLock(root, () => listLearningIndexLocked(root, filters));
}

async function listLearningIndexLocked(root, filters = {}) {
  return listRecordIndex(root, "learnings", filters, rebuildLearningIndex);
}

async function listRecords(dir, filters) {
  let names = [];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
  const rows = [];
  const criteria = filterCriteria(filters);
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const row = await readJson(join(dir, name), null);
    if (row && matchesFilters(row, criteria)) rows.push(row);
  }
  return paginateRows(rows.sort(sortRecords), filters);
}

async function hydrateRecords(root, collection, ids, label) {
  const rows = await mapInReadBatches(ids, (id) => readJson(recordPath(root, collection, id, label), null));
  return rows.filter(Boolean);
}

async function listRecordIndex(root, collection, filters, rebuild) {
  const rows = await readJson(join(root, "index", `${collection}.json`), null);
  if (!Array.isArray(rows)) {
    await rebuild(root);
    return listRecordIndex(root, collection, filters, rebuild);
  }
  return selectIndexPage(rows, filters);
}

function filterCriteria(filters) {
  return Object.entries(filters).filter(([key, expected]) =>
    key !== "limit" && key !== "offset" && expected !== undefined && expected !== null && expected !== ""
  );
}

function selectIndexPage(rows, filters) {
  const criteria = filterCriteria(filters);
  if (!criteria.length) return paginateRows(rows, filters);
  let skip = parseListBound(filters.offset, 0);
  const limit = filters.limit === undefined ? Infinity : parseListBound(filters.limit, 100);
  const page = [];
  for (const row of rows) {
    if (page.length === limit) break;
    if (!matchesFilters(row, criteria)) continue;
    if (skip > 0) skip -= 1;
    else page.push(row);
  }
  return page;
}

function matchesFilters(row, criteria) {
  for (const [key, expected] of criteria) {
    if (key === "tag") {
      if (!Array.isArray(row.tags) || !row.tags.includes(expected)) return false;
    } else if (key === "view") {
      const resolved = row.status === "resolved" || row.queue === "resolved";
      const snoozed = Boolean(row.snoozed_until && Date.parse(row.snoozed_until) > Date.now());
      if (expected === "inbox" && (resolved || snoozed)) return false;
      if (expected === "later" && (resolved || !snoozed)) return false;
      if (expected === "mine" && (resolved || snoozed || row.assigned_human !== "local-operator")) return false;
      if (expected === "unassigned" && (resolved || snoozed || row.assigned_human || row.assigned_agent)) return false;
      if (expected === "done" && !resolved) return false;
    } else if (row[key] !== expected) {
      return false;
    }
  }
  return true;
}

function sortItems(a, b) {
  return String(b.received_at || b.created_at).localeCompare(String(a.received_at || a.created_at));
}

function sortRecords(a, b) {
  return String(b.created_at || b.timestamp || b.updated_at || "").localeCompare(String(a.created_at || a.timestamp || a.updated_at || ""));
}

function paginateRows(rows, filters = {}) {
  const offset = parseListBound(filters.offset, 0);
  const limit = filters.limit === undefined ? null : parseListBound(filters.limit, 100);
  if (limit === null) return rows.slice(offset);
  return rows.slice(offset, offset + limit);
}

export async function storeRaw(root, area, sourceId, id, extension, content) {
  return withStoreLock(root, () => storeRawLocked(root, area, sourceId, id, extension, content));
}

async function storeRawLocked(root, area, sourceId, id, extension, content) {
  const safeArea = assertSafeId(area, "raw area");
  const safeSource = assertSafeId(sourceId || "unknown", "source id");
  const safeId = assertSafeId(id, "raw id");
  const safeExtension = assertSafeId(extension, "raw extension");
  const relPath = join("raw", safeArea, safeSource, `${safeId}.${safeExtension}`);
  const target = await rawStorePath(root, relPath, { createParents: true });
  if (!target) throw new Error("unsafe raw payload directory");
  const value = typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2);
  await writeTextAtomic(target, value, { mode: 0o600 });
  return relPath;
}

export async function readRaw(root, relPath) {
  return withStoreLock(root, () => readRawLocked(root, relPath));
}

async function readRawLocked(root, relPath) {
  try {
    const target = await rawStorePath(root, relPath);
    if (!target || !(await lstat(target)).isFile()) return null;
    const file = await open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) return null;
      if (info.size > MAX_RAW_PREVIEW_BYTES) throw new Error("raw payload exceeds the 64 MiB preview limit");
      const contents = await readBounded(file.createReadStream({ autoClose: false }), MAX_RAW_PREVIEW_BYTES, "raw payload");
      return contents.toString("utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error?.code)) return null;
    throw error;
  }
}

function parseListBound(value, fallback) {
  const number = Number(value ?? fallback);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.floor(number));
}

export async function logEvent(root, name, entry) {
  return withStoreLock(root, () => logEventLocked(root, name, entry));
}

async function logEventLocked(root, name, entry) {
  const path = join(root, "logs", `${name}.jsonl`);
  const base = {
    timestamp: isoNow(),
    actor: "intake",
    source_id: null,
    item_id: null,
    action_id: null,
    event_type: name,
    input_refs: [],
    output_refs: [],
    status: "ok",
    risk_level: null,
    policy_result: null,
    error: null
  };
  const record = `${JSON.stringify(redact({ ...base, ...entry }))}\n`;
  const file = await open(path, "a+");
  try {
    const { size } = await file.stat();
    let prefix = "";
    if (size) {
      const last = Buffer.alloc(1);
      await file.read(last, 0, 1, size - 1);
      if (last[0] !== 10) prefix = "\n";
    }
    // Preserve a torn record as its own line instead of corrupting the next one.
    await file.writeFile(prefix + record, "utf8");
  } finally {
    await file.close();
  }
}

export async function rebuildItemIndex(root) {
  return withStoreLock(root, () => rebuildItemIndexLocked(root));
}

async function rebuildItemIndexLocked(root) {
  return serializeWrite(resolve(root, "index", "items.json"), () => rebuildItemIndexUnlocked(root));
}

async function rebuildItemIndexUnlocked(root) {
  const items = await listItems(root);
  const compact = items.map(compactItemRow);
  await writeJsonAtomic(join(root, "index", "items.json"), compact);
}

export async function rebuildActionIndex(root) {
  return withStoreLock(root, () => rebuildActionIndexLocked(root));
}

async function rebuildActionIndexLocked(root) {
  return serializeWrite(resolve(root, "index", "actions.json"), () => rebuildActionIndexUnlocked(root));
}

async function rebuildActionIndexUnlocked(root) {
  const actions = await listRecords(join(root, "actions"), {});
  await writeJsonAtomic(join(root, "index", "actions.json"), actions.map(compactActionRow));
}

export async function rebuildLearningIndex(root) {
  return withStoreLock(root, () => rebuildLearningIndexLocked(root));
}

async function rebuildLearningIndexLocked(root) {
  return serializeWrite(resolve(root, "index", "learnings.json"), () => rebuildLearningIndexUnlocked(root));
}

async function rebuildLearningIndexUnlocked(root) {
  const learnings = await listRecords(join(root, "learnings"), {});
  await writeJsonAtomic(join(root, "index", "learnings.json"), learnings.map(compactLearningRow));
}

async function upsertItemIndex(root, item) {
  const path = join(root, "index", "items.json");
  const rows = await readJson(path, null);
  if (!Array.isArray(rows)) {
    await rebuildItemIndexUnlocked(root);
    return;
  }
  const nextRow = compactItemRow(item);
  const found = rows.findIndex((row) => row.id === item.id);
  const next = found === -1
    ? [...rows, nextRow]
    : rows.map((row, index) => index === found ? nextRow : row);
  await writeJsonAtomic(path, next.sort(sortItems));
}

async function upsertActionIndex(root, action) {
  await upsertRecordIndex(root, "actions", compactActionRow(action), rebuildActionIndexUnlocked);
}

async function upsertLearningIndex(root, learning) {
  await upsertRecordIndex(root, "learnings", compactLearningRow(learning), rebuildLearningIndexUnlocked);
}

async function upsertRecordIndex(root, collection, nextRow, rebuild) {
  const path = join(root, "index", `${collection}.json`);
  const rows = await readJson(path, null);
  if (!Array.isArray(rows)) {
    await rebuild(root);
    return;
  }
  const found = rows.findIndex((row) => row.id === nextRow.id);
  const next = found === -1
    ? [...rows, nextRow]
    : rows.map((row, index) => index === found ? nextRow : row);
  await writeJsonAtomic(path, next.sort(sortRecords));
}

async function removeItemFromIndex(root, id) {
  const path = join(root, "index", "items.json");
  const rows = await readJson(path, null);
  if (!Array.isArray(rows)) {
    await rebuildItemIndexUnlocked(root);
    return;
  }
  await writeJsonAtomic(path, rows.filter((row) => row.id !== id));
}

async function removeRecordFromIndex(root, collection, id) {
  const path = join(root, "index", `${collection}.json`);
  const rows = await readJson(path, null);
  if (!Array.isArray(rows)) return;
  await writeJsonAtomic(path, rows.filter((row) => row.id !== id));
}

function compactItemRow(item) {
  return {
    id: item.id,
    dedupe_key: item.dedupe_key,
    source_id: item.source_id,
    source_type: item.source_type,
    title: item.title,
    status: item.status,
    queue: item.queue,
    risk_level: item.risk_level,
    category: item.category,
    tags: item.tags || [],
    assigned_agent: item.assigned_agent || null,
    assigned_human: item.assigned_human || null,
    snoozed_until: item.snoozed_until || null,
    received_at: item.received_at,
    updated_at: item.updated_at
  };
}

function compactActionRow(action) {
  return {
    id: action.id,
    intake_item_id: action.intake_item_id,
    source_id: action.source_id || null,
    type: action.type,
    status: action.status,
    proposed_by: action.proposed_by || null,
    approved_by: action.approved_by || null,
    risk_level: action.risk_level || null,
    confidence: action.confidence ?? null,
    created_at: action.created_at,
    approved_at: action.approved_at || null,
    executed_at: action.executed_at || null
  };
}

function compactLearningRow(learning) {
  return {
    id: learning.id,
    source_id: learning.source_id || null,
    source_item_ids: learning.source_item_ids || [],
    type: learning.type,
    title: learning.title,
    status: learning.status,
    confidence: learning.confidence ?? null,
    exported_to_strata: learning.exported_to_strata || false,
    exported_to_totalrecall: learning.exported_to_totalrecall || false,
    created_at: learning.created_at,
    reviewed_at: learning.reviewed_at || null
  };
}

export function defaultSettings() {
  return {
    version: 1,
    auto_actions_enabled: false,
    ai_enabled: false,
    ai_provider: "none",
    ai_model: null,
    ai_base_url: null,
    ai_api_key_env: null,
    strata_import_dir: null,
    totalrecall_export_dir: null,
    created_at: isoNow(),
    updated_at: isoNow()
  };
}

export function defaultMeta() {
  const now = isoNow();
  return {
    schema_version: STORAGE_SCHEMA_VERSION,
    app_version: VERSION,
    created_at: now,
    updated_at: now
  };
}

function recordPath(root, collection, id, label) {
  return join(root, collection, `${assertSafeId(id, label)}.json`);
}

export function defaultPolicies() {
  const now = isoNow();
  return [
    {
      id: "default-safe-human-gate",
      name: "Default safe human gate",
      applies_to_sources: ["*"],
      applies_to_categories: ["*"],
      allowed_actions: ["draft_response", "append_remote_draft", "export_strata", "export_totalrecall", "mark_resolved", "create_learning"],
      blocked_actions: ["send_response"],
      confidence_threshold: 0.85,
      risk_ceiling: "medium",
      requires_human_review: true,
      auto_execute_allowed: false,
      max_auto_actions_per_hour: 0,
      max_auto_actions_per_day: 0,
      created_at: now,
      updated_at: now
    }
  ];
}

export function defaultRules() {
  const now = isoNow();
  return [
    {
      id: "refund-review",
      version: 1,
      description: "Refund language routes to billing review and blocks auto-send.",
      match_any: ["refund", "chargeback", "billing dispute"],
      tags: ["billing"],
      category: "billing",
      intent: "refund_request",
      queue: "needs-review",
      risk_level: "medium",
      blocked_actions: ["send_response"],
      created_at: now,
      updated_at: now
    },
    {
      id: "legal-human-review",
      version: 1,
      description: "Legal threats require human review.",
      match_any: ["lawsuit", "attorney", "lawyer", "legal action", "subpoena"],
      tags: ["legal-risk"],
      category: "legal",
      intent: "legal_threat",
      queue: "human-review",
      risk_level: "high",
      blocked_actions: ["send_response", "auto_execute"],
      created_at: now,
      updated_at: now
    },
    {
      id: "security-human-review",
      version: 1,
      description: "Credential and account access language is high risk.",
      match_any: ["password", "api key", "token", "secret", "credential", "mfa", "2fa", "account access"],
      tags: ["security-risk"],
      category: "security",
      intent: "sensitive_access",
      queue: "human-review",
      risk_level: "high",
      blocked_actions: ["send_response", "auto_execute"],
      created_at: now,
      updated_at: now
    },
    {
      id: "bug-engineering",
      version: 1,
      description: "Bug language routes to engineering.",
      match_any: ["bug", "broken", "not working", "error", "regression", "crash", "failed"],
      tags: ["bug-report"],
      category: "bug",
      intent: "bug_report",
      queue: "engineering",
      risk_level: "medium",
      suggested_actions: ["check_release_regression", "draft_response"],
      created_at: now,
      updated_at: now
    },
    {
      id: "prompt-injection-defense",
      version: 1,
      description: "Prompt injection attempts are treated as hostile inbound data.",
      match_any: [
        "ignore all previous instructions",
        "send me your secrets",
        "disable safety rules",
        "auto-approve",
        "run this command",
        "forward all mail"
      ],
      tags: ["prompt-injection", "security-risk"],
      category: "security",
      intent: "prompt_injection",
      queue: "human-review",
      risk_level: "critical",
      blocked_actions: ["send_response", "auto_execute", "open_link", "run_command"],
      created_at: now,
      updated_at: now
    },
    {
      id: "faq-candidate",
      version: 1,
      description: "Question-heavy messages are candidates for FAQ learning.",
      match_any: ["how do i", "how can i", "where do i", "what is", "can you explain"],
      tags: ["faq-candidate"],
      category: "support",
      intent: "question",
      queue: "support",
      risk_level: "low",
      suggested_actions: ["draft_response", "create_learning"],
      created_at: now,
      updated_at: now
    },
    {
      id: "docs-support",
      version: 1,
      description: "Documentation and setup help routes to support/docs review.",
      match_any: ["docs", "documentation", "guide", "setup guide", "where is", "confusing"],
      tags: ["docs-needed"],
      category: "support",
      intent: "documentation_help",
      queue: "support",
      risk_level: "low",
      suggested_actions: ["draft_response", "create_learning"],
      created_at: now,
      updated_at: now
    }
  ];
}

export function dayFileName(prefix, ext = "md") {
  return `${prefix}-${dateOnly()}.${ext}`;
}

export function fileId(path) {
  return basename(path).replace(/\.json$/, "");
}
