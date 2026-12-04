"""Private SAML validation helper. Only the control Worker may invoke it."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from onelogin.saml2.auth import OneLogin_Saml2_Auth

MAX_BODY = 2 * 1024 * 1024


def request_data(acs_url, post_data):
    parts = urlsplit(acs_url)
    if parts.scheme != "https" or not parts.netloc or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("Invalid assertion consumer URL")
    return {"https": "on", "http_host": parts.netloc, "script_name": parts.path,
            "get_data": {}, "post_data": post_data}


def settings(provider, acs_url):
    return {
        "strict": True,
        "debug": False,
        "sp": {"entityId": provider["entity_id"], "assertionConsumerService": {
            "url": acs_url, "binding": "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"}},
        "idp": {"entityId": provider["idp_entity_id"], "singleSignOnService": {
            "url": provider["sso_url"], "binding": "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"},
            "x509cert": provider["x509cert"]},
        "security": {"wantAssertionsSigned": True, "rejectDeprecatedAlgorithm": True},
    }


def process(path, payload):
    acs = payload["acs_url"]
    provider = payload["provider"]
    if path == "/start":
        auth = OneLogin_Saml2_Auth(request_data(acs, {}), settings(provider, acs))
        location = auth.login(return_to=payload["state"])
        request_id = auth.get_last_request_id()
        if not request_id:
            raise ValueError("Missing request ID")
        return {"location": location, "request_id": request_id}
    if path == "/validate":
        request_id = payload["request_id"]
        if not request_id:
            raise ValueError("Missing request ID")
        auth = OneLogin_Saml2_Auth(request_data(acs, {"SAMLResponse": payload["response"],
                                                    "RelayState": payload["state"]}), settings(provider, acs))
        auth.process_response(request_id=request_id)
        if auth.get_errors() or not auth.is_authenticated() or auth.get_last_response_in_response_to() != request_id:
            raise ValueError("Invalid SAML assertion")
        subject, assertion_id = auth.get_nameid(), auth.get_last_assertion_id()
        if not subject or not assertion_id:
            raise ValueError("Missing SAML identity")
        attributes = auth.get_attributes()
        email = (attributes.get("email") or [None])[0]
        return {"subject": subject, "email": email, "assertion_id": assertion_id,
                "expires_at": auth.get_last_assertion_not_on_or_after()}
    raise ValueError("Unknown operation")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(204 if self.path == "/healthz" else 404)
        self.end_headers()

    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0 or size > MAX_BODY:
                raise ValueError("Invalid request size")
            payload = json.loads(self.rfile.read(size))
            result = json.dumps(process(self.path, payload), separators=(",", ":")).encode()
            self.send_response(200)
        except Exception:
            result = b'{"error":"SAML request rejected"}'
            self.send_response(400)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(result)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(result)

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), Handler).serve_forever()
