"""API de solo lectura y página del visor de Promptzilla."""

import os
from collections.abc import Callable
from datetime import timezone
from pathlib import Path
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import (AwareDatetime, BaseModel, ConfigDict, Field, StrictInt,
                      StringConstraints, field_validator)
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .graph import (GraphRenderError, GraphTooLarge, activity_catalog, activity_rows, discover_graph,
                    interactive_graph, render_filtered_svg, render_interactive_svg, render_svg,
                    summarize_graph, transition_table, visible_edges)
from .lrs import LRSClient, LRSError
from .traces import build_traces, exclude_activities, group_catalog, select_traces

GroupId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.-]{1,64}$")]
ActivityId = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
MAX_COMPARED_GROUPS = 8


class GraphQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    groups: list[GroupId] = Field(default_factory=list, max_length=100)
    start: AwareDatetime | None = None
    end: AwareDatetime | None = None
    threshold: Annotated[StrictInt, Field(ge=1)] = 1
    granularity: Literal["fine", "coarse"] = "fine"
    language: Literal["es", "en"] | None = None
    exclude_activities: list[ActivityId] = Field(default_factory=list, max_length=4000)

    @field_validator("start", "end", mode="before")
    @classmethod
    def require_date_string(cls, value):
        if value is not None and not isinstance(value, str):
            raise ValueError("La fecha debe ser una cadena ISO 8601 con zona horaria.")
        return value

    @field_validator("start", "end")
    @classmethod
    def normalize_date(cls, value):
        if value is None:
            return None
        try:
            return value.astimezone(timezone.utc)
        except OverflowError:
            raise ValueError("La fecha queda fuera del intervalo admitido.") from None


def _fetch_statements() -> list[dict]:
    return LRSClient(
        os.environ.get("LRS_ENDPOINT", ""),
        os.environ.get("LRS_API_KEY", ""),
        os.environ.get("LRS_API_SECRET", ""),
    ).fetch_statements()


def _graph_result(traces, threshold, group, *, graph_format, language):
    model = discover_graph(traces)
    visible = visible_edges(model, threshold)
    result = {
        "group": group,
        "summary": summarize_graph(traces, model, visible),
        "transitions": transition_table(traces, model, visible),
        "svg": None,
    }
    if graph_format:
        graph = interactive_graph(model, visible, language)
        result["graph"] = graph
        result["activities"] = activity_rows(model.labels, model.frequencies)
        if traces:
            result["svg"] = render_interactive_svg(graph).decode("utf-8")
    elif traces:
        result["svg"] = render_filtered_svg(model, visible).decode("utf-8")
    return result


def create_app(fetch_statements: Callable[[], list[dict]] = _fetch_statements) -> FastAPI:
    app = FastAPI(title="Visor DFG de Promptzilla", docs_url=None,
                  redoc_url=None, openapi_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])

    def load_traces(*, language="es", granularity="fine"):
        try:
            return build_traces(fetch_statements(), language=language, granularity=granularity)
        except LRSError:
            raise HTTPException(502, "No se pudo recuperar el registro del LRS.") from None

    @app.get("/api/groups")
    def groups(response: Response):
        response.headers["Cache-Control"] = "no-store"
        return {"groups": group_catalog(load_traces())}

    @app.post("/api/dfg")
    def dfg(query: GraphQuery, format: Literal["svg", "json", "graph", "activities"] = "svg", compare: bool = False):
        graph_format = format == "graph"
        language = query.language or ("en" if format in ("graph", "activities") else "es")
        if query.start is not None and query.end is not None and query.start >= query.end:
            message = ("The start date must be before the end date." if language == "en"
                       else "La fecha de inicio debe ser anterior a la fecha de fin.")
            raise HTTPException(422, message)
        if compare:
            distinct = len(set(query.groups)) == len(query.groups)
            limit = MAX_COMPARED_GROUPS if graph_format else 2
            if format not in ("json", "graph") or not distinct or not 2 <= len(query.groups) <= limit:
                raise HTTPException(422, f"Select 2 to {limit} distinct groups to compare.")
        # La selección y las comparativas parten de la misma lectura del LRS.
        traces = select_traces(load_traces(language=language, granularity=query.granularity),
                               query.groups, query.start, query.end)
        json_headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
        if format == "activities":
            return JSONResponse({"activities": activity_catalog(traces)}, headers=json_headers)
        remaining = exclude_activities(traces, query.exclude_activities)
        try:
            if format in ("json", "graph"):
                selections = {group: [] for group in query.groups} if compare else {None: remaining}
                if compare:
                    for trace in remaining:
                        selections[trace.group].append(trace)
                results = [_graph_result(selected, query.threshold, group, graph_format=graph_format, language=language)
                           for group, selected in selections.items()]
                return JSONResponse({"results": results}, headers=json_headers)
            if not remaining:
                return Response(status_code=204, headers={"Cache-Control": "no-store"})
            svg = render_svg(discover_graph(remaining), query.threshold)
        except GraphTooLarge as error:
            raise HTTPException(422, str(error)) from None
        except GraphRenderError as error:
            raise HTTPException(503, str(error)) from None
        return Response(svg, media_type="image/svg+xml", headers={
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "X-Content-Type-Options": "nosniff",
        })

    static_dir = Path(__file__).with_name("static")
    # Los endpoints se pueden probar de forma independiente de la página.
    if static_dir.is_dir():
        app.mount("/static", StaticFiles(directory=static_dir), name="static")

        @app.get("/")
        def index():
            return FileResponse(static_dir / "index.html", headers={
                "Content-Security-Policy": (
                    "default-src 'self'; img-src 'self' blob:; object-src 'none'; "
                    # Regla estática de position: relative insertada por Cytoscape 3.35.1.
                    "style-src 'self' 'sha256-pgvDUBa4IjFA2yuSJ2cqcyxmNYJMborsd0ORcRv9vw8='; "
                    "base-uri 'none'; frame-ancestors 'none'"
                ),
                "X-Content-Type-Options": "nosniff",
            })

    return app


app = create_app()
