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

from .graph import (GraphRenderError, GraphTooLarge, discover_graph, render_filtered_svg,
                    render_svg, summarize_graph, transition_table, visible_edges)
from .lrs import LRSClient, LRSError
from .traces import build_traces, group_catalog, select_traces

GroupId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.-]{1,64}$")]


class GraphQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    groups: list[GroupId] = Field(default_factory=list, max_length=100)
    start: AwareDatetime | None = None
    end: AwareDatetime | None = None
    threshold: Annotated[StrictInt, Field(ge=1)] = 1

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


def _graph_result(traces, threshold, group=None):
    model = discover_graph(traces)
    visible = visible_edges(model, threshold)
    return {
        "group": group,
        "summary": summarize_graph(traces, model, visible),
        "svg": render_filtered_svg(model, visible).decode("utf-8") if traces else None,
        "transitions": transition_table(traces, model, visible),
    }


def create_app(fetch_statements: Callable[[], list[dict]] = _fetch_statements) -> FastAPI:
    app = FastAPI(title="Visor DFG de Promptzilla", docs_url=None,
                  redoc_url=None, openapi_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])

    def load_traces():
        try:
            return build_traces(fetch_statements())
        except LRSError:
            raise HTTPException(502, "No se pudo recuperar el registro del LRS.") from None

    @app.get("/api/groups")
    def groups(response: Response):
        response.headers["Cache-Control"] = "no-store"
        return {"groups": group_catalog(load_traces())}

    @app.post("/api/dfg")
    def dfg(query: GraphQuery, format: Literal["svg", "json"] = "svg", compare: bool = False):
        if query.start is not None and query.end is not None and query.start >= query.end:
            raise HTTPException(422, "La fecha de inicio debe ser anterior a la fecha de fin.")
        if compare and (format != "json" or len(query.groups) != 2 or len(set(query.groups)) != 2):
            raise HTTPException(422, "La comparación requiere format=json y exactamente dos asignaturas distintas.")
        # Ambos lados nacen de una única instantánea y de la misma normalización.
        all_traces = load_traces()
        try:
            if format == "json":
                selections = ([(group, select_traces(all_traces, [group], query.start, query.end))
                               for group in query.groups] if compare else
                              [(None, select_traces(all_traces, query.groups, query.start, query.end))])
                results = [_graph_result(traces, query.threshold, group) for group, traces in selections]
                return JSONResponse({"results": results}, headers={
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                })
            traces = select_traces(all_traces, query.groups, query.start, query.end)
            if not traces:
                return Response(status_code=204, headers={"Cache-Control": "no-store"})
            svg = render_svg(discover_graph(traces), query.threshold)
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
                    "base-uri 'none'; frame-ancestors 'none'"
                ),
                "X-Content-Type-Options": "nosniff",
            })

    return app


app = create_app()
