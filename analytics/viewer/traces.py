"""Normalización conservadora de statements de Promptzilla para el visor.

Una ``context.registration`` es un caso, las actividades combinan verbo y
objeto o tipo de objeto según la granularidad y el inicio consultable
es el primer timestamp observado. Los tiempos se convierten a UTC; el orden
es timestamp, seq y statement.id. No se usa ``stored`` como tiempo de acción.

Se mantienen abandonos y eventos posteriores a completed. Se excluye un caso
entero si contiene debug, datos inválidos identificables, grupos en conflicto,
un statement anulado o un hueco interno conocido de secuencia. Así, quitar un
evento intermedio nunca crea una transición nueva entre sus vecinos. Una
traza puede carecer de inicio o cierre; esos extremos ausentes no se inventan.
Estas reglas aún deben contrastarse con una partida recibida en el LRS.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from typing import Any


EXTENSION_BASE = "https://promptzilla.uca.es/xapi/vocab/extensions/"
GROUP_EXTENSION = EXTENSION_BASE + "group"
SEQ_EXTENSION = EXTENSION_BASE + "seq"
DEBUG_EXTENSION = EXTENSION_BASE + "debug"
SET_EXTENSION = EXTENSION_BASE + "set"
MODE_EXTENSION = EXTENSION_BASE + "mode"
VOIDED_VERB = "http://adlnet.gov/expapi/verbs/voided"
_GROUP_PATTERN = re.compile(r"[A-Za-z0-9_.-]{1,64}\Z")
_SPANISH_VERBS = {
    "initialized": "inició", "completed": "completó", "abandoned": "abandonó",
    "accessed": "accedió", "interacted": "interactuó", "selected": "seleccionó",
    "exited": "salió", "answered": "respondió", "asked": "preguntó",
    "failed": "falló", "downloaded": "descargó", "launched": "abrió",
    "received": "recibió", "blocked": "bloqueado", "evaluated": "evaluado",
}
_ENGLISH_TYPES = {
    "serious-game": "game", "area": "scene", "non-player-character": "character",
    "dialog-tree": "dialogue", "ai-tutor": "AI tutor", "prompt-evaluation": "prompt evaluation",
}
_SPANISH_TYPES = {
    "serious-game": "juego", "area": "escena", "non-player-character": "personaje",
    "dialog-tree": "diálogo", "menu": "menú", "question": "pregunta", "hotspot": "elemento",
    "ai-tutor": "tutor IA", "prompt-evaluation": "evaluación de prompts", "report": "informe",
    "survey": "encuesta",
}


@dataclass(frozen=True, slots=True)
class Event:
    activity: str
    label: str
    timestamp: datetime


@dataclass(frozen=True, slots=True)
class Trace:
    case_id: str
    group: str | None
    started_at: datetime
    events: tuple[Event, ...]
    challenge_sets: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class _Record:
    statement_id: str
    case_id: str
    group: str | None
    sequence: int | None
    event: Event
    challenge_set: str | None
    source_activity: tuple[str, str, str | None]


def _identifier(value: Any) -> str | None:
    return value if isinstance(value, str) and value and value == value.strip() else None


def _case_id(statement: Mapping[str, Any]) -> str | None:
    context = statement.get("context")
    if not isinstance(context, Mapping) or context.get("platform") != "Promptzilla":
        return None
    return _identifier(context.get("registration"))


def _utc_datetime(value: datetime) -> datetime:
    if not isinstance(value, datetime) or value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("La fecha debe incluir una zona horaria.")
    return value.astimezone(timezone.utc)


def _timestamp(value: Any) -> datetime:
    if not isinstance(value, str) or not value:
        raise ValueError("Falta un timestamp válido.")
    try:
        return _utc_datetime(datetime.fromisoformat(value))
    except (ValueError, TypeError, OverflowError) as error:
        raise ValueError("El timestamp debe ser ISO 8601 con zona horaria.") from error


def _short(identifier: str) -> str:
    return identifier.rstrip("/").rsplit("/", 1)[-1] or identifier


def _label(language_map: Any, fallback: str, language: str) -> str:
    if not isinstance(language_map, Mapping):
        return fallback
    values = {
        key.lower(): value.strip()
        for key, value in language_map.items()
        if isinstance(key, str) and isinstance(value, str) and value.strip()
    }
    for locale in (language, "en" if language == "es" else "es"):
        for preferred in (locale, locale + ("-es" if locale == "es" else "-us")):
            if preferred in values:
                return values[preferred]
        for key in sorted(values):
            if key.split("-", 1)[0] == locale:
                return values[key]
    return values[sorted(values)[0]] if values else fallback


def _normalize(statement: Mapping[str, Any], case_id: str, language: str, granularity: str) -> _Record:
    statement_id = _identifier(statement.get("id"))
    if statement_id is None:
        raise ValueError("Falta el identificador de statement.")
    context = statement["context"]
    extensions = context.get("extensions", {})
    if not isinstance(extensions, Mapping):
        raise ValueError("Extensiones de contexto inválidas.")
    debug = extensions.get(DEBUG_EXTENSION, False)
    if not isinstance(debug, bool):
        raise ValueError("La señal debug no es booleana.")
    group = extensions.get(GROUP_EXTENSION)
    if group is not None and (not isinstance(group, str) or not _GROUP_PATTERN.fullmatch(group)):
        raise ValueError("Identificador de grupo inválido.")
    sequence = extensions.get(SEQ_EXTENSION)
    if sequence is not None and (type(sequence) is not int or sequence < 1):
        raise ValueError("Secuencia inválida.")
    verb = statement.get("verb")
    obj = statement.get("object")
    if not isinstance(verb, Mapping) or not isinstance(obj, Mapping):
        raise ValueError("Actividad inválida.")
    verb_id, object_id = _identifier(verb.get("id")), _identifier(obj.get("id"))
    if verb_id is None or object_id is None or obj.get("objectType", "Activity") != "Activity":
        raise ValueError("La actividad debe tener verbo y objeto Activity.")
    definition = obj.get("definition", {})
    if not isinstance(definition, Mapping):
        raise ValueError("Definición de actividad inválida.")
    # La identidad no depende de traducciones ni de concatenaciones ambiguas.
    verb_name = _short(verb_id)
    verb_fallback = _SPANISH_VERBS.get(verb_name, verb_name) if language == "es" else verb_name
    verb_label = _label(verb.get("display"), verb_fallback, language)
    object_label = _label(definition.get("name"), _short(object_id), language)
    identity = [verb_id, object_id]
    type_id = _identifier(definition.get("type"))
    if granularity == "coarse" and type_id:
        type_name = _short(type_id)
        type_labels = _SPANISH_TYPES if language == "es" else _ENGLISH_TYPES
        object_label = type_labels.get(type_name, type_name.replace("-", " "))
        identity = ["coarse", verb_id, type_id]
        result = statement.get("result")
        mode_extensions = result.get("extensions") if isinstance(result, Mapping) else None
        mode = mode_extensions.get(MODE_EXTENSION) if isinstance(mode_extensions, Mapping) else None
        if type_name == "ai-tutor" and mode in ("direct", "socratic"):
            identity.append(mode)
            mode_label = {"direct": "directo", "socratic": "socrático"}[mode] if language == "es" else mode
            object_label += f" ({mode_label})"
    activity = json.dumps(identity, ensure_ascii=False, separators=(",", ":"))
    event = Event(activity, f"{verb_label} {object_label}", _timestamp(statement.get("timestamp")))
    challenge_set = _identifier(extensions.get(SET_EXTENSION))
    if challenge_set and not _GROUP_PATTERN.fullmatch(challenge_set):
        challenge_set = None
    return _Record(statement_id, case_id, group, sequence, event, challenge_set, (verb_id, object_id, type_id))


def build_traces(statements: Iterable[Mapping[str, Any]], *, language: str = "es",
                 granularity: str = "fine") -> list[Trace]:
    """Construye casos completos respecto a los statements recuperados.

    Solo se consideran interacciones de platform=Promptzilla con registration.
    Statements sin caso reconocible o de otra plataforma no pueden atribuirse
    a una partida y se ignoran; nunca se agrupa por actor.

    Se deduplica por statement.id. Dos representaciones analíticamente
    contradictorias del mismo ID invalidan sus casos; diferencias solo de
    metadatos LRS, como stored o authority, no alteran la deduplicación.

    Un verbo xAPI voided con objeto StatementRef se interpreta como metadato,
    aun sin platform. Si su objetivo figura en la entrada, se descarta TODO el
    caso objetivo para no puentear el evento anulado. Un objetivo ausente no
    permite conocer su caso y no cambia otras trazas. No se implementa una
    API de recuperación de statements anulados en esta función.

    Cualquier debug=true excluye su caso. Un único grupo conocido se propaga
    a eventos del mismo caso sin grupo; varios grupos conocidos lo invalidan.
    Una secuencia repetida invalida el caso. Si todos los eventos tienen seq,
    un hueco interno también lo invalida. Se conservan extremos ausentes y
    datos antiguos sin seq.
    """
    source = [statement for statement in statements if isinstance(statement, Mapping)]
    voided_ids: set[str] = set()
    id_cases: dict[str, set[str]] = defaultdict(set)
    for statement in source:
        candidate_id, candidate_case = _identifier(statement.get("id")), _case_id(statement)
        if candidate_id is not None and candidate_case is not None:
            id_cases[candidate_id].add(candidate_case)
        verb, obj = statement.get("verb"), statement.get("object")
        if isinstance(verb, Mapping) and verb.get("id") == VOIDED_VERB:
            if isinstance(obj, Mapping) and obj.get("objectType") == "StatementRef":
                target = _identifier(obj.get("id"))
                if target is not None:
                    voided_ids.add(target)

    invalid_cases = {case_id for cases in id_cases.values() if len(cases) > 1 for case_id in cases}
    by_id: dict[str, _Record] = {}
    for statement in source:
        case_id = _case_id(statement)
        if case_id is None:
            continue
        extensions = statement["context"].get("extensions", {})
        if isinstance(extensions, Mapping) and extensions.get(DEBUG_EXTENSION) is True:
            invalid_cases.add(case_id)
        verb = statement.get("verb")
        if isinstance(verb, Mapping) and verb.get("id") == VOIDED_VERB:
            # Una anulación no es una interacción jugable ni un nodo del DFG.
            continue
        statement_id = _identifier(statement.get("id"))
        if statement_id is not None and statement_id in voided_ids:
            invalid_cases.add(case_id)
            continue
        try:
            record = _normalize(statement, case_id, language, granularity)
        except (ValueError, TypeError, OverflowError):
            invalid_cases.add(case_id)
            continue
        previous = by_id.get(record.statement_id)
        if previous is not None:
            if previous != record:
                invalid_cases.update((previous.case_id, record.case_id))
            continue
        by_id[record.statement_id] = record

    by_case: dict[str, list[_Record]] = defaultdict(list)
    for record in by_id.values():
        by_case[record.case_id].append(record)
    traces = []
    for case_id, records in by_case.items():
        if case_id in invalid_cases:
            continue
        groups = {record.group for record in records if record.group is not None}
        if len(groups) > 1:
            continue
        sequences = [record.sequence for record in records if record.sequence is not None]
        if len(set(sequences)) != len(sequences):
            continue
        if len(sequences) == len(records) and max(sequences) - min(sequences) + 1 != len(sequences):
            continue
        records.sort(key=lambda record: (
            record.event.timestamp,
            record.sequence is None,
            record.sequence if record.sequence is not None else 0,
            record.statement_id,
        ))
        events = tuple(record.event for record in records)
        challenge_sets = tuple(sorted({record.challenge_set for record in records if record.challenge_set}))
        traces.append(Trace(case_id, next(iter(groups), None), events[0].timestamp, events, challenge_sets))
    return sorted(traces, key=lambda trace: (trace.started_at, trace.case_id))


def group_catalog(traces: Iterable[Trace]) -> list[dict]:
    """Catálogo ordenado de grupos observados; no inventa un grupo para None."""
    sets_by_group = defaultdict(set)
    for trace in traces:
        if trace.group is not None:
            sets_by_group[trace.group].update(trace.challenge_sets)
    return [{"id": group, "label": group, **({"sets": sorted(sets)} if sets else {})}
            for group, sets in sorted(sets_by_group.items())]


def activity_id(activity: str) -> str:
    """Clave compacta y estable para referenciar una actividad desde la API."""
    return sha256(activity.encode("utf-8", errors="surrogatepass")).hexdigest()


def exclude_activities(traces: list[Trace], excluded_ids: list[str]) -> list[Trace]:
    """Proyecta el log de trabajo tras seleccionar las partidas originales."""
    if not excluded_ids:
        return traces
    excluded = set(excluded_ids)
    activities = {event.activity for trace in traces for event in trace.events}
    dropped = {activity for activity in activities if activity_id(activity) in excluded}
    filtered = []
    for trace in traces:
        events = tuple(event for event in trace.events if event.activity not in dropped)
        if events:
            filtered.append(replace(trace, events=events))
    return filtered


def select_traces(
    traces: Iterable[Trace],
    groups: list[str],
    start: datetime | None,
    end: datetime | None,
) -> list[Trace]:
    """Filtra casos por grupo e inicio observado en [start, end), sin recortar.

    Un array vacío incluye todos, también los casos sin grupo. Los límites
    requieren zona horaria y se normalizan a UTC. El intervalo no equivale a
    los filtros since/until del LRS: esta función espera trazas ya recuperadas
    completas y conserva incluso eventos posteriores al fin seleccionado.
    """
    if not isinstance(groups, list) or any(not isinstance(group, str) or not _GROUP_PATTERN.fullmatch(group) for group in groups):
        raise ValueError("Los grupos deben ser una lista de identificadores válidos.")
    lower = _utc_datetime(start) if start is not None else None
    upper = _utc_datetime(end) if end is not None else None
    if lower is not None and upper is not None and lower >= upper:
        raise ValueError("El inicio debe ser anterior al fin.")
    selected_groups = set(groups)
    return [trace for trace in traces if
            (not selected_groups or trace.group in selected_groups)
            and (lower is None or trace.started_at >= lower)
            and (upper is None or trace.started_at < upper)]
