"""Pruebas sintéticas del cliente; no conectan con servicios reales."""

import base64
import http.client
import io
import json
import ssl
import unittest
import urllib.error
import urllib.parse
import urllib.request
from email.message import Message
from unittest.mock import Mock, patch

from viewer.lrs import LRSClient, LRSError


BASE = "https://lrs.example.test/xapi"


class FakeResponse(io.BytesIO):
    def __init__(self, value=None, *, body=None, headers=None, status=200, url=None):
        if body is None:
            body = json.dumps(value).encode("utf-8")
        super().__init__(body)
        self.headers = Message()
        for key, value in (headers or {"Content-Type": "application/json"}).items():
            self.headers[key] = value
        self.status = status
        self.url = url

    def getcode(self):
        return self.status

    def geturl(self):
        return self.url


def client_with_pages(*pages, **limits):
    client = LRSClient(BASE, "synthetic-key", "synthetic-secret", **limits)
    pending = iter(pages)

    def open_page(request, *, timeout):
        response = next(pending)
        if isinstance(response, Exception):
            raise response
        if response.url is None:
            response.url = request.full_url
        return response

    client._opener = Mock()
    client._opener.open.side_effect = open_page
    return client


class LRSClientTests(unittest.TestCase):
    def test_reads_pages_preserves_ids_and_duplicates_and_sends_backend_headers(self):
        statement = {"id": "synthetic-statement", "context": {"registration": "synthetic-case"}}
        client = client_with_pages(
            FakeResponse({"statements": [statement], "more": "/xapi/statements/more?cursor=two"}),
            FakeResponse({"statements": [statement], "more": ""}),
        )
        self.assertEqual(client.fetch_statements(), [statement, statement])
        calls = client._opener.open.call_args_list
        self.assertEqual(len(calls), 2)
        first_request = calls[0].args[0]
        self.assertEqual(first_request.get_method(), "GET")
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(first_request.full_url).query),
                         {"limit": ["1000"], "ascending": ["true"]})
        auth = base64.b64encode(b"synthetic-key:synthetic-secret").decode("ascii")
        for call in calls:
            request = call.args[0]
            self.assertEqual(request.get_header("Authorization"), "Basic " + auth)
            self.assertEqual(request.get_header("X-experience-api-version"), "1.0.3")
            self.assertGreater(call.kwargs["timeout"], 0)
            self.assertLessEqual(call.kwargs["timeout"], 10)

    def test_accepts_parameter_relative_and_same_origin_absolute_cursors(self):
        for more in ("?cursor=two", "statements/more?cursor=two", BASE + "/statements/more/two"):
            with self.subTest(more=more):
                client = client_with_pages(
                    FakeResponse({"statements": [], "more": more}),
                    FakeResponse({"statements": [], "more": ""}),
                )
                self.assertEqual(client.fetch_statements(), [])
                self.assertEqual(client._opener.open.call_count, 2)

    def test_accepts_empty_result_and_missing_more(self):
        client = client_with_pages(FakeResponse({"statements": []}))
        self.assertEqual(client.fetch_statements(), [])

    def test_rejects_untrusted_pagination_before_second_request(self):
        candidates = (
            "https://other.example.test/xapi/statements",
            "//other.example.test/xapi/statements",
            "http://lrs.example.test/xapi/statements",
            "https://lrs.example.test:444/xapi/statements",
            "https://user:password@lrs.example.test/xapi/statements",
            "/admin", "/xapi/statements-extra", "/xapi/statements/other",
            "/xapi/statements/../admin", "/xapi/statements/%2e%2e/admin",
            "/xapi/statements/more#fragment", "\n/xapi/statements/more",
            "/xapi/statements\\more", "https://[malformed/xapi/statements/more",
        )
        for more in candidates:
            with self.subTest(more=more):
                client = client_with_pages(FakeResponse({"statements": [], "more": more}))
                with self.assertRaises(LRSError):
                    client.fetch_statements()
                self.assertEqual(client._opener.open.call_count, 1)

    def test_rejects_pagination_cycles(self):
        more = "/xapi/statements/more?cursor=same"
        client = client_with_pages(
            FakeResponse({"statements": [], "more": more}),
            FakeResponse({"statements": [], "more": more}),
        )
        with self.assertRaisesRegex(LRSError, "repetido"):
            client.fetch_statements()
        self.assertEqual(client._opener.open.call_count, 2)

    def test_page_and_event_limits_fail_without_partial_success(self):
        client = client_with_pages(
            FakeResponse({"statements": [{"id": "one"}], "more": "?cursor=two"}), max_pages=1
        )
        with self.assertRaisesRegex(LRSError, "páginas"):
            client.fetch_statements()
        self.assertEqual(client._opener.open.call_count, 1)
        client = client_with_pages(FakeResponse({"statements": [{"id": "one"}, {"id": "two"}]}), max_events=1)
        with self.assertRaisesRegex(LRSError, "eventos"):
            client.fetch_statements()

    def test_exact_event_and_byte_limits_succeed(self):
        body = b'{"statements":[{"id":"one"}]}'
        client = client_with_pages(FakeResponse(body=body), max_events=1,
                                   max_response_bytes=len(body), max_total_bytes=len(body))
        self.assertEqual(client.fetch_statements(), [{"id": "one"}])

    def test_streamed_page_byte_limit_and_total_byte_limit(self):
        client = client_with_pages(FakeResponse({"statements": []}), max_response_bytes=2)
        with self.assertRaisesRegex(LRSError, "bytes por página"):
            client.fetch_statements()
        first = json.dumps({"statements": [], "more": "?cursor=two"}).encode()
        second = json.dumps({"statements": []}).encode()
        client = client_with_pages(FakeResponse(body=first), FakeResponse(body=second),
                                   max_total_bytes=len(first) + len(second) - 1)
        with self.assertRaisesRegex(LRSError, "bytes totales"):
            client.fetch_statements()

    def test_content_length_is_checked_before_read_and_after_eof(self):
        for content_length, error in (("100", "bytes por página"), ("-1", "longitud"),
                                      ("invalid", "longitud"), ("2", "longitud")):
            with self.subTest(length=content_length):
                client = client_with_pages(FakeResponse({"statements": []}, headers={
                    "Content-Type": "application/json", "Content-Length": content_length
                }), max_response_bytes=50)
                with self.assertRaisesRegex(LRSError, error):
                    client.fetch_statements()

    def test_rejects_non_json_compressed_and_structurally_invalid_responses(self):
        values = ([], {}, {"statements": {}}, {"statements": [1]},
                  {"statements": [], "more": None}, {"statements": [], "more": []})
        for value in values:
            with self.subTest(value=value):
                with self.assertRaises(LRSError):
                    client_with_pages(FakeResponse(value)).fetch_statements()
        for response in (
            FakeResponse(body=b"not json"), FakeResponse(body=b'{"statements":[],"value":NaN}'),
            FakeResponse(body=b"\xff"),
            FakeResponse({}, headers={"Content-Type": "text/html"}),
            FakeResponse({}, headers={"Content-Type": "application/json", "Content-Encoding": "gzip"}),
        ):
            with self.subTest(response=response):
                with self.assertRaises(LRSError):
                    client_with_pages(response).fetch_statements()

    def test_network_and_http_errors_do_not_expose_details(self):
        private_detail = "SYNTHETIC-PRIVATE-DETAIL"
        errors = (
            urllib.error.URLError(private_detail),
            TimeoutError(private_detail),
            http.client.IncompleteRead(private_detail.encode()),
            urllib.error.HTTPError(BASE, 401, private_detail, {}, io.BytesIO(private_detail.encode())),
        )
        for error in errors:
            with self.subTest(error=type(error).__name__):
                with self.assertRaises(LRSError) as caught:
                    client_with_pages(error).fetch_statements()
                self.assertNotIn(private_detail, str(caught.exception))
                self.assertNotIn("synthetic-secret", str(caught.exception))

    def test_total_time_limit_stops_before_request(self):
        client = client_with_pages(FakeResponse({"statements": []}), max_total_seconds=1)
        with patch("viewer.lrs.time.monotonic", side_effect=[0, 2]):
            with self.assertRaisesRegex(LRSError, "tiempo total"):
                client.fetch_statements()
        client._opener.open.assert_not_called()

    def test_timeout_during_body_does_not_return_partial_statements(self):
        client = client_with_pages(FakeResponse({"statements": []}), max_total_seconds=1)
        with patch("viewer.lrs.time.monotonic", side_effect=[0, 0, 0, 0, 2]):
            with self.assertRaisesRegex(LRSError, "tiempo total"):
                client.fetch_statements()

    def test_tls_verification_and_redirect_blocking_are_enabled(self):
        with patch("viewer.lrs.urllib.request.build_opener") as builder:
            LRSClient(BASE, "synthetic-key", "synthetic-secret")
        handlers = builder.call_args.args
        https = next(handler for handler in handlers if isinstance(handler, urllib.request.HTTPSHandler))
        self.assertEqual(https._context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(https._context.check_hostname)
        redirect = next(handler for handler in handlers if isinstance(handler, urllib.request.HTTPRedirectHandler))
        for code in (301, 302, 303, 307, 308):
            with self.subTest(code=code):
                with self.assertRaisesRegex(LRSError, "redirección"):
                    redirect.redirect_request(None, None, code, "ignored", {}, "https://other.example.test")

    def test_http_is_only_allowed_for_loopback_and_compose_lrs(self):
        for endpoint in ("http://localhost:8081/xapi", "http://127.0.0.1:8081/xapi",
                         "http://[::1]:8081/xapi", "http://lrs:8080/xapi"):
            with self.subTest(endpoint=endpoint):
                LRSClient(endpoint, "synthetic-key", "synthetic-secret")
        for endpoint in ("http://192.0.2.1/xapi", "http://127.0.0.1.example.test/xapi",
                         "ftp://localhost/xapi", "https://user:secret@example.test/xapi",
                         "https://example.test/xapi?token=synthetic", "https://example.test/xapi#fragment",
                         "https://example.test/xapi/../admin", "https://example.test/xapi/%2fadmin"):
            with self.subTest(endpoint=endpoint):
                with self.assertRaises(LRSError):
                    LRSClient(endpoint, "synthetic-key", "synthetic-secret")

    def test_configuration_limits_and_authentication_are_validated(self):
        invalid = ({"timeout": 0}, {"timeout": float("inf")}, {"max_pages": True},
                   {"max_events": -1}, {"max_response_bytes": 0}, {"max_total_bytes": "1"},
                   {"max_total_seconds": float("nan")}, {"page_size": 1001})
        for limits in invalid:
            with self.subTest(limits=limits):
                with self.assertRaises(LRSError):
                    LRSClient(BASE, "synthetic-key", "synthetic-secret", **limits)
        for key, secret in (("", "synthetic"), ("synthetic", ""), ("bad:key", "synthetic"),
                            ("bad\nkey", "synthetic")):
            with self.assertRaises(LRSError):
                LRSClient(BASE, key, secret)


if __name__ == "__main__":
    unittest.main()
