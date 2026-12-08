"use strict";

import { renderSummary, renderTransitions, resultStatus } from "./results-view.js";

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function validateSides(results, groups) {
  if (!Array.isArray(groups) || groups.length !== 2 || !groups.every(group => typeof group === "string" && group.length) || groups[0] === groups[1]
      || !Array.isArray(results) || results.length !== 2) {
    throw new Error("La comparación necesita exactamente dos asignaturas distintas.");
  }
  results.forEach((side, index) => {
    if (!side || side.group !== groups[index]) {
      throw new Error("La comparación recibida no tiene el formato esperado.");
    }
  });
}

function sideMessage(result, label) {
  if (!result.summary.cases) return `No hay partidas de ${label} en el intervalo seleccionado. Revisa las fechas o elige otra asignatura.`;
  const status = resultStatus(result);
  return status.kind === "ready" ? "" : status.description;
}

/**
 * Presenta dos resultados sin consultar el LRS ni mantener otro AbortController.
 * El flujo principal conserva la solicitud y pasa su guardia isCurrent.
 * Cada URL SVG tiene un solo dueño aquí; el diálogo usa la misma URL sin
 * adquirir su propiedad. clear() la revoca una única vez y destruye los CSV.
 */
export function createComparisonView(container) {
  let epoch = 0;
  const ownedUrls = new Set();
  const detailViews = [];
  let inspectedSide = null;
  let inspectionOpener = null;
  let inspectionFitted = true;

  const dialog = node("dialog", "compare-inspect");
  dialog.id = "compare-inspect-dialog";
  dialog.setAttribute("aria-labelledby", "compare-inspect-title");
  const dialogHeader = node("div", "compare-inspect-header");
  const dialogTitle = node("h2", "", "Grafo de la asignatura");
  dialogTitle.id = "compare-inspect-title";
  const closeButton = node("button", "secondary-button", "Cerrar vista");
  closeButton.id = "compare-inspect-close";
  closeButton.type = "button";
  dialogHeader.append(dialogTitle, closeButton);
  const dialogControls = node("div", "compare-inspect-controls");
  dialogControls.setAttribute("role", "group");
  dialogControls.setAttribute("aria-label", "Tamaño del grafo de la asignatura");
  const fitButton = node("button", "zoom-button", "Ajustar");
  const actualButton = node("button", "zoom-button", "100 %");
  const doubleButton = node("button", "zoom-button", "200 %");
  [fitButton, actualButton, doubleButton].forEach((button, index) => {
    button.id = ["compare-inspect-fit", "compare-inspect-actual", "compare-inspect-double"][index];
    button.type = "button";
    button.setAttribute("aria-controls", "compare-inspect-viewport");
  });
  const inspectHint = node("p", "compare-inspect-hint", "Usa las barras de desplazamiento, desliza en pantalla táctil o enfoca el grafo y usa las flechas. Esc cierra la vista.");
  inspectHint.id = "compare-inspect-hint";
  dialogControls.append(fitButton, actualButton, doubleButton, inspectHint);
  const inspectViewport = node("div", "compare-inspect-viewport");
  inspectViewport.id = "compare-inspect-viewport";
  inspectViewport.tabIndex = 0;
  inspectViewport.setAttribute("role", "region");
  inspectViewport.setAttribute("aria-label", "Grafo de asignatura desplazable");
  inspectViewport.setAttribute("aria-describedby", "compare-inspect-hint");
  const inspectCanvas = node("div", "compare-inspect-canvas");
  const inspectImage = node("img", "compare-inspect-image");
  inspectImage.id = "compare-inspect-image";
  inspectImage.alt = "Grafo de sucesión directa de la asignatura";
  inspectImage.draggable = false;
  inspectCanvas.append(inspectImage);
  inspectViewport.append(inspectCanvas);
  dialog.append(dialogHeader, dialogControls, inspectViewport);
  document.body.append(dialog);

  function revoke(url) {
    if (!ownedUrls.delete(url)) return;
    URL.revokeObjectURL(url);
  }

  function finishInspection() {
    // Ignora un evento close antiguo si ya se abrió una inspección nueva.
    if (dialog.open) return;
    const opener = inspectionOpener;
    inspectionOpener = null;
    inspectedSide = null;
    inspectImage.removeAttribute("src");
    inspectImage.style.removeProperty("width");
    inspectImage.style.removeProperty("height");
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  }

  function setInspectionScale(value) {
    if (!inspectedSide) return;
    const scale = Math.min(2, Math.max(Number.EPSILON, value));
    inspectImage.style.width = `${inspectedSide.width * scale}px`;
    inspectImage.style.height = `${inspectedSide.height * scale}px`;
    inspectViewport.scrollLeft = 0;
    inspectViewport.scrollTop = 0;
  }

  function fitInspection() {
    if (!inspectedSide || !dialog.open) return;
    const style = getComputedStyle(inspectViewport);
    const width = Math.max(1, inspectViewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 2);
    const height = Math.max(1, inspectViewport.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 2);
    inspectionFitted = true;
    setInspectionScale(Math.min(1, width / inspectedSide.width, height / inspectedSide.height));
  }

  function inspect(side, opener) {
    if (!side.url || !ownedUrls.has(side.url) || typeof dialog.showModal !== "function") return;
    inspectedSide = side;
    inspectionOpener = opener;
    dialogTitle.textContent = `Grafo · ${side.label}`;
    inspectImage.alt = `Grafo de sucesión directa de ${side.label}.`;
    inspectImage.src = side.url;
    dialog.showModal();
    fitInspection();
    closeButton.focus({ preventScroll: true });
  }

  closeButton.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", finishInspection);
  fitButton.addEventListener("click", fitInspection);
  actualButton.addEventListener("click", () => { inspectionFitted = false; setInspectionScale(1); });
  doubleButton.addEventListener("click", () => { inspectionFitted = false; setInspectionScale(2); });
  inspectViewport.addEventListener("keydown", event => {
    if (!dialog.open || event.target !== inspectViewport || event.ctrlKey || event.metaKey || event.altKey) return;
    const movements = { ArrowLeft: [-70, 0], ArrowRight: [70, 0], ArrowUp: [0, -70], ArrowDown: [0, 70] };
    if (!movements[event.key]) return;
    event.preventDefault();
    const [left, top] = movements[event.key];
    inspectViewport.scrollBy({ left, top, behavior: "auto" });
  });
  const resizeInspection = () => { if (inspectionFitted) fitInspection(); };
  if (typeof ResizeObserver === "function") new ResizeObserver(resizeInspection).observe(inspectViewport);
  else window.addEventListener("resize", resizeInspection);

  function clear() {
    epoch += 1;
    // No devolver foco a una tarjeta que va a retirarse al cambiar filtros.
    inspectionOpener = null;
    inspectedSide = null;
    if (dialog.open) dialog.close();
    inspectImage.removeAttribute("src");
    detailViews.splice(0).forEach(view => view?.destroy?.());
    Array.from(ownedUrls).forEach(revoke);
    container.replaceChildren();
    container.hidden = true;
    container.setAttribute("aria-busy", "false");
  }

  async function render(results, { groups, labels = new Map(), isCurrent = () => true, signal = null } = {}) {
    validateSides(results, groups);
    clear();
    const version = epoch;
    const current = () => version === epoch && isCurrent();
    if (signal?.aborted) throw new DOMException("Consulta cancelada", "AbortError");
    if (!current()) return;
    const grid = node("div", "comparison-grid");
    container.append(grid);
    container.hidden = false;
    container.setAttribute("aria-busy", "true");
    let loads;
    try {
      loads = results.map((result, index) => {
        const label = labels.get(result.group) || result.group;
        const card = node("article", "comparison-card");
        card.dataset.group = result.group;
        const header = node("header", "comparison-card-header");
        const title = node("h3", "comparison-title", label);
        title.id = `compare-title-${index}`;
        card.setAttribute("aria-labelledby", title.id);
        header.append(title);
        if (label !== result.group) header.append(node("span", "comparison-group-id", result.group));
        const summaryHost = node("div", "comparison-summary");
        renderSummary(summaryHost, result.summary);
        const message = node("p", "comparison-side-message", sideMessage(result, label));
        message.hidden = !message.textContent;
        const preview = node("div", "comparison-preview");
        const previewStatus = node("p", "comparison-image-status", result.svg === null ? "Sin grafo para este intervalo." : "Preparando la imagen…");
        const image = node("img", "comparison-image");
        image.hidden = true;
        image.alt = `Grafo de sucesión directa de ${label}.`;
        image.draggable = false;
        preview.append(previewStatus, image);
        const actions = node("div", "comparison-card-actions");
        const inspectButton = node("button", "secondary-button compare-inspect-button", "Inspeccionar grafo");
        inspectButton.type = "button";
        inspectButton.disabled = true;
        inspectButton.hidden = result.svg === null || typeof dialog.showModal !== "function";
        inspectButton.setAttribute("aria-haspopup", "dialog");
        inspectButton.setAttribute("aria-controls", dialog.id);
        const download = node("a", "text-button comparison-download", "Descargar SVG");
        download.hidden = true;
        download.download = `promptzilla-${result.group}.svg`;
        actions.append(inspectButton, download);
        const tableHost = node("div", "comparison-transitions");
        const details = renderTransitions(tableHost, result.transitions, result.summary, {
          groupLabel: label, showCoverage: true, downloadTarget: actions, csvFilename: `promptzilla-${result.group}-transiciones.csv`
        });
        detailViews.push(details);
        card.append(header, summaryHost, message, preview, actions, tableHost);
        grid.append(card);
        if (result.svg === null) return Promise.resolve();
        card.setAttribute("aria-busy", "true");
        const url = URL.createObjectURL(new Blob([result.svg], { type: "image/svg+xml" }));
        ownedUrls.add(url);
        const decoded = new Image();
        decoded.src = url;
        return decoded.decode().then(() => {
          if (!current()) return;
          if (!(decoded.naturalWidth > 0) || !(decoded.naturalHeight > 0)) throw new Error("Dimensiones de imagen inválidas.");
          image.src = url;
          image.hidden = false;
          previewStatus.hidden = true;
          inspectButton.disabled = false;
          download.href = url;
          download.hidden = false;
          const side = { url, label, width: decoded.naturalWidth, height: decoded.naturalHeight };
          inspectButton.addEventListener("click", () => inspect(side, inspectButton));
        }).catch(() => {
          if (!current()) return;
          previewStatus.textContent = "No se pudo mostrar esta imagen. Puedes revisar sus recuentos en la tabla o generar de nuevo.";
          previewStatus.classList.add("is-error");
          revoke(url);
        }).finally(() => {
          if (current()) card.setAttribute("aria-busy", "false");
        });
      });
    } catch (error) {
      clear();
      throw error;
    }
    let onAbort;
    try {
      if (signal) {
        const interrupted = new Promise((resolve, reject) => {
          onAbort = () => {
            if (version === epoch) clear();
            reject(new DOMException("Consulta cancelada", "AbortError"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        });
        await Promise.race([Promise.all(loads), interrupted]);
      } else {
        await Promise.all(loads);
      }
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    if (current()) container.setAttribute("aria-busy", "false");
  }

  return { render, clear };
}
