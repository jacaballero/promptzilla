"use strict";

import { createComparisonView } from "./compare-view.js";
import { parseResultPayload, renderSummary, renderTransitions, resultStatus } from "./results-view.js";

(() => {
  const form = document.getElementById("filters-form");
  const formActions = form.querySelector(".form-actions");
  const groupsList = document.getElementById("groups-list");
  const groupsMessage = document.getElementById("groups-message");
  const clearGroupsButton = document.getElementById("clear-groups");
  const retryGroupsButton = document.getElementById("retry-groups");
  const groupSearchInput = document.getElementById("group-search");
  const groupSearchField = groupSearchInput.closest(".group-search");
  const groupSearchStatus = document.getElementById("group-search-status");
  const compareInput = document.getElementById("compare-groups");
  const compareHint = document.getElementById("compare-hint");
  const comparisonView = createComparisonView(document.getElementById("comparison-view"));
  const resetFiltersButton = document.getElementById("reset-filters");
  const startInput = document.getElementById("start-date");
  const endInput = document.getElementById("end-date");
  const thresholdInput = document.getElementById("threshold");
  const generateButton = document.getElementById("generate-button");
  const cancelButton = document.getElementById("cancel-button");

  const summary = document.getElementById("result-summary");
  const statistics = document.getElementById("result-statistics");
  const normalResultViews = document.getElementById("normal-result-views");
  const resultTabs = document.getElementById("result-tabs");
  const graphTab = document.getElementById("graph-tab");
  const transitionsTab = document.getElementById("transitions-tab");
  const graphTabPanel = document.getElementById("graph-tab-panel");
  const transitionsTabPanel = document.getElementById("transitions-tab-panel");
  let transitionView = null;
  const feedback = document.getElementById("feedback");
  const placeholder = document.getElementById("result-placeholder");
  const stateTitle = document.getElementById("state-title");
  const stateDescription = document.getElementById("state-description");
  const emptyAdjustFilters = document.getElementById("empty-adjust-filters");
  const motionPreference = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const stackedLayout = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 800px)") : null;
  const graphImage = document.getElementById("dfg-image");
  const downloadLink = document.getElementById("download-svg");
  const graphViewport = document.getElementById("graph-viewport");
  const graphControls = document.getElementById("graph-controls");
  const resultPanel = document.getElementById("results");
  const fullscreenButton = document.getElementById("fullscreen-graph");
  const fullscreenLabel = document.getElementById("fullscreen-label");
  const graphDialog = document.getElementById("graph-dialog");
  const zoomOutButton = document.getElementById("zoom-out");
  const zoomInButton = document.getElementById("zoom-in");
  const zoomFitButton = document.getElementById("zoom-fit");
  const zoomActualButton = document.getElementById("zoom-actual");
  const zoomLevel = document.getElementById("zoom-level");
  // El SVG permanece aislado como imagen; este div solo organiza el encuadre.
  const graphCanvas = document.createElement("div");
  graphCanvas.className = "graph-canvas";
  graphCanvas.hidden = true;
  graphImage.before(graphCanvas);
  graphCanvas.append(graphImage);
  graphImage.draggable = false;
  graphViewport.tabIndex = -1;
  graphViewport.setAttribute("role", "region");
  graphViewport.setAttribute("aria-label", "Grafo desplazable");
  graphViewport.setAttribute("aria-describedby", "graph-navigation-hint");
  const initialSummary = summary.textContent;
  const fieldLabels = { groups: "Asignaturas", start: "Desde", end: "Hasta", threshold: "Frecuencia mínima" };
  let graphUrl = null;
  let graphController = null;
  let graphVersion = 0;
  let groupsController = null;
  let groupsVersion = 0;

  const selectedGroups = () => Array.from(groupsList.querySelectorAll("input:checked"), input => input.value);

  function querySignature() {
    // Buscar solo organiza el catálogo: nunca forma parte de la consulta DFG.
    const threshold = thresholdInput.valueAsNumber;
    return JSON.stringify({
      groups: selectedGroups().sort(),
      compare: compareInput.checked,
      start: startInput.value,
      end: endInput.value,
      threshold: Number.isFinite(threshold) ? threshold : thresholdInput.value
    });
  }

  function normalizeGroupSearch(value) {
    return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
  }

  function updateGroupSearch() {
    const query = normalizeGroupSearch(groupSearchInput.value);
    const options = groupsList.querySelectorAll(".group-option");
    groupSearchField.hidden = options.length === 0;
    let visible = 0;
    let selectedOutsideSearch = 0;
    options.forEach(option => {
      option.hidden = !option.dataset.searchText.includes(query);
      if (!option.hidden) visible += 1;
      else if (option.querySelector("input").checked) selectedOutsideSearch += 1;
    });
    const unavailable = groupsMessage.classList.contains("is-error") || groupsList.getAttribute("aria-busy") === "true";
    if (!query || !options.length || unavailable) {
      groupSearchStatus.textContent = "";
      return;
    }
    let message = visible
      ? `${visible} de ${options.length} ${options.length === 1 ? "asignatura visible" : "asignaturas visibles"}.`
      : "No hay asignaturas que coincidan. Prueba otro nombre o código.";
    if (selectedOutsideSearch) {
      message += ` ${selectedOutsideSearch} ${selectedOutsideSearch === 1 ? "asignatura seleccionada queda oculta" : "asignaturas seleccionadas quedan ocultas"} y ${selectedOutsideSearch === 1 ? "sigue incluida" : "siguen incluidas"} en la consulta.`;
    }
    groupSearchStatus.textContent = message;
  }

  function resetFilters() {
    const before = querySignature();
    form.reset();
    [startInput, endInput, thresholdInput].forEach(input => input.setCustomValidity(""));
    updateGroupSelection();
    // Si solo había texto de búsqueda, conservar el grafo, su zoom y la petición.
    if (before !== querySignature()) {
      invalidateGraph("Filtros restablecidos", "Pulsa «Generar grafo» para consultar los filtros iniciales.");
    }
  }

  const ZOOM_STEP = 1.35;
  const MAX_ZOOM = 2;
  let graphDimensions = null;
  let graphScale = 1;
  let fitScale = 1;
  let fitted = true;
  let pan = null;

  function endPan() {
    if (!pan) return;
    const pointerId = pan.pointerId;
    pan = null;
    graphViewport.classList.remove("is-panning");
    if (graphViewport.hasPointerCapture(pointerId)) graphViewport.releasePointerCapture(pointerId);
  }

  function resetGraphView() {
    if (graphDialog.open) graphDialog.close();
    endPan();
    graphDimensions = null;
    graphScale = 1;
    fitScale = 1;
    fitted = true;
    graphViewport.tabIndex = -1;
    graphCanvas.hidden = true;
    graphCanvas.classList.remove("is-entering");
    graphControls.hidden = true;
    graphViewport.classList.remove("has-graph", "is-pan-enabled");
    graphImage.style.removeProperty("width");
    graphImage.style.removeProperty("height");
    graphViewport.scrollLeft = 0;
    graphViewport.scrollTop = 0;
  }

  function measureFit() {
    const style = getComputedStyle(graphViewport);
    const horizontalPadding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const verticalPadding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    // Dos píxeles de margen evitan scrollbars debidos al redondeo del layout.
    const width = Math.max(1, graphViewport.clientWidth - horizontalPadding - 2);
    const height = Math.max(1, graphViewport.clientHeight - verticalPadding - 2);
    fitScale = Math.min(1, width / graphDimensions.width, height / graphDimensions.height);
  }

  function minimumScale() {
    // Un grafo enorme puede necesitar menos del 1 % para encajar. La escala
    // natural sigue siendo accesible directamente mediante el botón 100 %.
    return Math.min(fitScale, 0.25);
  }

  function updateGraphControls() {
    const percentage = new Intl.NumberFormat("es-ES", { maximumFractionDigits: graphScale < 0.1 ? 2 : 0 }).format(graphScale * 100);
    zoomLevel.textContent = `${percentage} %`;
    zoomOutButton.disabled = graphScale <= minimumScale() + 1e-10;
    zoomInButton.disabled = graphScale >= MAX_ZOOM - 1e-10;
    const scrollable = graphViewport.scrollWidth > graphViewport.clientWidth + 1 || graphViewport.scrollHeight > graphViewport.clientHeight + 1;
    graphViewport.classList.toggle("is-pan-enabled", scrollable);
  }

  function setGraphScale(value, keepCenter = true) {
    if (!graphDimensions) return;
    endPan();
    const viewportRect = graphViewport.getBoundingClientRect();
    const oldImageRect = graphImage.getBoundingClientRect();
    const centerX = viewportRect.left + graphViewport.clientLeft + graphViewport.clientWidth / 2;
    const centerY = viewportRect.top + graphViewport.clientTop + graphViewport.clientHeight / 2;
    const anchorX = oldImageRect.width ? Math.max(0, Math.min(1, (centerX - oldImageRect.left) / oldImageRect.width)) : 0.5;
    const anchorY = oldImageRect.height ? Math.max(0, Math.min(1, (centerY - oldImageRect.top) / oldImageRect.height)) : 0.5;
    graphScale = Math.max(minimumScale(), Math.min(MAX_ZOOM, value));
    graphImage.style.width = `${graphDimensions.width * graphScale}px`;
    graphImage.style.height = `${graphDimensions.height * graphScale}px`;
    if (keepCenter) {
      const imageRect = graphImage.getBoundingClientRect();
      graphViewport.scrollLeft += imageRect.left + imageRect.width * anchorX - centerX;
      graphViewport.scrollTop += imageRect.top + imageRect.height * anchorY - centerY;
    } else {
      graphViewport.scrollLeft = 0;
      graphViewport.scrollTop = 0;
    }
    updateGraphControls();
  }

  function fitGraph() {
    if (!graphDimensions || graphTabPanel.hidden) return;
    fitted = true;
    measureFit();
    setGraphScale(fitScale, false);
  }

  function zoomGraph(factor) {
    if (!graphDimensions) return;
    fitted = false;
    setGraphScale(graphScale * factor);
  }

  function showGraphView(width, height) {
    graphDimensions = { width, height };
    graphViewport.tabIndex = 0;
    graphCanvas.hidden = false;
    graphControls.hidden = false;
    graphViewport.classList.add("has-graph");
    fitGraph();
    // Solo opacidad y después del encuadre: no cambia las medidas del zoom.
    if (!motionPreference || !motionPreference.matches) graphCanvas.classList.add("is-entering");
  }

  graphCanvas.addEventListener("animationend", event => {
    if (event.target === graphCanvas && event.animationName === "graph-arrive") graphCanvas.classList.remove("is-entering");
  });
  if (motionPreference && typeof motionPreference.addEventListener === "function") motionPreference.addEventListener("change", event => {
    if (event.matches) graphCanvas.classList.remove("is-entering");
  });

  zoomOutButton.addEventListener("click", () => zoomGraph(1 / ZOOM_STEP));
  zoomInButton.addEventListener("click", () => zoomGraph(ZOOM_STEP));
  zoomFitButton.addEventListener("click", fitGraph);
  zoomActualButton.addEventListener("click", () => {
    fitted = false;
    setGraphScale(1);
  });

  graphViewport.addEventListener("pointerdown", event => {
    // Los dedos conservan desplazamiento y gestos nativos del navegador.
    if (!graphDimensions || event.pointerType === "touch" || event.button !== 0 || !event.isPrimary || !graphViewport.classList.contains("is-pan-enabled")) return;
    const bounds = graphViewport.getBoundingClientRect();
    const left = bounds.left + graphViewport.clientLeft;
    const top = bounds.top + graphViewport.clientTop;
    // No interceptar el arrastre ni los clics sobre las barras nativas.
    if (event.clientX < left || event.clientY < top || event.clientX >= left + graphViewport.clientWidth || event.clientY >= top + graphViewport.clientHeight) return;
    event.preventDefault();
    graphViewport.focus({ preventScroll: true });
    pan = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: graphViewport.scrollLeft, top: graphViewport.scrollTop };
    graphViewport.setPointerCapture(event.pointerId);
    graphViewport.classList.add("is-panning");
  });
  graphViewport.addEventListener("pointermove", event => {
    if (!pan || pan.pointerId !== event.pointerId) return;
    graphViewport.scrollLeft = pan.left - (event.clientX - pan.x);
    graphViewport.scrollTop = pan.top - (event.clientY - pan.y);
  });
  ["pointerup", "pointercancel", "lostpointercapture"].forEach(type => graphViewport.addEventListener(type, endPan));
  graphViewport.addEventListener("keydown", event => {
    if (!graphDimensions || event.ctrlKey || event.metaKey || event.altKey || event.target !== graphViewport) return;
    const movements = { ArrowLeft: [-70, 0], ArrowRight: [70, 0], ArrowUp: [0, -70], ArrowDown: [0, 70] };
    if (movements[event.key]) {
      event.preventDefault();
      const [left, top] = movements[event.key];
      graphViewport.scrollBy({ left, top, behavior: "auto" });
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault(); zoomGraph(ZOOM_STEP);
    } else if (event.key === "-") {
      event.preventDefault(); zoomGraph(1 / ZOOM_STEP);
    } else if (event.key === "0") {
      event.preventDefault(); fitted = false; setGraphScale(1);
    } else if (event.key.toLowerCase() === "f") {
      event.preventDefault(); fitGraph();
    }
  });

  function resizeGraph() {
    if (!graphDimensions || graphTabPanel.hidden) return;
    if (fitted) fitGraph();
    else { measureFit(); setGraphScale(graphScale); }
  }
  if (typeof ResizeObserver === "function") new ResizeObserver(resizeGraph).observe(graphViewport);
  else window.addEventListener("resize", resizeGraph);


  if (typeof graphDialog.showModal === "function") {
    fullscreenButton.hidden = false;
    fullscreenButton.addEventListener("click", () => {
      if (graphDialog.open) {
        graphDialog.close();
        return;
      }
      graphDialog.append(resultPanel);
      resultPanel.querySelector(".result-header").append(fullscreenButton);
      graphDialog.showModal();
      fullscreenButton.setAttribute("aria-expanded", "true");
      fullscreenLabel.textContent = "Cerrar vista";
      fullscreenButton.focus({ preventScroll: true });
      resizeGraph();
    });
    graphDialog.addEventListener("close", () => {
      graphDialog.before(resultPanel);
      graphControls.append(fullscreenButton);
      fullscreenButton.setAttribute("aria-expanded", "false");
      fullscreenLabel.textContent = "Ampliar vista";
      if (!graphControls.hidden) (graphTabPanel.hidden ? transitionsTab : fullscreenButton).focus({ preventScroll: true });
      resizeGraph();
    });
  }

  function setBusy(busy) {
    const currentAction = busy ? generateButton : cancelButton;
    const keepFocus = document.activeElement === currentAction;
    graphViewport.setAttribute("aria-busy", String(busy));
    generateButton.disabled = busy;
    cancelButton.hidden = !busy;
    if (keepFocus) {
      const nextAction = busy ? cancelButton : generateButton;
      nextAction.focus({ preventScroll: true });
    }
  }

  function revealResultOnMobile() {
    if (!stackedLayout?.matches) return;
    const viewportHeight = document.documentElement.clientHeight;
    const graphTop = graphViewport.getBoundingClientRect().top;
    if (graphTop + Math.min(140, viewportHeight / 3) <= viewportHeight) return;
    // Alinea las acciones para que Cancelar quede disponible durante la consulta.
    formActions.scrollIntoView({
      block: "start",
      inline: "nearest",
      behavior: motionPreference?.matches ? "auto" : "smooth"
    });
  }

  function setResultTab(name, { focus = false } = {}) {
    const table = name === "transitions";
    graphTabPanel.hidden = table;
    transitionsTabPanel.hidden = !table;
    graphTab.setAttribute("aria-selected", String(!table));
    transitionsTab.setAttribute("aria-selected", String(table));
    graphTab.tabIndex = table ? -1 : 0;
    transitionsTab.tabIndex = table ? 0 : -1;
    if (focus) (table ? transitionsTab : graphTab).focus({ preventScroll: true });
    if (!table) requestAnimationFrame(resizeGraph);
  }

  [graphTab, transitionsTab].forEach((tab, index, tabs) => {
    tab.addEventListener("click", () => setResultTab(index ? "transitions" : "graph"));
    tab.addEventListener("keydown", event => {
      if (!new Set(["ArrowLeft", "ArrowRight", "Home", "End"]).has(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      setResultTab(next ? "transitions" : "graph", { focus: true });
    });
  });

  function resetResultDetails() {
    const keepFocus = transitionsTabPanel.contains(document.activeElement) || resultTabs.contains(document.activeElement);
    transitionView?.destroy();
    transitionView = null;
    transitionsTabPanel.replaceChildren();
    setResultTab("graph");
    resultTabs.hidden = true;
    normalResultViews.hidden = false;
    if (keepFocus) generateButton.focus({ preventScroll: true });
  }

  function releaseGraph() {
    comparisonView.clear();
    resetGraphView();
    resetResultDetails();
    statistics.hidden = true;
    statistics.replaceChildren();
    graphImage.hidden = true;
    graphImage.removeAttribute("src");
    downloadLink.hidden = true;
    downloadLink.removeAttribute("href");
    if (graphUrl) URL.revokeObjectURL(graphUrl);
    graphUrl = null;
  }

  function showState(kind, title, description, announcement = description) {
    placeholder.dataset.state = kind;
    emptyAdjustFilters.hidden = kind !== "empty";
    placeholder.hidden = false;
    stateTitle.textContent = title;
    stateDescription.textContent = description;
    feedback.classList.toggle("is-error", kind === "error");
    feedback.classList.toggle("is-loading", kind === "loading");
    feedback.setAttribute("role", kind === "error" ? "alert" : "status");
    feedback.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
    feedback.textContent = announcement;
  }

  function invalidateGraph(title = "Filtros modificados", description = "Pulsa «Generar grafo» para consultar esta selección.") {
    graphVersion += 1;
    if (graphController) graphController.abort();
    graphController = null;
    setBusy(false);
    releaseGraph();
    summary.textContent = initialSummary;
    showState("idle", title, description);
  }


  function updateComparisonMode() {
    const invalid = compareInput.checked && selectedGroups().length !== 2;
    compareInput.setCustomValidity(invalid ? "Selecciona exactamente dos asignaturas para comparar." : "");
    compareHint.textContent = invalid
      ? "Selecciona exactamente dos asignaturas para comparar."
      : compareInput.checked
        ? "Se aplican las mismas fechas y frecuencia mínima a las dos asignaturas."
        : "Activa esta opción para ver por separado dos asignaturas seleccionadas.";
  }

  function updateGroupSelection() {
    const count = selectedGroups().length;
    clearGroupsButton.disabled = count === 0;
    if (!groupsMessage.classList.contains("is-error") && groupsList.getAttribute("aria-busy") !== "true") {
      groupsMessage.textContent = !groupsList.querySelector("input")
        ? "No hay asignaturas registradas. Puedes consultar todas las partidas."
        : count ? `${count} ${count === 1 ? "asignatura seleccionada" : "asignaturas seleccionadas"}.` : "Todas las asignaturas.";
    }
    updateGroupSearch();
    updateComparisonMode();
  }

  async function responseError(response) {
    let message = `La consulta no se pudo completar (HTTP ${response.status}).`;
    try {
      const body = await response.json();
      if (typeof body.detail === "string" && body.detail.trim()) message = body.detail;
      else if (Array.isArray(body.detail)) {
        const details = body.detail.map(item => {
          const location = Array.isArray(item.loc) ? item.loc.find(part => typeof part === "string" && fieldLabels[part]) : null;
          return typeof item.msg === "string" ? `${location ? `${fieldLabels[location]}: ` : ""}${item.msg}` : "";
        }).filter(Boolean);
        if (details.length) message = details.join(" · ");
      }
    } catch { /* Una respuesta de error puede no ser JSON. */ }
    return new Error(message.slice(0, 700));
  }

  async function loadGroups() {
    const version = ++groupsVersion;
    if (groupsController) groupsController.abort();
    const controller = new AbortController();
    groupsController = controller;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 30000);
    groupsList.setAttribute("aria-busy", "true");
    groupsMessage.classList.remove("is-error");
    groupsMessage.textContent = "Cargando asignaturas…";
    retryGroupsButton.hidden = true;
    updateGroupSearch();
    try {
      const response = await fetch("/api/groups", { signal: controller.signal, cache: "no-store", credentials: "same-origin" });
      if (!response.ok) throw await responseError(response);
      const data = await response.json();
      if (!Array.isArray(data.groups) || !data.groups.every(group => group && typeof group.id === "string" && group.id.length && typeof group.label === "string")) {
        throw new Error("El catálogo de asignaturas no tiene el formato esperado.");
      }
      if (version !== groupsVersion) return;
      const previousSelection = new Set(selectedGroups());
      const fragment = document.createDocumentFragment();
      const uniqueGroups = new Map(data.groups.map(group => [group.id, group]));
      uniqueGroups.forEach(group => {
        const label = document.createElement("label");
        label.className = "group-option";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.name = "groups";
        input.value = group.id;
        input.checked = previousSelection.has(group.id);
        const text = document.createElement("span");
        text.textContent = group.label || group.id;
        label.dataset.searchText = normalizeGroupSearch(`${group.label || group.id} ${group.id}`);
        label.append(input, text);
        fragment.append(label);
      });
      groupsList.replaceChildren(fragment);
      if (previousSelection.size && selectedGroups().length !== previousSelection.size) invalidateGraph();
    } catch (error) {
      if (version !== groupsVersion || (error.name === "AbortError" && !timedOut)) return;
      groupsMessage.classList.add("is-error");
      groupsMessage.textContent = timedOut ? "La carga de asignaturas tardó demasiado. Puedes reintentar o consultar todas." : `No se pudieron cargar las asignaturas. ${error instanceof TypeError ? "Comprueba la conexión y reintenta." : error.message}`;
      retryGroupsButton.hidden = false;
    } finally {
      clearTimeout(timeout);
      if (version === groupsVersion) {
        groupsList.setAttribute("aria-busy", "false");
        groupsController = null;
        updateGroupSelection();
      }
    }
  }

  function readDate(input, label) {
    if (!input.value) return null;
    const parts = input.value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
    const date = new Date(input.value);
    if (!parts || Number.isNaN(date.getTime())) {
      input.setCustomValidity(`Introduce una fecha y hora válidas en «${label}».`);
      return null;
    }
    const actual = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()];
    const expected = parts.slice(1).map(value => Number(value || 0));
    if (actual.some((value, index) => value !== expected[index])) {
      input.setCustomValidity(`La fecha u hora de «${label}» no existe en la zona horaria del navegador.`);
      return null;
    }
    return date;
  }

  function collectFilters() {
    updateComparisonMode();
    [startInput, endInput, thresholdInput].forEach(input => input.setCustomValidity(""));
    const start = readDate(startInput, "Desde");
    const end = readDate(endInput, "Hasta");
    const threshold = thresholdInput.valueAsNumber;
    if (!Number.isSafeInteger(threshold) || threshold < 1) thresholdInput.setCustomValidity("Introduce un número entero igual o mayor que 1.");
    if (start && end && start >= end) endInput.setCustomValidity("La fecha final debe ser posterior a la fecha inicial.");
    if (!form.checkValidity()) {
      form.reportValidity();
      return null;
    }
    return { groups: selectedGroups(), start: start ? start.toISOString() : null, end: end ? end.toISOString() : null, threshold };
  }

  function describeFilters(filters) {
    const labels = Array.from(groupsList.querySelectorAll("input:checked"), input => input.parentElement.textContent.trim());
    const assignments = labels.length ? labels.join(", ") : "Todas las asignaturas";
    const format = value => new Intl.DateTimeFormat("es-ES", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
    const dates = [filters.start ? `desde ${format(filters.start)}` : "sin fecha inicial", filters.end ? `hasta ${format(filters.end)} (excluido)` : "sin fecha final"].join(" · ");
    return `${assignments} · ${dates} · Frecuencia mínima: ${filters.threshold}`;
  }

  async function generateGraph(event) {
    event.preventDefault();
    const filters = collectFilters();
    if (!filters) return;
    const comparing = compareInput.checked;
    const endpoint = comparing ? "/api/dfg?format=json&compare=true" : "/api/dfg?format=json";
    invalidateGraph();
    const version = graphVersion;
    const controller = new AbortController();
    graphController = controller;
    let timedOut = false;
    let pendingUrl = null;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 90000);
    setBusy(true);
    summary.textContent = (comparing ? "Comparación · " : "") + describeFilters(filters);
    showState("loading", "Generando el grafo…", "Estamos preparando el recorrido de las partidas seleccionadas.", "Consulta en curso…");
    revealResultOnMobile();
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(filters),
        signal: controller.signal,
        credentials: "same-origin",
        cache: "no-store"
      });
      if (version !== graphVersion) return;
      if (response.status === 204) {
        const description = filters.groups.length || filters.start || filters.end
          ? "Amplía el intervalo o consulta todas las asignaturas. Después vuelve a generar el grafo."
          : "Inicia una partida en Promptzilla y vuelve a generar el grafo cuando se registren los eventos.";
        showState("empty", "No hay partidas para estos filtros", description, "Consulta completada sin partidas.");
        return;
      }
      if (!response.ok) throw await responseError(response);
      if (!(response.headers.get("Content-Type") || "").toLowerCase().includes("json")) throw new Error("El servidor no ha devuelto un resultado válido.");
      const results = parseResultPayload(await response.json());
      if (version !== graphVersion) return;

      if (comparing) {
        const labels = new Map(Array.from(groupsList.querySelectorAll("input:checked"), input => [
          input.value, input.parentElement.textContent.trim() || input.value
        ]));
        normalResultViews.hidden = true;
        await comparisonView.render(results, {
          groups: filters.groups,
          labels,
          signal: controller.signal,
          isCurrent: () => version === graphVersion && !controller.signal.aborted
        });
        if (version !== graphVersion) return;
        if (controller.signal.aborted) throw new DOMException("Consulta cancelada", "AbortError");
        feedback.classList.remove("is-loading", "is-error");
        feedback.textContent = "Comparación lista. Los porcentajes se calculan sobre las partidas de cada asignatura.";
        return;
      }
      if (results.length !== 1) throw new Error("La consulta combinada debe devolver un único resultado.");
      const result = results[0];
      const status = resultStatus(result);
      renderSummary(statistics, result.summary);
      statistics.hidden = false;
      transitionView = renderTransitions(transitionsTabPanel, result.transitions, result.summary);
      if (status.kind === "empty") {
        const description = filters.groups.length || filters.start || filters.end
          ? status.description
          : "Inicia una partida en Promptzilla y vuelve a generar el grafo cuando se registren los eventos.";
        showState("empty", status.title, description, status.announcement);
        return;
      }
      const blob = new Blob([result.svg], { type: "image/svg+xml;charset=utf-8" });
      if (!blob.size) throw new Error("El servidor ha devuelto un grafo vacío.");
      pendingUrl = URL.createObjectURL(blob);
      const image = new Image();
      image.src = pendingUrl;
      await image.decode();
      if (!(image.naturalWidth > 0) || !(image.naturalHeight > 0)) throw new Error("El grafo recibido no tiene dimensiones válidas.");
      if (version !== graphVersion) return;
      if (controller.signal.aborted) throw new DOMException("Consulta cancelada", "AbortError");
      graphUrl = pendingUrl;
      pendingUrl = null;
      graphImage.src = graphUrl;
      graphImage.alt = `Grafo de sucesión directa. ${describeFilters(filters)}.`;
      graphImage.hidden = false;
      placeholder.hidden = true;
      resultTabs.hidden = false;
      showGraphView(image.naturalWidth, image.naturalHeight);
      downloadLink.href = graphUrl;
      downloadLink.hidden = false;
      feedback.classList.remove("is-loading", "is-error");
      feedback.textContent = status.kind === "ready" ? "Grafo generado." : `${status.title}. ${status.description}`;
    } catch (error) {
      if (version !== graphVersion || (error.name === "AbortError" && !timedOut)) return;
      const message = timedOut ? "La consulta tardó demasiado. Amplía el umbral o limita las asignaturas y fechas antes de reintentar." : error instanceof TypeError ? "No se pudo conectar con el visor. Comprueba que el servicio esté en marcha." : error.name === "EncodingError" ? "El grafo recibido no se pudo mostrar. Reintenta la consulta." : error.message;
      comparisonView.clear();
      normalResultViews.hidden = false;
      showState("error", "No se pudo generar el grafo", message);
    } finally {
      clearTimeout(timeout);
      if (pendingUrl) URL.revokeObjectURL(pendingUrl);
      if (version === graphVersion) {
        graphController = null;
        setBusy(false);
      }
    }
  }

  form.addEventListener("submit", generateGraph);
  form.addEventListener("input", event => {
    if (event.target === groupSearchInput) {
      updateGroupSearch();
      return;
    }
    if (typeof event.target.setCustomValidity === "function") event.target.setCustomValidity("");
    invalidateGraph();
    updateGroupSelection();
  });
  clearGroupsButton.addEventListener("click", () => {
    groupsList.querySelectorAll("input:checked").forEach(input => { input.checked = false; });
    updateGroupSelection();
    invalidateGraph();
  });
  groupSearchInput.addEventListener("search", updateGroupSearch);
  groupSearchInput.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      updateGroupSearch();
    }
  });
  resetFiltersButton.addEventListener("click", resetFilters);
  cancelButton.addEventListener("click", () => invalidateGraph("Consulta cancelada", "Puedes ajustar los filtros y generar otro grafo."));
  retryGroupsButton.addEventListener("click", loadGroups);
  window.addEventListener("pagehide", () => {
    invalidateGraph("Genera un grafo", "Selecciona los filtros y pulsa «Generar grafo».");
    groupsVersion += 1;
    if (groupsController) groupsController.abort();
    groupsController = null;
    groupsList.setAttribute("aria-busy", "false");
  });
  window.addEventListener("pageshow", event => { if (event.persisted) loadGroups(); });

  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    document.getElementById("timezone-label").textContent = `Zona horaria del navegador: ${timeZone || "hora local"}.`;
  } catch { /* Se mantiene el texto de zona local del HTML. */ }
  loadGroups();
})();
