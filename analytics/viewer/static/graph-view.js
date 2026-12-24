import cytoscape from "./vendor/cytoscape.esm.min.mjs";
import { formatNumber } from "./viewer-language.js";
const style = [
  { selector: "node", style: {
    "label": "data(text)", "text-wrap": "wrap", "text-max-width": 138,
    "text-valign": "center", "font-family": "sans-serif", "font-size": 12, "color": "#261539",
    "shape": "round-rectangle", "width": 151, "height": "data(height)",
    "background-color": "#f4edfc", "border-color": "#78579b", "border-width": 1.5
  } },
  { selector: "node.boundary", style: {
    "shape": "ellipse", "width": 90, "height": 52,
    "background-color": "#e5f4c2", "border-color": "#557325"
  } },
  { selector: "edge", style: {
    "label": "data(frequency)", "curve-style": "bezier", "font-size": 11,
    "line-color": "#795b94", "target-arrow-color": "#795b94", "target-arrow-shape": "triangle",
    "text-background-color": "#fff", "text-background-opacity": 1, "text-background-padding": 3,
    "color": "#39264f", "width": 1.6
  } },
  { selector: "edge.boundary", style: { "line-style": "dashed" } }
];

export function attachSvgDownload(link, svg) {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  link.href = url;
  link.hidden = false;
  return () => {
    URL.revokeObjectURL(url);
    link.removeAttribute("href");
    link.hidden = true;
  };
}

export function mountGraph(container, graph, onZoom = () => {}) {
  const cy = cytoscape({
    container, style, autoungrabify: true, autounselectify: true, boxSelectionEnabled: false,
    userZoomingEnabled: false, minZoom: 0.001, maxZoom: 3,
    elements: {
      nodes: graph.nodes.map(node => ({
        data: { id: node.id, text: `${node.label}\n${formatNumber(node.frequency)}`,
          height: Math.max(50, Math.ceil(node.label.length / 19) * 16 + 32) },
        classes: node.kind === "activity" ? "" : "boundary"
      })),
      edges: graph.edges.map((edge, index) => ({
        data: { ...edge, id: `edge-${index}`, frequency: formatNumber(edge.frequency) },
        classes: edge.kind === "boundary" ? "boundary" : ""
      }))
    },
    layout: { name: "breadthfirst", directed: true, roots: "#start", spacingFactor: 1.25, padding: 18 }
  });
  let fitted = true;
  function fit() {
    fitted = true;
    cy.fit(undefined, 18);
  }
  function setZoom(level) {
    fitted = false;
    cy.zoom({ level: Math.min(cy.maxZoom(), Math.max(cy.minZoom(), level)),
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
  }
  function scale(factor) { setZoom(cy.zoom() * factor); }
  function resize() {
    if (!container.clientWidth || !container.clientHeight) return;
    cy.resize();
    if (fitted) fit();
  }
  function handleKey(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const directions = { ArrowLeft: [55, 0], ArrowRight: [-55, 0], ArrowUp: [0, 55], ArrowDown: [0, -55] };
    if (directions[event.key]) {
      const [x, y] = directions[event.key];
      fitted = false;
      cy.panBy({ x, y });
    } else if (event.key === "+" || event.key === "=") scale(1.35);
    else if (event.key === "-") scale(1 / 1.35);
    else return;
    event.preventDefault();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  container.addEventListener("keydown", handleKey);
  container.tabIndex = 0;
  cy.on("zoom", () => onZoom(cy.zoom()));
  cy.on("dragpan", () => { fitted = false; });
  onZoom(cy.zoom());
  return { fit, scale, setZoom, resize, destroy() {
    observer.disconnect();
    container.removeEventListener("keydown", handleKey);
    cy.destroy();
  } };
}
