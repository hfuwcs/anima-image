let editingState = null;
let activeGalleryNav = [];
let fieldSeq = 0;

let workflowsCache = {
  default_t2i_id: "anima_t2i",
  workflows: {},
  list: [],
};

let jobsState = {
  jobs: [],
  active_count: 0,
  queued_count: 0,
  sseConnected: false,
};

let minimizedModal = null;

export function getEditingState() {
  return editingState;
}

export function setEditingState(next) {
  editingState = next;
}

export function getActiveGalleryNav() {
  return activeGalleryNav;
}

export function setActiveGalleryNav(list) {
  activeGalleryNav = Array.isArray(list) ? list : [];
}

export function nextFieldId(prefix = "anima-field") {
  return `${prefix}-${++fieldSeq}`;
}

export function getWorkflowsCache() {
  return workflowsCache;
}

export function setWorkflowsCache(cache) {
  if (!cache || typeof cache !== "object") {
    workflowsCache = {
      default_t2i_id: "anima_t2i",
      workflows: {},
      list: [],
    };
    return workflowsCache;
  }
  const list = Array.isArray(cache.list)
    ? cache.list
    : cache.workflows && typeof cache.workflows === "object"
      ? Object.values(cache.workflows)
      : [];
  const workflows =
    cache.workflows &&
    typeof cache.workflows === "object" &&
    !Array.isArray(cache.workflows)
      ? { ...cache.workflows }
      : Object.fromEntries(list.filter((w) => w?.id).map((w) => [w.id, w]));
  workflowsCache = {
    default_t2i_id: cache.default_t2i_id || "anima_t2i",
    workflows,
    list,
  };
  return workflowsCache;
}

export function getJobsState() {
  return jobsState;
}

export function setJobsState(next) {
  if (!next || typeof next !== "object") return jobsState;
  const jobs = Array.isArray(next.jobs) ? next.jobs : jobsState.jobs;
  jobsState = {
    jobs,
    active_count: Number.isFinite(Number(next.active_count))
      ? Number(next.active_count)
      : jobs.filter((j) => j?.status === "running").length,
    queued_count: Number.isFinite(Number(next.queued_count))
      ? Number(next.queued_count)
      : jobs.filter((j) => j?.status === "queued").length,
    sseConnected:
      typeof next.sseConnected === "boolean"
        ? next.sseConnected
        : jobsState.sseConnected,
  };
  return jobsState;
}

export function getMinimizedModal() {
  return minimizedModal;
}

export function setMinimizedModal(info) {
  minimizedModal = info || null;
}

const sceneDraftsByMes = new Map();

export function getSavedSceneDrafts(chatId, mesId) {
  const key = `${chatId || ""}:${mesId}`;
  return sceneDraftsByMes.get(key) || null;
}

export function setSavedSceneDrafts(chatId, mesId, drafts) {
  const key = `${chatId || ""}:${mesId}`;
  if (!drafts) {
    sceneDraftsByMes.delete(key);
    return;
  }
  sceneDraftsByMes.set(key, drafts);
}

export function clearSavedSceneDrafts(chatId, mesId) {
  sceneDraftsByMes.delete(`${chatId || ""}:${mesId}`);
}

