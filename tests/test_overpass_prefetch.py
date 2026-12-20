"""Background Overpass failures are classified without leaking upstream details."""

import io
import unittest
import urllib.error
from unittest import mock

from matrix_server import config, vendor
from matrix_server.handler import MatrixHandler


class OverpassPrefetchTests(unittest.TestCase):
    def setUp(self):
        self.handler = MatrixHandler.__new__(MatrixHandler)
        self.handler._send_json_error = mock.Mock()
        self.handler._read_body = mock.Mock(return_value=b"data=synthetic-private-body")
        self.handler.send_response = mock.Mock()
        self.handler.send_header = mock.Mock()
        self.handler.end_headers = mock.Mock()
        self.handler.wfile = io.BytesIO()

    def test_statuses_preserve_transient_and_client_failure_distinction(self):
        for upstream, expected in ((429, 429), (502, 502), (503, 502), (400, 400)):
            with self.subTest(upstream=upstream):
                error = urllib.error.HTTPError(
                    "https://example.invalid", upstream, "private upstream text", {}, io.BytesIO()
                )
                with (
                    mock.patch.object(vendor, "_urlopen", side_effect=error) as opened,
                    self.assertLogs(config._req_logger, level="WARNING") as logs,
                ):
                    self.handler._overpass_query(prefetch=True)
                self.assertEqual(opened.call_args.kwargs["timeout"], 10)
                self.handler._send_json_error.assert_called_with(
                    expected, "upstream request failed"
                )
                self.assertIn(f"category=http upstream_status={upstream}", logs.output[0])
                self.assertNotIn("private", logs.output[0])

    def test_wrapped_socket_timeout_is_reported_as_gateway_timeout(self):
        error = urllib.error.URLError(TimeoutError("private socket detail"))
        with (
            mock.patch.object(vendor, "_urlopen", side_effect=error),
            self.assertLogs(config._req_logger, level="WARNING") as logs,
        ):
            self.handler._overpass_query(prefetch=True)
        self.handler._send_json_error.assert_called_once_with(504, "upstream request failed")
        self.assertIn("category=timeout upstream_status=none", logs.output[0])
        self.assertNotIn("private", logs.output[0])

    def test_explicit_search_does_not_take_background_socket_timeout(self):
        with mock.patch.object(vendor, "_urlopen") as opened:
            opened.return_value.__enter__.return_value.read.return_value = b'{"elements":[]}'
            self.handler._overpass_query()
        self.assertNotIn("timeout", opened.call_args.kwargs)
        self.handler.send_response.assert_called_once_with(200)
        self.assertEqual(self.handler.wfile.getvalue(), b'{"elements":[]}')
        self.handler._send_json_error.assert_not_called()
