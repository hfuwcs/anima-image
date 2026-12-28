import { BUILTIN_WORKFLOW_FALLBACKS } from "./constants.js";
import { apiFetch } from "./context.js";
import { getWorkflowsCache, setWorkflowsCache } from "./state.js";

function normalizeFallbackCache() {
  const list = BUILTIN_WORKFLOW_FALLBACKS.map((w) => ({ ...w }));
  const workflows = Object.fromEntries(list.map((w) => [w.id, w]));
  return {
    default_t2i_id: "anima_t2i",
    workflows,
    list,
  };
}

function normalizeServerCache(data) {
  let list = [];
  if (Array.isArray(data?.workflows)) {
    list = data.workflows;
  } else if (Array.isArray(data?.list)) {
    list = data.list;
  } else if (data?.workflows && typeof data.workflows === "object") {
    list = Object.values(data.workflows);
  }
  if (list.length === 0) {
    return normalizeFallbackCache();
  }
  const workflows =
    data?.workflows &&
    typeof data.workflows === "object" &&
    !Array.isArray(data.workflows)
      ? { ...data.workflows }
      : Object.fromEntries(list.filter((w) => w?.id).map((w) => [w.id, w]));
  return {
    default_t2i_id: data?.default_t2i_id || "anima_t2i",
    workflows,
    list,
  };
}

function getEffectiveCache() {
  const cache = getWorkflowsCache();
  if (Array.isArray(cache?.list) && cache.list.length > 0) {
    return cache;
  }
  return normalizeFallbackCache();
}

export async function refreshWorkflows() {
  try {
    const data = await apiFetch("/workflows");
    return setWorkflowsCache(normalizeServerCache(data));
  } catch (err) {
    console.warn(
      "[anima-image] refreshWorkflows failed, using built-in fallbacks:",
      err?.message || err,
    );
    return setWorkflowsCache(normalizeFallbackCache());
  }
}

export function getWorkflowList() {
  return [...getEffectiveCache().list];
}

export function getEnabledWorkflows() {
  return getWorkflowList().filter((w) => w && w.enabled !== false);
}

export function getWorkflowById(id) {
  if (!id) return null;
  const cache = getEffectiveCache();
  return (
    cache.workflows?.[id] ||
    BUILTIN_WORKFLOW_FALLBACKS.find((w) => w.id === id) ||
    null
  );
}

export function getDefaultWorkflowId() {
  return getEffectiveCache().default_t2i_id || "anima_t2i";
}

export async function createWorkflow(body) {
  const res = await apiFetch("/workflows", { method: "POST", json: body });
  await refreshWorkflows();
  return res;
}

export async function updateWorkflow(id, body) {
  const res = await apiFetch(`/workflows/${encodeURIComponent(id)}`, {
    method: "PUT",
    json: body,
  });
  await refreshWorkflows();
  return res;
}

export async function deleteWorkflow(id) {
  const res = await apiFetch(`/workflows/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  await refreshWorkflows();
  return res;
}

export async function uploadWorkflowFile(id, workflowJson) {
  const res = await apiFetch(`/workflows/${encodeURIComponent(id)}/upload`, {
    method: "POST",
    json:
      workflowJson && typeof workflowJson === "object"
        ? workflowJson
        : { workflow: workflowJson },
  });
  await refreshWorkflows();
  return res;
}

export async function validateWorkflow(id) {
  return apiFetch(`/workflows/${encodeURIComponent(id)}/validate`, {
    method: "POST",
  });
}
