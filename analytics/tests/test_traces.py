"""Casos sintéticos: no se incluyen eventos ni identidades reales del LRS."""

import copy
from datetime import datetime, timezone
import json
import unittest

from viewer.traces import (
    DEBUG_EXTENSION, GROUP_EXTENSION, SEQ_EXTENSION, VOIDED_VERB,
    build_traces, group_catalog, select_traces,
)


BASE = "https://example.test/activities/"
VERB = "http://adlnet.gov/expapi/verbs/interacted"
MISSING = object()


def statement(identifier, activity="A", *, case="case-1", group="subject-1",
              timestamp="2026-12-05T10:00:00Z", seq=MISSING, debug=MISSING):
    extensions = {}
    if group is not None:
        extensions[GROUP_EXTENSION] = group
    if seq is not MISSING:
        extensions[SEQ_EXTENSION] = seq
    if debug is not MISSING:
        extensions[DEBUG_EXTENSION] = debug
    return {
        "id": identifier,
        "actor": {"account": {"name": "synthetic-player"}},
        "verb": {"id": VERB, "display": {"en-US": "interacted", "es-ES": "interactuó"}},
        "object": {"objectType": "Activity", "id": BASE + activity,
                   "definition": {"name": {"en-US": "English " + activity, "es-ES": activity}}},
        "context": {"platform": "Promptzilla", "registration": case, "extensions": extensions},
        "timestamp": timestamp,
    }


def activities(trace):
    return [json.loads(event.activity)[1].removeprefix(BASE) for event in trace.events]


def utc(hour, minute=0):
    return datetime(2026, 12, 5, hour, minute, tzinfo=timezone.utc)


class BuildTracesTests(unittest.TestCase):
    def test_orders_timestamp_then_sequence_then_id_in_utc(self):
        records = [statement("c", "C", timestamp="2026-12-05T11:00:00+01:00", seq=2),
                   statement("b", "B"), statement("a", "A"),
                   statement("f", "F", seq=1),
                   statement("d", "D", timestamp="2026-12-05T09:59:59Z", seq=3)]
        first = build_traces(records)[0]
        self.assertEqual(activities(first), ["D", "F", "C", "A", "B"])
        self.assertEqual(first, build_traces(reversed(records))[0])
        self.assertEqual(first.events[-1].timestamp, utc(10))

    def test_deduplicates_ids_but_preserves_legitimate_repetition(self):
        a = statement("a", seq=1)
        b = statement("b", seq=2)
        traces = build_traces([a, copy.deepcopy(a), b])
        self.assertEqual(activities(traces[0]), ["A", "A"])

    def test_lrs_metadata_does_not_make_duplicate_conflicting(self):
        a = statement("same-id")
        duplicate = copy.deepcopy(a)
        duplicate["stored"] = "2026-12-05T10:10:00Z"
        duplicate["authority"] = {"name": "synthetic-lrs"}
        self.assertEqual(len(build_traces([duplicate, a])[0].events), 1)

    def test_same_actor_does_not_merge_games(self):
        traces = build_traces([statement("a", case="first"), statement("b", case="second")])
        self.assertEqual([trace.case_id for trace in traces], ["first", "second"])
        self.assertTrue(all(len(trace.events) == 1 for trace in traces))

    def test_identity_uses_iris_and_not_translated_labels(self):
        a = statement("a")
        b = statement("b", "B")
        b["object"]["definition"]["name"] = copy.deepcopy(a["object"]["definition"]["name"])
        c = statement("c")
        c["object"]["definition"]["name"] = {"en-US": "Different translated label"}
        events = build_traces([a, b, c])[0].events
        self.assertNotEqual(events[0].activity, events[1].activity)
        self.assertEqual(events[0].activity, events[2].activity)

    def test_label_prefers_spanish_and_keeps_untrusted_text_as_data(self):
        a = statement("a")
        a["object"]["definition"]["name"] = {"en-US": "English", "es-MX": '<tag> & "texto"'}
        self.assertEqual(build_traces([a])[0].events[0].label, 'interactuó <tag> & "texto"')

    def test_label_fallback_for_old_statements(self):
        a = statement("a")
        a["verb"].pop("display")
        a["object"].pop("definition")
        self.assertEqual(build_traces([a])[0].events[0].label, "interactuó A")

    def test_retains_abandoned_and_events_after_completed(self):
        abandoned = statement("abandoned", "game", case="incomplete")
        abandoned["verb"]["id"] = "https://w3id.org/xapi/adl/verbs/abandoned"
        completed = statement("completed", "game", seq=1)
        completed["verb"]["id"] = "http://adlnet.gov/expapi/verbs/completed"
        survey = statement("survey", "survey", timestamp="2026-12-05T10:01:00Z", seq=2)
        traces = build_traces([abandoned, survey, completed])
        self.assertEqual(len(traces), 2)
        self.assertEqual(activities(next(trace for trace in traces if trace.case_id == "case-1")), ["game", "survey"])

    def test_unique_group_is_propagated_but_conflicts_exclude_case(self):
        traces = build_traces([statement("a", group=None), statement("b", "B", group="subject-2")])
        self.assertEqual(traces[0].group, "subject-2")
        self.assertEqual(len(traces[0].events), 2)
        self.assertEqual(build_traces([statement("a", group="subject-1"), statement("b", group="subject-2")]), [])

    def test_debug_in_one_event_excludes_whole_case(self):
        records = [statement("a"), statement("b", debug=True), statement("c", case="normal")]
        self.assertEqual([trace.case_id for trace in build_traces(records)], ["normal"])

    def test_invalid_event_does_not_bridge_neighbors(self):
        for invalid_value in (None, "not-a-date", "2026-12-05T10:00:00"):
            with self.subTest(timestamp=invalid_value):
                records = [statement("a", "A"), statement("b", "B", timestamp=invalid_value), statement("c", "C")]
                records[1]["stored"] = "2026-12-05T10:00:00Z"
                self.assertEqual(build_traces(records), [])

    def test_invalid_ids_activity_sequence_and_group_exclude_only_own_case(self):
        invalid_records = []
        missing_id = statement("a"); missing_id.pop("id"); invalid_records.append(missing_id)
        invalid_object = statement("a"); invalid_object["object"] = {"objectType": "StatementRef", "id": "b"}; invalid_records.append(invalid_object)
        missing_verb = statement("a"); missing_verb["verb"] = {}; invalid_records.append(missing_verb)
        invalid_records += [statement("a", seq=True), statement("a", seq="1"), statement("a", seq=0), statement("a", group="bad group"), statement("a", debug="true")]
        for invalid in invalid_records:
            with self.subTest(record=invalid):
                traces = build_traces([statement("before"), invalid, statement("after"), statement("other", case="other")])
                self.assertEqual([trace.case_id for trace in traces], ["other"])

    def test_voided_statement_excludes_target_case_without_bridging(self):
        voider = {"id": "voider", "verb": {"id": VOIDED_VERB}, "object": {"objectType": "StatementRef", "id": "b"}}
        records = [statement("a", "A"), statement("b", "B"), statement("c", "C"), voider, statement("other", case="other")]
        self.assertEqual([trace.case_id for trace in build_traces(records)], ["other"])
        self.assertEqual(build_traces(records), build_traces(reversed(records)))

    def test_voider_is_not_a_game_activity_and_absent_target_changes_no_case(self):
        voider = statement("voider", case="administration")
        voider["verb"]["id"] = VOIDED_VERB
        voider["object"] = {"objectType": "StatementRef", "id": "not-in-response"}
        self.assertEqual([trace.case_id for trace in build_traces([statement("a"), voider])], ["case-1"])

    def test_conflicting_duplicate_ids_invalidate_both_cases(self):
        self.assertEqual(build_traces([statement("same-id", case="one"), statement("same-id", case="two")]), [])

    def test_foreign_or_unattributable_events_are_not_guessed_by_actor(self):
        foreign = statement("foreign"); foreign["context"]["platform"] = "Other"
        unidentified = statement("unknown"); unidentified["context"].pop("registration")
        self.assertEqual(len(build_traces([foreign, unidentified, statement("valid")])[0].events), 1)

    def test_known_internal_sequence_gap_is_not_bridged(self):
        self.assertEqual(build_traces([statement("a", seq=1), statement("c", "C", seq=3)]), [])
        self.assertEqual(len(build_traces([statement("b", seq=2), statement("c", "C", seq=3)])[0].events), 2)

    def test_repeated_sequence_for_distinct_events_excludes_case(self):
        self.assertEqual(build_traces([statement("a", seq=1), statement("b", "B", seq=1)]), [])

    def test_old_events_without_sequence_have_deterministic_order(self):
        records = [statement("z", "Z"), statement("a", "A")]
        self.assertEqual(activities(build_traces(records)[0]), ["A", "Z"])

    def test_input_is_not_mutated_and_generators_work(self):
        records = [statement("b", "B", seq=2), statement("a", "A", seq=1)]
        before = copy.deepcopy(records)
        self.assertEqual(activities(build_traces(iter(records))[0]), ["A", "B"])
        self.assertEqual(records, before)


class SelectionTests(unittest.TestCase):
    def setUp(self):
        self.traces = build_traces([
            statement("early", case="early", group="subject-1", timestamp="2026-12-05T09:59:59Z"),
            statement("start", case="start", group="subject-2"),
            statement("later", case="start", group="subject-2", timestamp="2026-12-05T12:00:00Z"),
            statement("end", case="end", group="subject-1", timestamp="2026-12-05T11:00:00Z"),
            statement("ungrouped", case="ungrouped", group=None),
        ])

    def test_interval_is_inclusive_exclusive_and_keeps_trace_complete(self):
        selected = select_traces(self.traces, ["subject-1", "subject-2"], utc(10), utc(11))
        self.assertEqual([trace.case_id for trace in selected], ["start"])
        self.assertEqual(len(selected[0].events), 2)
        self.assertEqual(selected[0].events[-1].timestamp, utc(12))

    def test_empty_groups_includes_ungrouped_and_nonempty_does_not(self):
        self.assertEqual(select_traces(self.traces, [], None, None), self.traces)
        self.assertNotIn("ungrouped", [trace.case_id for trace in select_traces(self.traces, ["subject-2"], None, None)])
        self.assertEqual(select_traces(self.traces, ["unknown"], None, None), [])

    def test_catalog_is_unique_sorted_and_does_not_invent_missing_group(self):
        self.assertEqual(group_catalog(self.traces), [{"id": "subject-1", "label": "subject-1"}, {"id": "subject-2", "label": "subject-2"}])
        self.assertEqual(group_catalog([]), [])

    def test_offset_boundaries_are_normalized(self):
        lower = datetime.fromisoformat("2026-12-05T11:00:00+01:00")
        self.assertEqual([trace.case_id for trace in select_traces(self.traces, ["subject-2"], lower, utc(11))], ["start"])

    def test_invalid_boundaries_and_group_values_are_rejected(self):
        for start, end in [(utc(11), utc(10)), (utc(10), utc(10)), (datetime(2026, 12, 5, 10), None)]:
            with self.subTest(start=start, end=end), self.assertRaises(ValueError):
                select_traces(self.traces, [], start, end)
        for groups in (["bad group"], [None], "subject-1"):
            with self.subTest(groups=groups), self.assertRaises(ValueError):
                select_traces(self.traces, groups, None, None)


if __name__ == "__main__":
    unittest.main()
