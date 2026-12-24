import { formatNumber, getLanguage, t } from "./viewer-language.js";

const summaryKeys = ["cases", "events", "activities", "total_transitions", "visible_transitions"];

export function validateSummary(summary) {
  if (!summary || !summaryKeys.every(key => Number.isSafeInteger(summary[key]) && summary[key] >= 0) || summary.visible_transitions > summary.total_transitions) {
    throw new Error("The server returned an invalid session summary.");
  }
  return Object.fromEntries(summaryKeys.map(key => [key, summary[key]]));
}

export function parseResultPayload(payload) {
  if (!payload || !Array.isArray(payload.results) || !payload.results.length) throw new Error("The server did not return the expected results.");
  return payload.results.map(result => {
    if (!result || (result.group !== null && typeof result.group !== "string")) throw new Error("The server returned an invalid group.");
    const summary = validateSummary(result.summary);
    if (summary.cases === 0 ? result.svg !== null : typeof result.svg !== "string" || !result.svg.trim()) throw new Error("The server did not return the expected SVG.");
    const activities = validateActivities(result.activities);
    if (activities.length !== summary.activities || activities.reduce((n, activity) => n + activity.frequency, 0) !== summary.events) {
      throw new Error("Activity frequencies do not match the session summary.");
    }
    const graph = result.graph;
    if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.edges)) throw new Error("The graph payload is missing.");
    return { group: result.group, summary, svg: result.svg, graph, activities,
      transitions: validateTransitions(result.transitions, summary) };
  });
}

export function validateActivities(activities) {
  if (!Array.isArray(activities) || !activities.every(item => item && /^[0-9a-f]{64}$/.test(item.id)
      && typeof item.label === "string" && Number.isSafeInteger(item.frequency) && item.frequency > 0)) {
    throw new Error("The server returned an invalid activity list.");
  }
  return activities;
}

export function renderActivities(container, activities) {
  const table = document.createElement("table");
  table.className = "transition-table";
  const caption = table.createCaption();
  caption.textContent = t("Activity frequencies in the filtered log");
  const header = table.createTHead().insertRow();
  for (const label of ["Activity", "Occurrences"]) {
    const column = document.createElement("th");
    column.scope = "col";
    column.textContent = t(label);
    header.append(column);
  }
  const body = table.createTBody();
  for (const activity of activities) {
    const row = body.insertRow();
    row.insertCell().textContent = activity.label;
    row.insertCell().textContent = formatNumber(activity.frequency);
  }
  const scroller = document.createElement("div");
  scroller.className = "transition-table-scroll";
  scroller.tabIndex = 0;
  scroller.setAttribute("role", "region");
  scroller.setAttribute("aria-label", caption.textContent);
  scroller.append(table);
  container.replaceChildren(scroller);
}

const transitionViews = new WeakMap();
const coverageFormat = Object.fromEntries(["en", "es"].map(language =>
  [language, new Intl.NumberFormat(language, { maximumFractionDigits: 2 })]));

function formatCoverage(cases, totalCases) {
  return coverageFormat[getLanguage()].format(cases / totalCases * 100);
}

export function validateTransitions(transitions, summary) {
  const counts = validateSummary(summary);
  if (!Array.isArray(transitions) || transitions.length !== counts.visible_transitions) throw new Error("The transition list does not match the summary.");
  const transitionCollator = new Intl.Collator(getLanguage(), { numeric: true, sensitivity: "variant" });
  return transitions.map(row => {
    if (!row || typeof row.source !== "string" || !row.source || typeof row.target !== "string" || !row.target || !Number.isSafeInteger(row.frequency) || row.frequency < 1 || !Number.isSafeInteger(row.cases) || row.cases < 1 || row.cases > counts.cases || row.cases > row.frequency) throw new Error("The server returned an invalid transition.");
    return { source: row.source, target: row.target, frequency: row.frequency, cases: row.cases };
  }).sort((a, b) => b.frequency - a.frequency || transitionCollator.compare(a.source, b.source) || transitionCollator.compare(a.target, b.target));
}

function csvCell(value) {
  let text = String(value);
  // Las comillas por sí solas no impiden que una hoja de cálculo ejecute fórmulas.
  if (/^[\s\uFEFF]*[=+@-]/u.test(text) || /^[\t\r\n]/u.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function createCsvBlob(transitions, summary, { groupLabel = null, showCoverage = false } = {}) {
  const counts = validateSummary(summary);
  const rows = validateTransitions(transitions, counts);
  const headers = ["Source", "Target", "Frequency"];
  if (showCoverage) headers.push("Sessions", "Total sessions", "Coverage (%)");
  if (groupLabel !== null) headers.unshift("Group");
  const records = rows.map(row => {
    const record = [row.source, row.target, row.frequency];
    if (showCoverage) record.push(row.cases, counts.cases, formatCoverage(row.cases, counts.cases));
    if (groupLabel !== null) record.unshift(String(groupLabel));
    return record;
  });
  const text = "\uFEFF" + [headers.map(label => t(label)), ...records].map(record => record.map(csvCell).join(";")).join("\r\n") + "\r\n";
  return new Blob([text], { type: "text/csv;charset=utf-8" });
}

export function renderTransitions(container, transitions, summary, { groupLabel = null, showCoverage = false, csvFilename = "promptzilla-transitions.csv", downloadTarget = null } = {}) {
  const counts = validateSummary(summary);
  const rows = validateTransitions(transitions, counts);
  transitionViews.get(container)?.destroy();
  const root = document.createElement("section");
  root.className = "transition-details";
  const caption = t("Visible transitions") + (groupLabel === null ? "" : ` · ${groupLabel}`);
  root.setAttribute("aria-label", caption);
  let csvUrl = null;
  let csvLink = null;
  let destroyed = false;
  const handle = {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (csvUrl) URL.revokeObjectURL(csvUrl);
      csvUrl = null;
      csvLink?.remove();
      root.remove();
      if (transitionViews.get(container) === handle) transitionViews.delete(container);
    }
  };
  if (!rows.length) {
    const empty = document.createElement("p");
    empty.className = "transition-empty";
    empty.textContent = resultStatus({ summary: counts }).title;
    root.append(empty);
  } else {
    csvLink = document.createElement("a");
    csvLink.className = downloadTarget ? "text-button transition-csv" : "secondary-button transition-csv";
    const toolbar = downloadTarget || document.createElement("div");
    if (!downloadTarget) {
      toolbar.className = "transition-toolbar";
      root.append(toolbar);
    }
    csvLink.textContent = t("Download CSV");
    csvLink.download = String(csvFilename).replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_").slice(0, 180) || "promptzilla-transitions.csv";
    toolbar.append(csvLink);
    const help = document.createElement("p");
    help.className = "transition-help";
    help.textContent = t(showCoverage ? "Occurrences count every transition. Coverage counts the sessions that contain it." : "The table and CSV include transitions that meet the minimum frequency.");
    const scroller = document.createElement("div");
    scroller.className = "transition-table-scroll";
    scroller.tabIndex = 0;
    scroller.setAttribute("role", "region");
    scroller.setAttribute("aria-label", t("Scrollable table: {caption}", { caption }));
    const table = document.createElement("table");
    table.className = "transition-table";
    const tableCaption = document.createElement("caption");
    tableCaption.textContent = caption;
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    ["Source", "Target", showCoverage ? "Occurrences" : "Frequency", ...(showCoverage ? ["% of sessions"] : [])].forEach((label, index) => {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = t(label);
      if (index >= 2) cell.className = "transition-number";
      if (index === 2) cell.setAttribute("aria-sort", "descending");
      if (index === 3) cell.classList.add("transition-coverage");
      headRow.append(cell);
    });
    head.append(headRow);
    const body = document.createElement("tbody");
    rows.forEach(row => {
      const tr = document.createElement("tr");
      const values = [row.source, row.target, formatNumber(row.frequency)];
      if (showCoverage) values.push(formatCoverage(row.cases, counts.cases) + " %");
      values.forEach((value, index) => {
        const cell = document.createElement("td");
        cell.textContent = value;
        if (index >= 2) cell.className = "transition-number";
        if (index === 3) {
          cell.classList.add("transition-coverage");
          const detail = document.createElement("small");
          detail.textContent = t("{count} of {total}", { count: formatNumber(row.cases), total: formatNumber(counts.cases) });
          cell.append(detail);
        }
        tr.append(cell);
      });
      body.append(tr);
    });
    table.append(tableCaption, head, body);
    scroller.append(table);
    root.append(help, scroller);
    csvLink.title = t("UTF-8 CSV with semicolon separators");
    csvUrl = URL.createObjectURL(createCsvBlob(rows, counts, { groupLabel, showCoverage }));
    csvLink.href = csvUrl;
  }
  container.replaceChildren(root);
  transitionViews.set(container, handle);
  return handle;
}

export function describeSummary(summary) {
  const counts = validateSummary(summary);
  return t("Sessions: {cases}. Events: {events}. Visible transitions: {visible} of {total}.", {
    cases: formatNumber(counts.cases), events: formatNumber(counts.events),
    visible: formatNumber(counts.visible_transitions), total: formatNumber(counts.total_transitions)
  });
}

export function resultStatus(result) {
  const summary = validateSummary(result.summary);
  if (!summary.cases) return { kind: "empty", title: t("No sessions with retained events"), description: t("Adjust the dates, groups or excluded activities."), announcement: t("Query returned no sessions.") };
  if (!summary.total_transitions) return { kind: "isolated", title: t("No consecutive activities"), description: t("Each retained session contains a single activity."), announcement: `${t("There are no consecutive activities.")} ${describeSummary(summary)}` };
  if (!summary.visible_transitions) {
    const title = t("The threshold hides all activity transitions");
    return { kind: "filtered", title, description: t("Lower the minimum frequency to see activity transitions."), announcement: `${title}. ${describeSummary(summary)}` };
  }
  const title = t("Graph ready");
  return { kind: "ready", title, description: t("Edge labels show occurrence counts."), announcement: `${title}. ${describeSummary(summary)}` };
}

export function renderSummary(container, summary, { groupLabel = null, includeActivities = true } = {}) {
  const counts = validateSummary(summary);
  const fragment = document.createDocumentFragment();
  if (groupLabel !== null) {
    const context = document.createElement("p");
    context.className = "result-group-label";
    context.textContent = String(groupLabel);
    fragment.append(context);
  }
  const list = document.createElement("dl");
  list.className = "result-statistics";
  list.setAttribute("aria-label", groupLabel === null ? t("Selected sessions summary") : t("Summary for {group}", { group: groupLabel }));
  const visible = { count: formatNumber(counts.visible_transitions), total: formatNumber(counts.total_transitions) };
  const metrics = [
    { label: "Sessions", value: formatNumber(counts.cases) },
    { label: "Events", value: formatNumber(counts.events) },
    ...(includeActivities ? [{ label: "Activities", value: formatNumber(counts.activities) }] : []),
    { label: "Visible transitions", value: t("{count} of {total}", visible), description: t("{count} of {total} distinct directed activity pairs", visible) }
  ];
  metrics.forEach(metric => {
    const item = document.createElement("div");
    item.className = "summary-metric";
    const label = document.createElement("dt");
    label.textContent = t(metric.label);
    const value = document.createElement("dd");
    value.textContent = metric.value;
    if (metric.description) {
      label.title = t("Distinct pairs of consecutive activities. Edge labels show their occurrence counts.");
      value.setAttribute("aria-label", metric.description);
    }
    item.append(label, value);
    list.append(item);
  });
  fragment.append(list);
  container.replaceChildren(fragment);
}
