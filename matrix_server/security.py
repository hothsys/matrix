"""Host and Origin checks, so only the app's own page can drive the local server.

Binding to 127.0.0.1 keeps other machines out, but not other web pages open in the
same browser. The Host check blocks DNS rebinding and the Origin check blocks
cross-site writes.
"""

import os

LOCAL_HOSTS = ("localhost", "127.0.0.1", "[::1]")
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def allowed_hosts(port):
    """The localhost forms for this port, plus MATRIX_ALLOWED_HOSTS (a reverse proxy)."""
    extra = os.environ.get("MATRIX_ALLOWED_HOSTS", "").split(",")
    local = {f"{host}:{port}" for host in LOCAL_HOSTS}
    return local | {host.strip().lower() for host in extra if host.strip()}


def allows_request(method, headers, port):
    hosts = headers.get_all("Host", [])
    if len(hosts) != 1 or hosts[0].lower() not in allowed_hosts(port):
        return False
    if method in SAFE_METHODS:
        return True
    # Browsers always send Origin on a cross-site write; a missing one is a local
    # non-browser client.
    origins = headers.get_all("Origin", [])
    if not origins:
        return True
    host = hosts[0].lower()
    return len(origins) == 1 and origins[0].lower() in {f"http://{host}", f"https://{host}"}
