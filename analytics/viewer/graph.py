"""Descubrir frecuencias con PM4Py y renderizar un SVG con Graphviz."""

import subprocess
from collections import Counter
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


def visible_edges(model: FrequencyGraph, threshold: int) -> dict[tuple[str, str], int]:
    """Pares dirigidos que alcanzan el umbral, con sus frecuencias originales."""
    return {edge: count for edge, count in model.edges.items() if count >= threshold}


def summarize_graph(traces: list[Trace], model: FrequencyGraph,
                    visible: dict[tuple[str, str], int]) -> dict[str, int]:
    """Resume las trazas; las transiciones son pares distintos, no ocurrencias."""
    return {
        "cases": len(traces),
        "events": sum(len(trace.events) for trace in traces),
        "activities": len(model.labels),
        "total_transitions": len(model.edges),
        "visible_transitions": len(visible),
    }


def transition_table(traces: list[Trace], model: FrequencyGraph,
                     visible: dict[tuple[str, str], int]) -> list[dict]:
    """Pares visibles por frecuencia; cases cuenta presencia por partida una vez."""
    case_counts = Counter()
    for trace in traces:
        present = {(before.activity, after.activity)
                   for before, after in zip(trace.events, trace.events[1:])}
        case_counts.update(edge for edge in present if edge in visible)
    ordered = sorted(visible.items(), key=lambda item: (-int(item[1]), item[0][0], item[0][1]))
    return [{
        "source": model.labels[source],
        "target": model.labels[target],
        "frequency": int(frequency),
        "cases": case_counts[(source, target)],
    } for (source, target), frequency in ordered]


def render_svg(model: FrequencyGraph, threshold: int) -> bytes:
    return render_filtered_svg(model, visible_edges(model, threshold))


def render_filtered_svg(model: FrequencyGraph, visible: dict[tuple[str, str], int]) -> bytes:
    """Dibuja los mismos pares filtrados que consumen el resumen y la tabla."""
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
        message = ("Las partidas seleccionadas no contienen transiciones." if not model.edges
                   else "No hay transiciones que alcancen el umbral.")
        graph.attr(label=message, labelloc="t",
                   fontname="sans-serif")
    try:
        result = subprocess.run(
            ["dot", "-Tsvg"], input=graph.source.encode("utf-8"), capture_output=True,
            timeout=10, check=True,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise GraphRenderError("No se pudo generar el SVG.") from error
    return result.stdout
