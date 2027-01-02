"""Only the app's own page may drive the local server."""

import http.client
import os
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

from matrix_server import config
from matrix_server.handler import MatrixHandler


class LocalRequestTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = os.path.join(tmp.name, "matrix-data.json")
        patcher = mock.patch.object(config, "DATA_FILE", self.data)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), MatrixHandler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_address[1]
        self.local = f"localhost:{self.port}"

    def request(self, method, host, origin=None, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        self.addCleanup(conn.close)
        headers = {"Host": host}
        if origin:
            headers["Origin"] = origin
        conn.request(method, "/api/data", body=body, headers=headers)
        return conn.getresponse().status

    def test_own_page_and_local_clients_are_served(self):
        self.assertEqual(self.request("GET", self.local), 200)
        self.assertEqual(self.request("GET", f"127.0.0.1:{self.port}"), 200)
        self.assertEqual(self.request("POST", self.local, f"http://{self.local}", "{}"), 200)
        self.assertEqual(self.request("POST", self.local, body="{}"), 200)

    def test_foreign_host_is_refused(self):
        self.assertEqual(self.request("GET", f"evil.example:{self.port}"), 403)

    def test_foreign_origin_write_changes_nothing(self):
        for origin in ("http://evil.example", "null"):
            self.assertEqual(self.request("POST", self.local, origin, "{}"), 403)
        self.assertEqual(self.request("DELETE", self.local, "http://evil.example"), 403)
        self.assertFalse(os.path.exists(self.data))

    def test_listed_proxy_host_is_served(self):
        name = "nas.example.ts.net:8443"
        with mock.patch.dict(os.environ, {"MATRIX_ALLOWED_HOSTS": f" {name} "}):
            self.assertEqual(self.request("GET", name), 200)
            self.assertEqual(self.request("POST", name, f"https://{name}", "{}"), 200)
        self.assertEqual(self.request("GET", name), 403)


if __name__ == "__main__":
    unittest.main()
