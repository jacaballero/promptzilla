"use strict";

const countFormat = new Intl.NumberFormat("es-ES");
const summaryKeys = ["cases", "events", "activities", "total_transitions", "visible_transitions"];

export function validateSummary(summary) {
  if (!summary || !summaryKeys.every(key => Number.isSafeInteger(summary[key]) && summary[key] >= 0) || summary.visible_transitions > summary.total_transitions) {
    throw new Error("El servidor ha devuelto un resumen de partidas inválido.");
  }
  return Object.fromEntries(summaryKeys.map(key => [key, summary[key]]));
}

export function parseResultPayload(payload) {
  if (!payload || !Array.isArray(payload.results) || !payload.results.length) throw new Error("El servidor no ha devuelto los resultados esperados.");
  return payload.results.map(result => {
    if (!result || (result.group !== null && typeof result.group !== "string")) throw new Error("El grupo del resultado no tiene el formato esperado.");
    const summary = validateSummary(result.summary);
    if (summary.cases === 0 ? result.svg !== null : typeof result.svg !== "string" || !result.svg.trim()) throw new Error("El servidor no ha devuelto el SVG esperado para estas partidas.");
    return { group: result.group, summary, svg: result.svg, transitions: validateTransitions(result.transitions, summary) };
  });
}

const transitionViews = new WeakMap();
const transitionCollator = new Intl.Collator("es", { numeric: true, sensitivity: "variant" });
const coverageFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 });

function formatCoverage(cases, totalCases) {
  return coverageFormat.format(cases / totalCases * 100);
}

export function validateTransitions(transitions, summary) {
  const counts = validateSummary(summary);
  if (!Array.isArray(transitions) || transitions.length !== counts.visible_transitions) throw new Error("El servidor ha devuelto una lista de transiciones incoherente con el resumen.");
  return transitions.map(row => {
    if (!row || typeof row.source !== "string" || !row.source || typeof row.target !== "string" || !row.target || !Number.isSafeInteger(row.frequency) || row.frequency < 1 || !Number.isSafeInteger(row.cases) || row.cases < 1 || row.cases > counts.cases || row.cases > row.frequency) throw new Error("El servidor ha devuelto una transición inválida.");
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
  const headers = ["Origen", "Destino", "Frecuencia"];
  if (showCoverage) headers.push("Partidas", "Total de partidas", "Cobertura (%)");
  if (groupLabel !== null) headers.unshift("Grupo");
  const records = rows.map(row => {
    const record = [row.source, row.target, row.frequency];
    if (showCoverage) record.push(row.cases, counts.cases, formatCoverage(row.cases, counts.cases));
    if (groupLabel !== null) record.unshift(String(groupLabel));
    return record;
  });
  const text = "\uFEFF" + [headers, ...records].map(record => record.map(csvCell).join(";")).join("\r\n") + "\r\n";
  return new Blob([text], { type: "text/csv;charset=utf-8" });
}

export function renderTransitions(container, transitions, summary, { groupLabel = null, showCoverage = false, csvFilename = "promptzilla-transiciones.csv", downloadTarget = null } = {}) {
  const counts = validateSummary(summary);
  const rows = validateTransitions(transitions, counts);
  transitionViews.get(container)?.destroy();
  const root = document.createElement("section");
  root.className = "transition-details";
  const caption = groupLabel === null ? "Transiciones visibles" : `Transiciones visibles · ${groupLabel}`;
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
    csvLink.textContent = "Descargar CSV";
    csvLink.download = String(csvFilename).replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_").slice(0, 180) || "promptzilla-transiciones.csv";
    toolbar.append(csvLink);
    const help = document.createElement("p");
    help.className = "transition-help";
    help.textContent = showCoverage ? "Las apariciones indican cuántas veces ocurrió la transición. El porcentaje cuenta las partidas que la incluyen." : "La frecuencia cuenta apariciones. La tabla y el CSV incluyen solo las transiciones visibles.";
    const scroller = document.createElement("div");
    scroller.className = "transition-table-scroll";
    scroller.tabIndex = 0;
    scroller.setAttribute("role", "region");
    scroller.setAttribute("aria-label", `Tabla desplazable: ${caption}`);
    const table = document.createElement("table");
    table.className = "transition-table";
    const tableCaption = document.createElement("caption");
    tableCaption.textContent = caption;
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    ["Origen", "Destino", showCoverage ? "Veces" : "Frecuencia", ...(showCoverage ? ["% de partidas"] : [])].forEach((label, index) => {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      if (index >= 2) cell.className = "transition-number";
      if (index === 2) cell.setAttribute("aria-sort", "descending");
      if (index === 3) cell.classList.add("transition-coverage");
      headRow.append(cell);
    });
    head.append(headRow);
    const body = document.createElement("tbody");
    rows.forEach(row => {
      const tr = document.createElement("tr");
      const values = [row.source, row.target, countFormat.format(row.frequency)];
      if (showCoverage) values.push(formatCoverage(row.cases, counts.cases) + " %");
      values.forEach((value, index) => {
        const cell = document.createElement("td");
        cell.textContent = value;
        if (index >= 2) cell.className = "transition-number";
        if (index === 3) {
          cell.classList.add("transition-coverage");
          const detail = document.createElement("small");
          detail.textContent = countFormat.format(row.cases) + " de " + countFormat.format(counts.cases);
          cell.append(detail);
        }
        tr.append(cell);
      });
      body.append(tr);
    });
    table.append(tableCaption, head, body);
    scroller.append(table);
    root.append(help, scroller);
    csvLink.title = "CSV UTF-8 con BOM, separado por punto y coma";
    csvUrl = URL.createObjectURL(createCsvBlob(rows, counts, { groupLabel, showCoverage }));
    csvLink.href = csvUrl;
  }
  container.replaceChildren(root);
  transitionViews.set(container, handle);
  return handle;
}

export function describeSummary(summary) {
  const counts = validateSummary(summary);
  return `${countFormat.format(counts.cases)} ${counts.cases === 1 ? "partida" : "partidas"}, ${countFormat.format(counts.events)} ${counts.events === 1 ? "evento" : "eventos"} y ${countFormat.format(counts.visible_transitions)} de ${countFormat.format(counts.total_transitions)} transiciones distintas visibles.`;
}

export function resultStatus(result) {
  const summary = validateSummary(result.summary);
  if (!summary.cases) return { kind: "empty", title: "No hay partidas para estos filtros", description: "Amplía el intervalo o consulta todas las asignaturas para encontrar partidas.", announcement: "Consulta completada sin partidas." };
  if (!summary.total_transitions) return { kind: "isolated", title: "Partidas sin transiciones", description: "Estas partidas contienen actividades aisladas.", announcement: `Hay partidas sin sucesiones de acciones. ${describeSummary(summary)}` };
  if (!summary.visible_transitions) return { kind: "filtered", title: "El umbral oculta todas las transiciones", description: "Baja la frecuencia mínima para volver a ver los recorridos. Las partidas siguen incluidas en el resumen.", announcement: `El umbral oculta todas las transiciones. ${describeSummary(summary)}` };
  return { kind: "ready", title: "Grafo generado", description: "Las etiquetas conservan el número de apariciones de cada transición.", announcement: `Grafo generado. ${describeSummary(summary)}` };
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
  list.setAttribute("aria-label", groupLabel === null ? "Resumen de las partidas seleccionadas" : `Resumen de ${groupLabel}`);
  const metrics = [
    { label: "Partidas", value: countFormat.format(counts.cases) },
    { label: "Eventos", value: countFormat.format(counts.events) },
    ...(includeActivities ? [{ label: "Actividades", value: countFormat.format(counts.activities) }] : []),
    { label: "Transiciones visibles", value: `${countFormat.format(counts.visible_transitions)} de ${countFormat.format(counts.total_transitions)}`, description: `${countFormat.format(counts.visible_transitions)} de ${countFormat.format(counts.total_transitions)} pares dirigidos distintos de actividades` }
  ];
  metrics.forEach(metric => {
    const item = document.createElement("div");
    item.className = "summary-metric";
    const label = document.createElement("dt");
    label.textContent = metric.label;
    const value = document.createElement("dd");
    value.textContent = metric.value;
    if (metric.description) {
      label.title = "Pares distintos de acciones consecutivas. Las etiquetas del grafo indican sus apariciones.";
      value.setAttribute("aria-label", metric.description);
    }
    item.append(label, value);
    list.append(item);
  });
  fragment.append(list);
  container.replaceChildren(fragment);
}
