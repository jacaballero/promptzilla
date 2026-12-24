import { attachSvgDownload, mountGraph } from "./graph-view.js";
import { renderActivities, renderSummary, renderTransitions, resultStatus } from "./results-view.js";
import { t } from "./viewer-language.js";

function node(tag, className = "", text = "") {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

export function createComparisonView(container) {
  const dispose = [];
  const dialog = node("dialog", "compare-inspect");
  const header = node("div", "compare-inspect-header");
  const title = node("h2");
  title.id = "compare-inspect-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const close = node("button", "secondary-button", "Close view");
  header.append(title, close);
  const controls = node("div", "compare-inspect-controls");
  const zoomIn = node("button", "zoom-button", "Zoom in");
  const zoomOut = node("button", "zoom-button", "Zoom out");
  const fit = node("button", "zoom-button", "Fit");
  controls.append(zoomOut, zoomIn, fit);
  const viewport = node("div", "compare-inspect-viewport cytoscape-graph");
  viewport.setAttribute("role", "region");
  viewport.setAttribute("aria-label", "Interactive group graph");
  dialog.append(header, controls, viewport);
  document.body.append(dialog);
  let inspected;

  function releaseInspection() {
    inspected?.destroy();
    inspected = null;
  }

  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { if (!dialog.open) releaseInspection(); });
  zoomIn.addEventListener("click", () => inspected?.scale(1.35));
  zoomOut.addEventListener("click", () => inspected?.scale(1 / 1.35));
  fit.addEventListener("click", () => inspected?.fit());

  function clear() {
    if (dialog.open) dialog.close();
    releaseInspection();
    dispose.splice(0).forEach(release => release());
    container.replaceChildren();
    container.hidden = true;
  }

  function render(results, groups, labels) {
    clear();
    if (results.length !== groups.length || results.some((result, index) => result.group !== groups[index])) {
      throw new Error("The response does not match the groups selected for comparison.");
    }
    const grid = node("div", "comparison-grid");
    container.append(grid);
    container.hidden = false;
    results.forEach((result, index) => {
      const label = labels.get(result.group) || result.group;
      const card = node("article", "comparison-card");
      const heading = node("h3", "comparison-title", label);
      heading.id = `compare-title-${index}`;
      card.setAttribute("aria-labelledby", heading.id);
      const summary = node("div", "comparison-summary");
      renderSummary(summary, result.summary);
      card.append(heading, summary);
      const status = resultStatus(result);
      if (status.kind !== "ready") card.append(node("p", "comparison-side-message", status.description));
      grid.append(card);
      if (!result.summary.cases) return;

      const preview = node("div", "comparison-preview cytoscape-graph");
      preview.setAttribute("role", "region");
      preview.setAttribute("aria-label", t("Interactive graph for {group}", { group: label }));
      const actions = node("div", "comparison-card-actions");
      const expand = node("button", "secondary-button compare-inspect-button", t("Expand graph"));
      expand.type = "button";
      expand.setAttribute("aria-haspopup", "dialog");
      expand.addEventListener("click", () => {
        releaseInspection();
        title.textContent = label;
        dialog.showModal();
        inspected = mountGraph(viewport, result.graph);
        close.focus();
      });
      const download = node("a", "text-button comparison-download", t("Download SVG"));
      download.download = `promptzilla-${result.group}.svg`;
      actions.append(expand, download);
      dispose.push(attachSvgDownload(download, result.svg));
      const transitions = node("div", "comparison-transitions");
      const view = renderTransitions(transitions, result.transitions, result.summary, {
        groupLabel: label, showCoverage: true, downloadTarget: actions,
        csvFilename: `promptzilla-${result.group}-transitions.csv`
      });
      dispose.push(() => view.destroy());
      const activities = node("details", "comparison-transitions");
      const activityTable = node("div");
      renderActivities(activityTable, result.activities);
      activities.append(node("summary", "text-button", t("Activity frequencies")), activityTable);
      card.append(preview, actions, transitions, activities);
      const graph = mountGraph(preview, result.graph);
      dispose.push(() => graph.destroy());
    });
  }

  function updateLanguage() {
    close.textContent = t("Close view");
    zoomIn.textContent = t("Zoom in");
    zoomOut.textContent = t("Zoom out");
    fit.textContent = t("Fit");
    viewport.setAttribute("aria-label", t("Interactive group graph"));
  }

  return { render, clear, updateLanguage };
}
