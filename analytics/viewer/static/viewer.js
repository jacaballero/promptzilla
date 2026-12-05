"use strict";

(() => {
  const form = document.getElementById("filters-form");
  const groupsList = document.getElementById("groups-list");
  const groupsMessage = document.getElementById("groups-message");
  const clearGroupsButton = document.getElementById("clear-groups");
  const retryGroupsButton = document.getElementById("retry-groups");
  const startInput = document.getElementById("start-date");
  const endInput = document.getElementById("end-date");
  const thresholdInput = document.getElementById("threshold");
  const generateButton = document.getElementById("generate-button");
  const cancelButton = document.getElementById("cancel-button");
  const results = document.getElementById("results");
  const summary = document.getElementById("result-summary");
  const feedback = document.getElementById("feedback");
  const placeholder = document.getElementById("result-placeholder");
  const stateSymbol = document.getElementById("state-symbol");
  const stateTitle = document.getElementById("state-title");
  const stateDescription = document.getElementById("state-description");
  const graphImage = document.getElementById("dfg-image");
  const downloadLink = document.getElementById("download-svg");
  const initialSummary = summary.textContent;
  const fieldLabels = { groups: "Asignaturas", start: "Desde", end: "Hasta", threshold: "Frecuencia mínima" };
  let graphUrl = null;
  let graphController = null;
  let graphVersion = 0;
  let groupsController = null;
  let groupsVersion = 0;

  const selectedGroups = () => Array.from(groupsList.querySelectorAll("input:checked"), input => input.value);

  function setBusy(busy) {
    results.setAttribute("aria-busy", String(busy));
    generateButton.disabled = busy;
    cancelButton.hidden = !busy;
  }

  function releaseGraph() {
    graphImage.hidden = true;
    graphImage.removeAttribute("src");
    downloadLink.hidden = true;
    downloadLink.removeAttribute("href");
    if (graphUrl) URL.revokeObjectURL(graphUrl);
    graphUrl = null;
  }

  function showState(kind, title, description, announcement = description) {
    placeholder.hidden = false;
    stateTitle.textContent = title;
    stateDescription.textContent = description;
    stateSymbol.classList.toggle("is-loading", kind === "loading");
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

  function updateGroupSelection() {
    const count = selectedGroups().length;
    clearGroupsButton.disabled = count === 0;
    if (!groupsMessage.classList.contains("is-error")) {
      groupsMessage.textContent = count ? `${count} ${count === 1 ? "asignatura seleccionada" : "asignaturas seleccionadas"}.` : "Todas las asignaturas, incluidas las partidas sin asignatura.";
    }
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
        label.append(input, text);
        fragment.append(label);
      });
      groupsList.replaceChildren(fragment);
      updateGroupSelection();
      if (!uniqueGroups.size) groupsMessage.textContent = "No hay asignaturas registradas. Puedes consultar todas las partidas.";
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
    invalidateGraph();
    const version = graphVersion;
    const controller = new AbortController();
    graphController = controller;
    let timedOut = false;
    let pendingUrl = null;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 90000);
    setBusy(true);
    summary.textContent = describeFilters(filters);
    showState("loading", "Generando el grafo…", "Estamos preparando el recorrido de las partidas seleccionadas.");
    try {
      const response = await fetch("/api/dfg", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "image/svg+xml, application/json" },
        body: JSON.stringify(filters),
        signal: controller.signal,
        credentials: "same-origin",
        cache: "no-store"
      });
      if (version !== graphVersion) return;
      if (response.status === 204) {
        showState("empty", "No hay partidas para estos filtros", "Prueba con otras fechas o asignaturas para ampliar la consulta.");
        return;
      }
      if (!response.ok) throw await responseError(response);
      if (!(response.headers.get("Content-Type") || "").toLowerCase().startsWith("image/svg+xml")) throw new Error("El servidor no ha devuelto un grafo SVG válido.");
      const blob = await response.blob();
      if (version !== graphVersion) return;
      if (!blob.size) throw new Error("El servidor ha devuelto un grafo vacío.");
      pendingUrl = URL.createObjectURL(blob);
      const image = new Image();
      image.src = pendingUrl;
      await image.decode();
      if (version !== graphVersion) return;
      if (controller.signal.aborted) throw new DOMException("Consulta cancelada", "AbortError");
      graphUrl = pendingUrl;
      pendingUrl = null;
      graphImage.src = graphUrl;
      graphImage.alt = `Grafo de sucesión directa. ${describeFilters(filters)}.`;
      graphImage.hidden = false;
      placeholder.hidden = true;
      downloadLink.href = graphUrl;
      downloadLink.hidden = false;
      stateSymbol.classList.remove("is-loading");
      feedback.classList.remove("is-loading", "is-error");
      feedback.textContent = "Grafo generado. Las etiquetas conservan las frecuencias originales.";
    } catch (error) {
      if (version !== graphVersion || (error.name === "AbortError" && !timedOut)) return;
      const message = timedOut ? "La consulta tardó demasiado. Amplía el umbral o limita las asignaturas y fechas antes de reintentar." : error instanceof TypeError ? "No se pudo conectar con el visor. Comprueba que el servicio esté en marcha." : error.name === "EncodingError" ? "El grafo recibido no se pudo mostrar. Reintenta la consulta." : error.message;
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
    if (typeof event.target.setCustomValidity === "function") event.target.setCustomValidity("");
    invalidateGraph();
    updateGroupSelection();
  });
  clearGroupsButton.addEventListener("click", () => {
    groupsList.querySelectorAll("input:checked").forEach(input => { input.checked = false; });
    updateGroupSelection();
    invalidateGraph();
  });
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
