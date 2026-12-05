"""Descubrir frecuencias con PM4Py y renderizar un SVG con Graphviz."""

import subprocess
from dataclasses import dataclass

import graphviz
import pm4py
from pm4py.objects.log.obj import Event, EventLog
from pm4py.objects.log.obj import Trace as PMTrace

from .traces import Trace

MAX_NODES = 400
MAX_EDGES = 800


class GraphTooLarge(ValueError):
    """El grafo visible supera el límite de renderizado."""


class GraphRenderError(RuntimeError):
    """Graphviz no pudo producir el SVG."""


@dataclass(frozen=True)
class FrequencyGraph:
    labels: dict[str, str]
    edges: dict[tuple[str, str], int]


def discover_graph(traces: list[Trace]) -> FrequencyGraph:
    labels = {}
    log = EventLog()
    for trace in traces:
        pm_trace = PMTrace(attributes={"concept:name": trace.case_id})
        for event in trace.events:
            labels.setdefault(event.activity, event.label)
            pm_trace.append(Event({
                "concept:name": event.activity,
                "time:timestamp": event.timestamp,
            }))
        log.append(pm_trace)
    if not labels:
        return FrequencyGraph({}, {})
    # EventLog conserva el orden calculado para cada caso, también en empates.
    edges, _, _ = pm4py.discover_dfg(log)
    return FrequencyGraph(labels, edges)


def _node_label(label: str) -> str:
    # Los datos del LRS solo se usan como texto, nunca como sintaxis DOT/HTML.
    return graphviz.escape("".join(c if c.isprintable() else " " for c in label)[:160])


def render_svg(model: FrequencyGraph, threshold: int) -> bytes:
    visible = {edge: count for edge, count in model.edges.items() if count >= threshold}
    connected = {node for edge in model.edges for node in edge}
    isolated = model.labels.keys() - connected
    nodes = {node for edge in visible for node in edge} | isolated
    if len(visible) > MAX_EDGES or len(nodes) > MAX_NODES:
        raise GraphTooLarge("El grafo es demasiado grande. Acota los filtros o sube el umbral.")

    graph = graphviz.Digraph(graph_attr={"rankdir": "LR", "pad": "0.2"})
    graph.attr("node", shape="box", style="rounded,filled", fillcolor="#f4edfc",
               color="#78579b", fontcolor="#231636", fontname="sans-serif", margin="0.18,0.12")
    graph.attr("edge", color="#644881", fontcolor="#39264f", fontname="sans-serif")
    ids = {node: f"n{i}" for i, node in enumerate(sorted(nodes))}
    for node, dot_id in ids.items():
        graph.node(dot_id, label=_node_label(model.labels[node]))
    for (source, target), count in sorted(visible.items()):
        graph.edge(ids[source], ids[target], label=str(count))
    if not visible:
        graph.attr(label="No hay transiciones que alcancen el umbral.", labelloc="t",
                   fontname="sans-serif")
    try:
        result = subprocess.run(
            ["dot", "-Tsvg"], input=graph.source.encode("utf-8"), capture_output=True,
            timeout=10, check=True,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise GraphRenderError("No se pudo generar el SVG.") from error
    return result.stdout
