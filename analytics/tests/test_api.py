import json
import socket
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import UUID
from xml.etree import ElementTree

import uvicorn

from viewer.app import create_app
from viewer.lrs import LRSError

GROUP_IRI = "https://promptzilla.uca.es/xapi/vocab/extensions/group"
SEQ_IRI = "https://promptzilla.uca.es/xapi/vocab/extensions/seq"


def fixture(case: int, group: str, seq: int, day: int, activity: str) -> dict:
    return {
        "id": str(UUID(int=case * 100 + seq)),
        "context": {
            "platform": "Promptzilla",
            "registration": str(UUID(int=case)),
            "extensions": {GROUP_IRI: group, SEQ_IRI: seq},
        },
        "timestamp": f"2026-01-{day:02d}T12:00:00Z",
        "verb": {"id": "https://example.test/verb", "display": {"es": "Acceder"}},
        "object": {"id": f"https://example.test/{activity}",
                   "definition": {"name": {"es": activity}}},
    }


class APITests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        def fetch():
            if cls.upstream_error:
                raise LRSError("Valor interno que no debe llegar al cliente.")
            return [fixture(1, "aula-a", 1, 1, "Inicio"),
                    fixture(1, "aula-a", 2, 2, "Juego"),
                    fixture(2, "aula-b", 1, 2, "Inicio"),
                    fixture(2, "aula-b", 2, 2, "Juego")]

        cls.upstream_error = False
        cls.sock = socket.socket()
        cls.sock.bind(("127.0.0.1", 0))
        cls.port = cls.sock.getsockname()[1]
        cls.server = uvicorn.Server(uvicorn.Config(create_app(fetch), log_level="error"))
        cls.thread = threading.Thread(target=cls.server.run, kwargs={"sockets": [cls.sock]},
                                      daemon=True)
        cls.addClassCleanup(cls.stop_server)
        cls.thread.start()
        deadline = time.monotonic() + 5
        while not cls.server.started and time.monotonic() < deadline:
            time.sleep(0.01)
        if not cls.server.started:
            raise RuntimeError("No arrancó el servidor de pruebas.")

    @classmethod
    def stop_server(cls):
        cls.server.should_exit = True
        cls.thread.join(timeout=5)
        cls.sock.close()

    def request(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        request = Request(f"http://127.0.0.1:{self.port}{path}", data=data,
                          headers={"Content-Type": "application/json"})
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()

    def test_group_catalog_and_graph_for_two_groups(self):
        status, _, body = self.request("/api/groups")
        self.assertEqual(status, 200)
        self.assertEqual({group["id"] for group in json.loads(body)["groups"]},
                         {"aula-a", "aula-b"})
        status, headers, body = self.request("/api/dfg", {
            "groups": ["aula-a", "aula-b"], "threshold": 2,
        })
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "image/svg+xml")
        self.assertEqual(headers["Cache-Control"], "no-store")
        svg = ElementTree.fromstring(body)
        self.assertEqual(len(svg.findall(".//{*}g[@class='edge']")), 1)
        self.assertIn(b">2</text>", body)

    def test_interval_selects_complete_trace_by_start_and_returns_empty(self):
        status, _, body = self.request("/api/dfg", {
            "groups": ["aula-a"], "end": "2026-01-02T00:00:00Z",
        })
        self.assertEqual(status, 200)
        self.assertIn(b"Juego", body)
        status, _, body = self.request("/api/dfg", {
            "groups": ["aula-a"], "start": "2026-01-02T00:00:00Z",
        })
        self.assertEqual((status, body), (204, b""))

    def test_rejects_bad_threshold_and_reversed_interval(self):
        for body in ({"threshold": 0}, {"threshold": True}, {"groups": ["grupo inválido"]},
                     {"start": 10}, {"start": "2026-01-01T10:00:00"},
                     {"start": "2026-01-02T00:00:00Z", "end": "2026-01-01T00:00:00Z"}):
            with self.subTest(body=body):
                self.assertEqual(self.request("/api/dfg", body)[0], 422)

    def test_reports_upstream_error_without_forwarding_details(self):
        self.__class__.upstream_error = True
        try:
            status, _, body = self.request("/api/groups")
            self.assertEqual(status, 502)
            self.assertNotIn(b"Valor interno", body)
        finally:
            self.__class__.upstream_error = False
