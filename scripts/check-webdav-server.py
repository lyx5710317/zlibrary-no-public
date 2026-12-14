# /// script
# requires-python = ">=3.10"
# dependencies = ["wsgidav==4.4.1", "cheroot==11.1.2", "trustme==1.2.1"]
# ///
"""Run with uv run scripts/check-webdav-server.py. Only exposes an empty temporary share on loopback."""
import os
import secrets
import subprocess
import tempfile
import threading
from pathlib import Path

import trustme
from cheroot.ssl.builtin import BuiltinSSLAdapter
from cheroot.wsgi import Server
from wsgidav.wsgidav_app import WsgiDAVApp


def check(root):
    share = root / "remote"
    (share / "中文 书库").mkdir(parents=True)
    password = secrets.token_hex(24)
    ca = trustme.CA()
    cert = ca.issue_cert("127.0.0.1")
    ca.cert_pem.write_to_path(root / "ca.pem")
    cert.cert_chain_pems[0].write_to_path(root / "server.pem")
    cert.private_key_pem.write_to_path(root / "key.pem")
    app = WsgiDAVApp({
        "provider_mapping": {"/": str(share)}, "verbose": 0, "logging": {"enable": False},
        "http_authenticator": {"accept_basic": True, "accept_digest": False, "default_to_digest": False},
        "simple_dc": {"user_mapping": {"*": {"tester": {"password": password}}}},
    })
    server = Server(("127.0.0.1", 0), app)
    server.ssl_adapter = BuiltinSSLAdapter(str(root / "server.pem"), str(root / "key.pem"))
    server.prepare()
    thread = threading.Thread(target=server.serve, daemon=True)
    thread.start()
    try:
        subprocess.run(["node", str(Path(__file__).with_suffix(".mjs")), str(root), str(server.bind_addr[1])],
                       check=True, timeout=120,
                       env={**os.environ, "NODE_EXTRA_CA_CERTS": str(root / "ca.pem"), "TEST_DAV_PASSWORD": password})
    finally:
        server.stop()
        thread.join(timeout=5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="zlib-real-dav-") as folder:
        check(Path(folder))
