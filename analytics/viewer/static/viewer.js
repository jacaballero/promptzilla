import { createComparisonView } from "./compare-view.js";
import { attachSvgDownload, mountGraph } from "./graph-view.js";
import { parseResultPayload, renderActivities, renderSummary, renderTransitions, resultStatus, validateActivities } from "./results-view.js";

const byId = id => document.getElementById(id);
const form = byId("filters-form");
const groupList = byId("groups-list");
const groupSearch = byId("group-search");
const compare = byId("compare-groups");
const granularity = byId("granularity");
const generate = byId("generate-button");
const cancel = byId("cancel-button");
const graphContainer = byId("dfg-canvas");
const graphDialog = byId("graph-dialog");
const resultPanel = byId("results");
const graphControls = byId("graph-controls");
const expand = byId("fullscreen-graph");
const activityDialog = byId("activity-filter");
const activityOptions = byId("activity-filter-options");
const applyActivities = byId("apply-activity-filter");
const clearActivities = byId("clear-activity-filter");
const comparison = createComparisonView(byId("comparison-view"));
const tabs = Array.from(byId("result-tabs").querySelectorAll('[role="tab"]'));
const selectedGroups = () => Array.from(groupList.querySelectorAll("input:checked"), input => input.value);
const number = new Intl.NumberFormat("en");
const initialSummary = byId("result-summary").textContent;
const groupLabels = new Map();
let exclusions = new Map();
let activityController;
let queryController;
let graph;
let releaseDownload;
let transitions;

function showState(state, title, description, announcement = description) {
  const placeholder = byId("result-placeholder");
  placeholder.hidden = false;
  placeholder.dataset.state = state;
  byId("state-title").textContent = title;
  byId("state-description").textContent = description;
  byId("empty-adjust-filters").hidden = state !== "empty";
  showFeedback(announcement, state);
}

function showFeedback(message, state = "ready") {
  const feedback = byId("feedback");
  feedback.classList.toggle("is-error", state === "error");
  feedback.classList.toggle("is-loading", state === "loading");
  feedback.setAttribute("role", state === "error" ? "alert" : "status");
  feedback.textContent = message;
}

function busy(value) {
  const transferFocus = document.activeElement === (value ? generate : cancel);
  byId("graph-viewport").setAttribute("aria-busy", String(value));
  generate.disabled = value;
  cancel.hidden = !value;
  if (transferFocus) (value ? cancel : generate).focus({ preventScroll: true });
}

function chooseTab(index, focus = false) {
  tabs.forEach((tab, position) => {
    const active = position === index;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    byId(tab.getAttribute("aria-controls")).hidden = !active;
  });
  if (focus) tabs[index].focus();
  if (!index) graph?.resize();
}

function clearResult() {
  if (graphDialog.open) graphDialog.close();
  graph?.destroy();
  graph = null;
  releaseDownload?.();
  releaseDownload = null;
  transitions?.destroy();
  transitions = null;
  comparison.clear();
  byId("activities-tab-panel").replaceChildren();
  byId("result-statistics").hidden = true;
  byId("result-tabs").hidden = true;
  byId("normal-result-views").hidden = false;
  graphControls.hidden = true;
  graphContainer.hidden = true;
  chooseTab(0);
}

function invalidate(title = "Filters changed", description = "Generate a graph to see this selection.") {
  queryController?.abort();
  queryController = null;
  busy(false);
  clearResult();
  byId("result-summary").textContent = initialSummary;
  showState("idle", title, description);
}

tabs.forEach((tab, index) => {
  tab.addEventListener("click", () => chooseTab(index));
  tab.addEventListener("keydown", event => {
    const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    chooseTab(next, true);
  });
});

expand.addEventListener("click", () => {
  if (graphDialog.open) {
    graphDialog.close();
    return;
  }
  graphDialog.append(resultPanel);
  resultPanel.querySelector(".result-header").append(expand);
  graphDialog.showModal();
  expand.setAttribute("aria-expanded", "true");
  byId("fullscreen-label").textContent = "Close view";
  expand.focus();
  graph?.resize();
});
graphDialog.addEventListener("close", () => {
  if (graphDialog.open) return;
  graphDialog.before(resultPanel);
  graphControls.append(expand);
  expand.setAttribute("aria-expanded", "false");
  byId("fullscreen-label").textContent = "Expand view";
  if (!graphControls.hidden) (tabs.find(tab => tab.tabIndex === 0) === tabs[0] ? expand : tabs.find(tab => tab.tabIndex === 0)).focus();
  graph?.resize();
});
byId("zoom-in").addEventListener("click", () => graph?.scale(1.35));
byId("zoom-out").addEventListener("click", () => graph?.scale(1 / 1.35));
byId("zoom-fit").addEventListener("click", () => graph?.fit());
byId("zoom-actual").addEventListener("click", () => graph?.setZoom(1));

function searchKey(value) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function searchGroups() {
  const match = searchKey(groupSearch.value);
  let visible = 0;
  let hiddenSelected = 0;
  for (const option of groupList.children) {
    option.hidden = !option.dataset.searchText.includes(match);
    if (!option.hidden) visible += 1;
    else if (option.querySelector("input").checked) hiddenSelected += 1;
  }
  byId("group-search-status").textContent = match && groupList.children.length
    ? `${visible} matching groups. ${hiddenSelected ? `${hiddenSelected} selected outside this search.` : ""}` : "";
}

function updateGroups() {
  const count = selectedGroups().length;
  byId("clear-groups").disabled = !count;
  const invalidCompare = compare.checked && (count < 2 || count > 8);
  compare.setCustomValidity(invalidCompare ? "Select 2 to 8 groups to compare." : "");
  byId("compare-hint").textContent = invalidCompare ? compare.validationMessage : compare.checked
    ? "Each group uses the same dates, granularity and filters." : "Selected groups are combined in one graph.";
  const message = byId("groups-message");
  if (!message.classList.contains("is-error") && groupList.getAttribute("aria-busy") !== "true") {
    message.textContent = count ? `${count} selected.` : groupList.children.length ? "All groups." : "No groups recorded yet.";
  }
  searchGroups();
}

function checkbox(value, label) {
  const option = document.createElement("label");
  option.className = "group-option";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.value = value;
  const text = document.createElement("span");
  text.textContent = label;
  option.append(input, text);
  return option;
}

async function loadGroups() {
  const message = byId("groups-message");
  const retry = byId("retry-groups");
  message.classList.remove("is-error");
  message.textContent = "Loading groups…";
  retry.hidden = true;
  groupList.setAttribute("aria-busy", "true");
  try {
    const data = await fetchJson("/api/groups", { signal: AbortSignal.timeout(30000) });
    if (!Array.isArray(data.groups)) throw new Error("The group catalogue is unavailable.");
    const selected = new Set(selectedGroups());
    groupLabels.clear();
    for (const group of data.groups) {
      if (typeof group?.id !== "string" || typeof group.label !== "string") throw new Error("Invalid group catalogue.");
      const sets = Array.isArray(group.sets) ? group.sets.join(", ") : "";
      groupLabels.set(group.id, sets ? `${group.label} · ${sets}` : group.label);
    }
    groupList.replaceChildren(...Array.from(groupLabels, ([id, label]) => {
      const option = checkbox(id, label);
      option.querySelector("input").checked = selected.has(id);
      option.dataset.searchText = searchKey(`${label} ${id}`);
      return option;
    }));
    groupSearch.closest(".group-search").hidden = !groupLabels.size;
    if (selected.size !== selectedGroups().length) invalidate();
  } catch (error) {
    message.classList.add("is-error");
    message.textContent = friendlyError(error);
    retry.hidden = false;
  } finally {
    groupList.setAttribute("aria-busy", "false");
    updateGroups();
  }
}

function readDate(input) {
  if (!input.value) return null;
  const date = new Date(input.value);
  const parts = input.value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  const actual = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()];
  if (!parts || actual.some((value, index) => value !== Number(parts[index + 1] || 0))) {
    input.setCustomValidity("Enter a valid date and time in your browser’s time zone.");
    return null;
  }
  return date;
}

function filters() {
  updateGroups();
  const start = byId("start-date");
  const end = byId("end-date");
  const threshold = byId("threshold");
  [start, end, threshold].forEach(input => input.setCustomValidity(""));
  const from = readDate(start);
  const to = readDate(end);
  if (from && to && from >= to) end.setCustomValidity("The end date must be after the start date.");
  if (!Number.isSafeInteger(threshold.valueAsNumber) || threshold.valueAsNumber < 1) {
    threshold.setCustomValidity("Enter a whole number of at least 1.");
  }
  if (!form.reportValidity()) return null;
  return { groups: selectedGroups(), start: from?.toISOString() ?? null, end: to?.toISOString() ?? null,
    threshold: threshold.valueAsNumber, granularity: granularity.value, language: "en",
    exclude_activities: [...exclusions.keys()] };
}

async function fetchJson(url, { signal, body } = {}) {
  const response = await fetch(url, {
    signal, cache: "no-store", credentials: "same-origin",
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  });
  if (response.status === 502) throw new Error("The viewer could not read the LRS. Try again when it is available.");
  if (response.status === 503) throw new Error("The viewer could not prepare the SVG export. Try a smaller selection.");
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(response.status === 422 && typeof data?.detail === "string" ? data.detail : `The request failed (HTTP ${response.status}).`);
  }
  return response.json();
}

function friendlyError(error) {
  if (error.name === "TimeoutError") return "The request timed out. Narrow the selection and try again.";
  if (error instanceof TypeError) return "Could not reach the viewer. Check that the service is running.";
  return error.message;
}

function updateExclusions() {
  byId("activity-filter-summary").textContent = exclusions.size
    ? `${number.format(exclusions.size)} activities excluded.` : "All activities included.";
}

byId("open-activity-filter").addEventListener("click", async () => {
  const body = filters();
  if (!body) return;
  const status = byId("activity-filter-status");
  const controller = new AbortController();
  activityController = controller;
  applyActivities.disabled = true;
  clearActivities.disabled = true;
  activityOptions.replaceChildren();
  status.textContent = "Loading activities from the selected log…";
  activityDialog.returnValue = "cancel";
  activityDialog.showModal();
  try {
    const data = await fetchJson("/api/dfg?format=activities", {
      body, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
    });
    if (activityController !== controller || !activityDialog.open) return;
    const items = new Map(validateActivities(data.activities).map(item => [item.id, item]));
    for (const [id, label] of exclusions) {
      if (!items.has(id)) items.set(id, { id, label, frequency: 0 });
    }
    const fragment = document.createDocumentFragment();
    for (const item of items.values()) {
      const row = checkbox(item.id, `${item.label} (${number.format(item.frequency)})`);
      const input = row.querySelector("input");
      input.checked = exclusions.has(item.id);
      input.dataset.label = item.label;
      fragment.append(row);
    }
    activityOptions.append(fragment);
    status.textContent = items.size ? "Select the activities to exclude." : "No activities found for these filters.";
    applyActivities.disabled = !items.size;
    clearActivities.disabled = !items.size;
  } catch (error) {
    if (activityController === controller && activityDialog.open) status.textContent = friendlyError(error);
  }
});

clearActivities.addEventListener("click", () => {
  activityOptions.querySelectorAll("input:checked").forEach(input => { input.checked = false; });
  applyActivities.disabled = false;
  byId("activity-filter-status").textContent = "Select the activities to exclude.";
});
activityOptions.addEventListener("change", () => {
  applyActivities.disabled = activityOptions.querySelectorAll("input:checked").length > 4000;
  byId("activity-filter-status").textContent = applyActivities.disabled
    ? "Select no more than 4,000 activities." : "Select the activities to exclude.";
});
activityDialog.addEventListener("close", () => {
  if (activityDialog.open) return;
  activityController?.abort();
  activityController = null;
  if (activityDialog.returnValue !== "apply") return;
  exclusions = new Map(Array.from(activityOptions.querySelectorAll("input:checked"), input => [input.value, input.dataset.label]));
  updateExclusions();
  form.requestSubmit();
});

async function generateGraph(event) {
  event.preventDefault();
  const body = filters();
  if (!body) return;
  const comparing = compare.checked;
  invalidate();
  const controller = new AbortController();
  queryController = controller;
  busy(true);
  const groups = body.groups.map(group => groupLabels.get(group) || group).join(", ") || "All groups";
  const scope = [groups, body.granularity === "fine" ? "Fine" : "Coarse", `Minimum frequency ${body.threshold}`];
  const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
  if (body.start) scope.push(`From ${dateFormat.format(new Date(body.start))}`);
  if (body.end) scope.push(`Until ${dateFormat.format(new Date(body.end))}`);
  if (exclusions.size) scope.push(`${number.format(exclusions.size)} activities excluded`);
  byId("result-summary").textContent = scope.join(" · ");
  showState("loading", "Generating the graph…", "Counting activities and transitions in selected sessions.");
  if (matchMedia("(max-width: 800px)").matches && byId("graph-viewport").getBoundingClientRect().top > innerHeight) {
    form.querySelector(".form-actions").scrollIntoView({ block: "start" });
  }
  try {
    const payload = await fetchJson(`/api/dfg?format=graph${comparing ? "&compare=true" : ""}`, {
      body, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90000)])
    });
    if (queryController !== controller) return;
    const results = parseResultPayload(payload);
    if (comparing) {
      byId("normal-result-views").hidden = true;
      comparison.render(results, body.groups, groupLabels);
      showFeedback("Comparison ready. Coverage is calculated separately for each group.");
      return;
    }
    if (results.length !== 1 || results[0].group !== null) throw new Error("Expected a single combined graph.");
    const result = results[0];
    const status = resultStatus(result);
    const statistics = byId("result-statistics");
    renderSummary(statistics, result.summary);
    statistics.hidden = false;
    if (!result.summary.cases) {
      showState("empty", status.title, status.description, status.announcement);
      return;
    }
    transitions = renderTransitions(byId("transitions-tab-panel"), result.transitions, result.summary);
    renderActivities(byId("activities-tab-panel"), result.activities);
    graphContainer.hidden = false;
    byId("result-placeholder").hidden = true;
    byId("result-tabs").hidden = false;
    graphControls.hidden = false;
    expand.hidden = false;
    graph = mountGraph(graphContainer, result.graph, level => {
      byId("zoom-level").textContent = `${number.format(Math.round(level * 1000) / 10)} %`;
    });
    releaseDownload = attachSvgDownload(byId("download-svg"), result.svg);
    showFeedback(status.announcement);
  } catch (error) {
    if (queryController !== controller) return;
    clearResult();
    showState("error", "Could not generate the graph", friendlyError(error));
  } finally {
    if (queryController === controller) {
      queryController = null;
      busy(false);
    }
  }
}

form.addEventListener("submit", generateGraph);
form.addEventListener("input", event => {
  if (event.target === groupSearch) {
    searchGroups();
    return;
  }
  if (event.target === granularity) {
    exclusions.clear();
    updateExclusions();
  }
  event.target.setCustomValidity?.("");
  updateGroups();
  invalidate();
});
groupSearch.addEventListener("keydown", event => { if (event.key === "Enter") event.preventDefault(); });
byId("clear-groups").addEventListener("click", () => {
  groupList.querySelectorAll("input:checked").forEach(input => { input.checked = false; });
  updateGroups();
  invalidate();
});
byId("reset-filters").addEventListener("click", () => {
  form.reset();
  exclusions.clear();
  updateGroups();
  updateExclusions();
  invalidate("Filters reset");
});
cancel.addEventListener("click", () => invalidate("Query cancelled", "Adjust filters or generate the graph again."));
byId("retry-groups").addEventListener("click", loadGroups);
byId("timezone-label").textContent = `Browser time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone || "local time"}.`;
updateGroups();
loadGroups();
