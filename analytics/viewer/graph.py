"""Descubrir frecuencias con PM4Py y renderizar un SVG con Graphviz."""

import subprocess
from collections import Counter
from dataclasses import dataclass

import graphviz
import pm4py
from pm4py.objects.log.obj import Event, EventLog
from pm4py.objects.log.obj import Trace as PMTrace

from .traces import Trace, activity_id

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
    frequencies: Counter
    starts: dict[str, int]
    ends: dict[str, int]


def discover_graph(traces: list[Trace]) -> FrequencyGraph:
    labels = {}
    frequencies = Counter()
    log = EventLog()
    for trace in traces:
        pm_trace = PMTrace(attributes={"concept:name": trace.case_id})
        for event in trace.events:
            labels.setdefault(event.activity, event.label)
            frequencies[event.activity] += 1
            pm_trace.append(Event({
                "concept:name": event.activity,
                "time:timestamp": event.timestamp,
            }))
        log.append(pm_trace)
    if not labels:
        return FrequencyGraph({}, {}, frequencies, {}, {})
    # EventLog conserva el orden calculado para cada caso, también en empates.
    edges, starts, ends = pm4py.discover_dfg(log)
    return FrequencyGraph(labels, edges, frequencies, starts, ends)


def activity_catalog(traces: list[Trace]) -> list[dict]:
    """Actividades del log seleccionado antes del umbral o de las exclusiones."""
    labels = {}
    frequencies = Counter()
    for trace in traces:
        for event in trace.events:
            labels.setdefault(event.activity, event.label)
            frequencies[event.activity] += 1
    return activity_rows(labels, frequencies)


def activity_rows(labels: dict[str, str], frequencies: Counter) -> list[dict]:
    return [{"id": activity_id(key), "label": labels[key], "frequency": count}
            for key, count in sorted(frequencies.items(), key=lambda item: (-item[1], labels[item[0]], item[0]))]


def _plain_label(label: str) -> str:
    return "".join(c if c.isprintable() else " " for c in label)[:160]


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


def _visible_nodes(model: FrequencyGraph, visible: dict[tuple[str, str], int]) -> set[str]:
    connected = {node for edge in model.edges for node in edge}
    isolated = model.labels.keys() - connected
    return {node for edge in visible for node in edge} | isolated


def interactive_graph(model: FrequencyGraph, visible: dict[tuple[str, str], int], language: str) -> dict:
    if not model.labels:
        return {"nodes": [], "edges": []}
    nodes = _visible_nodes(model, visible) | model.starts.keys() | model.ends.keys()
    if len(nodes) > MAX_NODES or len(visible) + len(model.starts) + len(model.ends) > MAX_EDGES:
        raise GraphTooLarge("This graph is too large. Narrow the selection, exclude activities or raise the threshold.")
    ids = {key: activity_id(key) for key in nodes}
    start, end = ("Start", "End") if language == "en" else ("Inicio", "Fin")
    markers = [{"id": "start", "label": start, "frequency": sum(model.starts.values()), "kind": "start"},
               {"id": "end", "label": end, "frequency": sum(model.ends.values()), "kind": "end"}]
    return {
        "nodes": markers + [{"id": ids[key], "label": _plain_label(model.labels[key]),
                             "frequency": model.frequencies[key], "kind": "activity"} for key in sorted(nodes)],
        "edges": ([{"source": ids[source], "target": ids[target], "frequency": int(count), "kind": "transition"}
                   for (source, target), count in sorted(visible.items())]
                  + [{"source": "start", "target": ids[key], "frequency": int(count), "kind": "boundary"}
                     for key, count in sorted(model.starts.items())]
                  + [{"source": ids[key], "target": "end", "frequency": int(count), "kind": "boundary"}
                     for key, count in sorted(model.ends.items())]),
    }


def render_filtered_svg(model: FrequencyGraph, visible: dict[tuple[str, str], int]) -> bytes:
    """Conserva el contrato SVG original para los clientes anteriores."""
    nodes = _visible_nodes(model, visible)
    if len(visible) > MAX_EDGES or len(nodes) > MAX_NODES:
        raise GraphTooLarge("El grafo es demasiado grande. Acota los filtros o sube el umbral.")
    ids = {node: f"n{i}" for i, node in enumerate(sorted(nodes))}
    message = None
    if not visible:
        message = ("Las partidas seleccionadas no contienen transiciones." if not model.edges
                   else "No hay transiciones que alcancen el umbral.")
    return _render_svg(
        [{"id": dot_id, "label": _plain_label(model.labels[node]), "kind": "activity"}
         for node, dot_id in ids.items()],
        [{"source": ids[source], "target": ids[target], "frequency": int(count), "kind": "transition"}
         for (source, target), count in sorted(visible.items())], message,
    )


def render_interactive_svg(graph: dict) -> bytes:
    nodes = [{**node, "label": f"{node['label']} ({node['frequency']})"} for node in graph["nodes"]]
    return _render_svg(nodes, graph["edges"])


def _render_svg(nodes: list[dict], edges: list[dict], message: str | None = None) -> bytes:

    graph = graphviz.Digraph(graph_attr={"rankdir": "LR", "pad": "0.2"})
    graph.attr("node", shape="box", style="rounded,filled", fillcolor="#f4edfc",
               color="#78579b", fontcolor="#231636", fontname="sans-serif", margin="0.18,0.12")
    graph.attr("edge", color="#644881", fontcolor="#39264f", fontname="sans-serif")
    for node in nodes:
        appearance = {"shape": "ellipse", "fillcolor": "#e5f4c2"} if node["kind"] != "activity" else {}
        graph.node(node["id"], label=graphviz.escape(node["label"]), **appearance)
    for edge in edges:
        appearance = {"style": "dashed"} if edge["kind"] == "boundary" else {}
        graph.edge(edge["source"], edge["target"], label=str(edge["frequency"]), **appearance)
    if message:
        graph.attr(label=message, labelloc="t", fontname="sans-serif")
    try:
        result = subprocess.run(
            ["dot", "-Tsvg"], input=graph.source.encode("utf-8"), capture_output=True,
            timeout=10, check=True,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise GraphRenderError("No se pudo generar el SVG.") from error
    return result.stdout
