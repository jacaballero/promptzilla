"""Contratos de análisis con partidas sintéticas y sin acceder al LRS."""

import json
import socket
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import UUID
from xml.etree import ElementTree

import uvicorn

from viewer.app import create_app
from viewer.graph import GraphRenderError
from viewer.lrs import LRSError


GROUP_IRI = "https://promptzilla.uca.es/xapi/vocab/extensions/group"
SEQ_IRI = "https://promptzilla.uca.es/xapi/vocab/extensions/seq"
NOW = datetime(2026, 1, 1, 10, tzinfo=timezone.utc)
ZERO_SUMMARY = {"cases": 0, "events": 0, "activities": 0,
                "total_transitions": 0, "visible_transitions": 0}


def game(case, group, activities, start=NOW):
    output = []
    for index, activity in enumerate(activities, 1):
        extensions = {SEQ_IRI: index}
        if group is not None:
            extensions[GROUP_IRI] = group
        output.append({
            "id": str(UUID(int=case * 1000 + index)),
            "context": {"platform": "Promptzilla", "registration": str(UUID(int=case)),
                        "extensions": extensions},
            "timestamp": (start + timedelta(seconds=index - 1)).isoformat(),
            "verb": {"id": "https://example.test/verb", "display": {"es": "Acceder"}},
            "object": {"id": f"https://example.test/{activity}",
                       "definition": {"name": {"es": activity}}},
        })
    return output


def edge_frequencies(svg):
    tree = ElementTree.fromstring(svg)
    return sorted(int(edge.find("{*}text").text)
                  for edge in tree.findall(".//{*}g[@class='edge']"))


class AnalysisAPITests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.statements = []
        cls.fetches = 0
        cls.fail_upstream = False

        def fetch():
            cls.fetches += 1
            if cls.fail_upstream:
                raise LRSError("Detalle sintético privado del LRS.")
            return list(cls.statements)

        cls.sock = socket.socket()
        cls.sock.bind(("127.0.0.1", 0))
        cls.port = cls.sock.getsockname()[1]
        cls.server = uvicorn.Server(uvicorn.Config(create_app(fetch), log_level="error"))
        cls.thread = threading.Thread(target=cls.server.run, kwargs={"sockets": [cls.sock]}, daemon=True)
        cls.addClassCleanup(cls.stop_server)
        cls.thread.start()
        deadline = time.monotonic() + 5
        while not cls.server.started and time.monotonic() < deadline:
            time.sleep(0.01)
        if not cls.server.started:
            raise RuntimeError("No arrancó el servidor sintético de análisis.")

    @classmethod
    def stop_server(cls):
        cls.server.should_exit = True
        cls.thread.join(timeout=5)
        cls.sock.close()

    def setUp(self):
        self.__class__.statements = []
        self.__class__.fetches = 0
        self.__class__.fail_upstream = False

    def request(self, body, query="format=json"):
        path = "/api/dfg" + ("?" + query if query else "")
        request = Request(f"http://127.0.0.1:{self.port}{path}", data=json.dumps(body).encode(),
                          headers={"Content-Type": "application/json"})
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()

    def result(self, body, query="format=json"):
        status, headers, raw = self.request(body, query)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "application/json")
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        return json.loads(raw)["results"][0]

    def test_activity_filter_projects_each_selected_log_before_counting(self):
        self.__class__.statements = (game(1, "a", "ABCABA") + game(2, "a", "B")
                                     + game(3, "b", "BDA") + game(4, "c", "C"))
        body = {"groups": ["a", "b"], "threshold": 2}
        status, _, catalogue = self.request(body, "format=activities")
        self.assertEqual(status, 200)
        activities = {item["label"]: item for item in json.loads(catalogue)["activities"]}
        self.assertEqual(activities["Acceder B"]["frequency"], 4)
        body["exclude_activities"] = [activities["Acceder B"]["id"]]
        result = self.result(body, "format=graph")
        self.assertEqual(result["summary"], {"cases": 2, "events": 6, "activities": 3,
                                             "total_transitions": 4, "visible_transitions": 0})
        self.assertEqual(result["transitions"], [])
        self.assertEqual({row["label"]: row["frequency"] for row in result["activities"]},
                         {"Acceder A": 4, "Acceder C": 1, "Acceder D": 1})
        graph = result["graph"]
        labels = {node["id"]: node["label"] for node in graph["nodes"]}
        self.assertEqual({(labels[edge["source"]], labels[edge["target"]], edge["frequency"])
                          for edge in graph["edges"]},
                         {("Start", "Acceder A", 1), ("Start", "Acceder D", 1), ("Acceder A", "End", 2)})
        self.assertEqual(edge_frequencies(result["svg"]), [1, 1, 2])
        visible = self.result({**body, "threshold": 1}, "format=graph")
        self.assertEqual({(row["source"], row["target"], row["frequency"]) for row in visible["transitions"]},
                         {("Acceder A", "Acceder C", 1), ("Acceder C", "Acceder A", 1),
                          ("Acceder A", "Acceder A", 1), ("Acceder D", "Acceder A", 1)})
        unfiltered = self.result({"groups": ["a"]}, "format=graph")
        self.assertIn("Acceder B", {row["label"] for row in unfiltered["activities"]})

    def test_coarse_activities_use_type_and_english_across_question_sets(self):
        statements = game(1, "a", "AB") + game(2, "b", "D") + game(3, "c", "E")
        for statement in statements:
            definition = statement["object"]["definition"]
            definition["type"] = "https://example.test/types/question"
            definition["name"]["en-US"] = f"Question {definition['name']['es']}"
            statement["verb"]["display"]["en-US"] = "Read"
            group = statement["context"]["extensions"][GROUP_IRI]
            statement["context"]["extensions"][GROUP_IRI.replace("/group", "/set")] = "set-" + group
        self.__class__.statements = statements
        fine = self.result({}, "format=graph")
        self.assertEqual({row["label"] for row in fine["activities"]},
                         {"Read Question A", "Read Question B", "Read Question D", "Read Question E"})
        self.__class__.fetches = 0
        status, _, raw = self.request({"groups": ["b", "a", "c"], "granularity": "coarse"}, "format=graph&compare=true")
        self.assertEqual(status, 200)
        results = json.loads(raw)["results"]
        self.assertEqual([result["group"] for result in results], ["b", "a", "c"])
        self.assertEqual([result["activities"][0]["frequency"] for result in results], [1, 2, 1])
        self.assertEqual({result["activities"][0]["label"] for result in results}, {"Read question"})
        self.assertEqual(len({result["activities"][0]["id"] for result in results}), 1)
        self.assertEqual(self.__class__.fetches, 1)
        self.assertEqual(results[1]["transitions"], [{"source": "Read question", "target": "Read question",
                                                     "frequency": 1, "cases": 1}])
        spanish = self.result({"groups": ["a"], "granularity": "coarse", "language": "es"}, "format=graph")
        self.assertEqual(spanish["summary"], results[1]["summary"])
        self.assertEqual(spanish["activities"], [{**results[1]["activities"][0], "label": "Acceder pregunta"}])
        self.assertEqual([node["label"] for node in spanish["graph"]["nodes"][:2]], ["Inicio", "Fin"])
        with urlopen(f"http://127.0.0.1:{self.port}/api/groups", timeout=5) as response:
            self.assertEqual(json.load(response)["groups"], [{"id": group, "label": group, "sets": ["set-" + group]}
                                                              for group in ("a", "b", "c")])

    def test_exclusion_keeps_original_time_selection_and_handles_empty_log(self):
        self.__class__.statements = game(1, "a", "AB")
        status, _, raw = self.request({}, "format=activities")
        self.assertEqual(status, 200)
        identifiers = {item["label"]: item["id"] for item in json.loads(raw)["activities"]}
        body = {"end": (NOW + timedelta(seconds=1)).isoformat(), "exclude_activities": [identifiers["Acceder A"]]}
        result = self.result(body, "format=graph")
        self.assertEqual(result["summary"]["events"], 1)
        self.assertEqual([item["label"] for item in result["activities"]], ["Acceder B"])
        body["exclude_activities"].append(identifiers["Acceder B"])
        empty = self.result(body, "format=graph")
        self.assertEqual(empty["summary"], ZERO_SUMMARY)
        self.assertEqual(empty["graph"], {"nodes": [], "edges": []})
        self.assertIsNone(empty["svg"])

    def test_summary_counts_distinct_pairs_and_keeps_svg_weights(self):
        self.__class__.statements = game(1, "a", "ABAB") + game(2, "a", "ACB")
        result = self.result({"groups": ["a"], "threshold": 2})
        self.assertIsNone(result["group"])
        self.assertEqual(result["summary"], {
            "cases": 2, "events": 7, "activities": 3,
            "total_transitions": 4, "visible_transitions": 1,
        })
        self.assertEqual(edge_frequencies(result["svg"]), [2])
        self.assertEqual(self.__class__.fetches, 1)
        self.assertNotIn(str(UUID(int=1)), json.dumps(result))

    def test_summary_before_threshold_and_three_zero_transition_states(self):
        result = self.result({"groups": ["missing"]})
        self.assertEqual(result["summary"], ZERO_SUMMARY)
        self.assertIsNone(result["svg"])
        status, _, body = self.request({"groups": ["missing"]}, query="")
        self.assertEqual((status, body), (204, b""))

        self.__class__.statements = game(1, "a", "Z")
        result = self.result({"groups": ["a"], "threshold": 9})
        self.assertEqual(result["summary"], {
            "cases": 1, "events": 1, "activities": 1,
            "total_transitions": 0, "visible_transitions": 0,
        })
        self.assertIsInstance(result["svg"], str)
        self.assertEqual(edge_frequencies(result["svg"]), [])
        self.assertIn("Acceder Z", result["svg"])
        self.assertIn("Las partidas seleccionadas no contienen transiciones.", result["svg"])

        self.__class__.statements = game(1, "a", "ABAB") + game(2, "a", "ACB")
        all_visible = self.result({"groups": ["a"], "threshold": 1})
        hidden = self.result({"groups": ["a"], "threshold": 3})
        self.assertEqual(all_visible["summary"]["visible_transitions"], 4)
        self.assertEqual(hidden["summary"], {**all_visible["summary"], "visible_transitions": 0})
        self.assertIsInstance(hidden["svg"], str)
        self.assertEqual(edge_frequencies(hidden["svg"]), [])
        self.assertIn("No hay transiciones que alcancen el umbral.", hidden["svg"])

    def test_json_selects_groups_and_whole_cases_with_timezone_and_date_limits(self):
        self.__class__.statements = (game(1, "a", "AB")
                                    + game(2, "a", "AC", NOW + timedelta(minutes=1))
                                    + game(3, "b", "AZ"))
        result = self.result({
            "groups": ["a"], "start": "2026-01-01T11:00:00+01:00",
            "end": "2026-01-01T11:00:00.500000+01:00", "threshold": 1,
        })
        self.assertEqual(result["summary"], {
            "cases": 1, "events": 2, "activities": 2,
            "total_transitions": 1, "visible_transitions": 1,
        })
        self.assertIn("Acceder B", result["svg"])
        self.assertNotIn("Acceder C", result["svg"])
        excluded = self.result({"groups": ["a"], "start": "2026-01-01T10:00:01Z",
                                "end": "2026-01-01T10:01:00Z"})
        self.assertEqual(excluded["summary"], ZERO_SUMMARY)

    def test_svg_default_is_compatible_and_bad_format_is_rejected_before_fetch(self):
        self.__class__.statements = game(1, "a", "AB")
        for query in ("", "format=svg"):
            status, headers, body = self.request({"groups": ["a"]}, query)
            self.assertEqual(status, 200)
            self.assertEqual(headers.get_content_type(), "image/svg+xml")
            self.assertEqual(edge_frequencies(body), [1])
        before = self.__class__.fetches
        self.assertEqual(self.request({}, "format=csv")[0], 422)
        self.assertEqual(self.__class__.fetches, before)

    def test_json_does_not_expose_upstream_details_and_preserves_render_errors(self):
        self.__class__.fail_upstream = True
        status, _, body = self.request({})
        self.assertEqual(status, 502)
        self.assertNotIn(b"Detalle sint", body)
        self.__class__.fail_upstream = False
        self.__class__.statements = game(1, "a", "AB")
        with patch("viewer.app.render_filtered_svg", side_effect=GraphRenderError("Error seguro de renderizado.")):
            self.assertEqual(self.request({})[0], 503)

    def test_table_distinguishes_occurrences_from_cases_and_has_stable_ties(self):
        self.__class__.statements = (game(1, "a", "ABAB") + game(2, "a", "AB")
                                    + game(3, "a", "ACB"))
        result = self.result({"groups": ["a"], "threshold": 1})
        expected = [
            {"source": "Acceder A", "target": "Acceder B", "frequency": 3, "cases": 2},
            {"source": "Acceder A", "target": "Acceder C", "frequency": 1, "cases": 1},
            {"source": "Acceder B", "target": "Acceder A", "frequency": 1, "cases": 1},
            {"source": "Acceder C", "target": "Acceder B", "frequency": 1, "cases": 1},
        ]
        self.assertEqual(result["transitions"], expected)
        self.assertEqual(result["summary"]["cases"], 3)
        self.assertEqual(result["transitions"][0]["cases"] / result["summary"]["cases"], 2 / 3)
        self.assertEqual(edge_frequencies(result["svg"]), [1, 1, 1, 3])
        self.__class__.statements.reverse()
        self.assertEqual(self.result({"groups": ["a"]})["transitions"], expected)

    def test_table_and_svg_share_inclusive_threshold_without_changing_weights(self):
        self.__class__.statements = game(1, "a", "ABAB") + game(2, "a", "AB")
        result = self.result({"groups": ["a"], "threshold": 3})
        self.assertEqual(result["transitions"], [
            {"source": "Acceder A", "target": "Acceder B", "frequency": 3, "cases": 2},
        ])
        self.assertEqual(result["summary"]["total_transitions"], 2)
        self.assertEqual(result["summary"]["visible_transitions"], 1)
        self.assertEqual(edge_frequencies(result["svg"]), [3])
        hidden = self.result({"groups": ["a"], "threshold": 4})
        self.assertEqual(hidden["transitions"], [])
        self.assertEqual(hidden["summary"], {**result["summary"], "visible_transitions": 0})
        self.assertEqual(edge_frequencies(hidden["svg"]), [])

    def test_table_empty_for_no_cases_and_cases_without_transitions(self):
        result = self.result({})
        self.assertEqual(result["transitions"], [])
        self.assertIsNone(result["svg"])
        self.__class__.statements = game(1, "a", "Z")
        result = self.result({})
        self.assertEqual(result["transitions"], [])
        self.assertEqual(result["summary"]["cases"], 1)
        self.assertIsInstance(result["svg"], str)

    def test_compare_keeps_order_separate_weights_and_case_denominators_in_one_read(self):
        self.__class__.statements = (
            game(1, "a", "ABAB") + game(2, "a", "AB") + game(3, "a", "Z")
            + game(4, "b", "ABABABAB") + game(5, "b", "AA")
        )
        status, _, raw = self.request({"groups": ["b", "a"], "threshold": 3},
                                      "format=json&compare=true")
        self.assertEqual(status, 200)
        results = json.loads(raw)["results"]
        self.assertEqual([result["group"] for result in results], ["b", "a"])
        beta, alpha = results
        self.assertEqual(beta["summary"], {
            "cases": 2, "events": 10, "activities": 2,
            "total_transitions": 3, "visible_transitions": 2,
        })
        self.assertEqual(alpha["summary"], {
            "cases": 3, "events": 7, "activities": 3,
            "total_transitions": 2, "visible_transitions": 1,
        })
        self.assertEqual(beta["transitions"][0], {
            "source": "Acceder A", "target": "Acceder B", "frequency": 4, "cases": 1,
        })
        self.assertEqual(alpha["transitions"][0], {
            "source": "Acceder A", "target": "Acceder B", "frequency": 3, "cases": 2,
        })
        self.assertEqual(beta["transitions"][0]["cases"] / beta["summary"]["cases"], 1 / 2)
        self.assertEqual(alpha["transitions"][0]["cases"] / alpha["summary"]["cases"], 2 / 3)
        self.assertEqual(edge_frequencies(beta["svg"]), [3, 4])
        self.assertEqual(edge_frequencies(alpha["svg"]), [3])
        self.assertEqual(self.__class__.fetches, 1)
        for case in range(1, 6):
            self.assertNotIn(str(UUID(int=case)).encode(), raw)

    def test_compare_preserves_one_empty_side_and_returns_two_zeros_when_both_empty(self):
        self.__class__.statements = game(1, "a", "AB")
        status, _, body = self.request({"groups": ["missing", "a"]}, "format=json&compare=true")
        self.assertEqual(status, 200)
        empty, present = json.loads(body)["results"]
        self.assertEqual(empty, {"group": "missing", "summary": ZERO_SUMMARY,
                                 "svg": None, "transitions": []})
        self.assertEqual(present["group"], "a")
        self.assertEqual(present["summary"]["cases"], 1)
        self.assertEqual(edge_frequencies(present["svg"]), [1])
        self.assertEqual(self.__class__.fetches, 1)
        status, _, body = self.request({"groups": ["missing", "also-missing"]},
                                       "format=json&compare=true")
        self.assertEqual(status, 200)
        for result in json.loads(body)["results"]:
            self.assertEqual(result["summary"], ZERO_SUMMARY)
            self.assertIsNone(result["svg"])
            self.assertEqual(result["transitions"], [])

    def test_compare_uses_common_date_bounds_without_clipping_and_common_threshold(self):
        boundary = NOW + timedelta(microseconds=500_000)
        self.__class__.statements = (
            game(1, "a", "AB") + game(2, "a", "AC", boundary)
            + game(3, "b", "AB") + game(4, "b", "AZ", boundary)
        )
        filters = {"groups": ["a", "b"], "start": NOW.isoformat(),
                   "end": boundary.isoformat(), "threshold": 1}
        status, _, raw = self.request(filters, "format=json&compare=true")
        self.assertEqual(status, 200)
        for result in json.loads(raw)["results"]:
            self.assertEqual(result["summary"], {
                "cases": 1, "events": 2, "activities": 2,
                "total_transitions": 1, "visible_transitions": 1,
            })
            self.assertEqual(result["transitions"][0]["frequency"], 1)
            self.assertIn("Acceder B", result["svg"])
        filters["threshold"] = 2
        status, _, raw = self.request(filters, "format=json&compare=true")
        self.assertEqual(status, 200)
        for result in json.loads(raw)["results"]:
            self.assertEqual(result["summary"]["cases"], 1)
            self.assertEqual(result["summary"]["total_transitions"], 1)
            self.assertEqual(result["summary"]["visible_transitions"], 0)
            self.assertEqual(result["transitions"], [])
            self.assertIsInstance(result["svg"], str)

    def test_invalid_comparisons_fail_before_lrs_and_false_keeps_aggregation(self):
        invalid = [
            ({"groups": ["a", "b"]}, "compare=true"),
            ({"groups": []}, "format=json&compare=true"),
            ({"groups": ["a"]}, "format=json&compare=true"),
            ({"groups": ["a", "a"]}, "format=json&compare=true"),
            ({"groups": ["a", "b", "c"]}, "format=json&compare=true"),
            ({"groups": ["a", "b"]}, "format=json&compare=invalid"),
        ]
        for filters, query in invalid:
            with self.subTest(filters=filters, query=query):
                self.assertEqual(self.request(filters, query)[0], 422)
        self.assertEqual(self.__class__.fetches, 0)
        self.__class__.statements = game(1, "a", "AB") + game(2, "b", "AB")
        status, _, raw = self.request({"groups": ["a", "b"]}, "format=json&compare=false")
        self.assertEqual(status, 200)
        results = json.loads(raw)["results"]
        self.assertEqual(len(results), 1)
        self.assertIsNone(results[0]["group"])
        self.assertEqual(results[0]["summary"]["cases"], 2)
        self.assertEqual(results[0]["transitions"][0]["frequency"], 2)


if __name__ == "__main__":
    unittest.main()
