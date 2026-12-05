import unittest
from datetime import datetime, timezone
from xml.etree import ElementTree

from viewer.graph import discover_graph, render_svg
from viewer.traces import Event, Trace

NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)
SVG = {"svg": "http://www.w3.org/2000/svg"}


class GraphTests(unittest.TestCase):
    def trace(self, case, activities):
        return Trace(case_id=case, group="demo", started_at=NOW, events=tuple(
            Event(activity=activity, label=activity, timestamp=NOW)
            for activity in activities
        ))

    def test_count_repeated_edges_and_keep_case_boundaries(self):
        model = discover_graph([self.trace("one", "ABAB"), self.trace("two", "ACB"),
                                self.trace("three", "DD"), self.trace("four", "Z")])
        self.assertEqual(model.edges, {
            ("A", "B"): 2, ("B", "A"): 1, ("A", "C"): 1,
            ("C", "B"): 1, ("D", "D"): 1,
        })
        svg = ElementTree.fromstring(render_svg(model, 2))
        edges = svg.findall(".//svg:g[@class='edge']", SVG)
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0].find("svg:text", SVG).text, "2")
        self.assertIn("Z", [item.text for item in svg.findall(".//svg:text", SVG)])

    def test_no_visible_edges_and_label_escaping(self):
        label = '<script>alert("demo")</script> & ' + chr(92) + 'N'
        model = discover_graph([self.trace("one", [label])])
        svg = ElementTree.fromstring(render_svg(model, 10))
        self.assertFalse(svg.findall(".//svg:script", SVG))
        self.assertFalse(svg.findall(".//svg:g[@class='edge']", SVG))
        self.assertIn(label, [item.text for item in svg.findall(".//svg:text", SVG)])
