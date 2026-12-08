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
    return { group: result.group, summary, svg: result.svg };
  });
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
