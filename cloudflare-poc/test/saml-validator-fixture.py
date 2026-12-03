"""Run with the pinned upstream signed SAML fixture mounted as saml_fixtures.py."""
import sys

sys.path.insert(0, "/app")
from main import process
from saml_fixtures import ACS_URL, IDP_ENTITY_ID, OTHER_SP_ACS_URL, SP_ENTITY_ID, make_idp_keypair, saml_response

key, cert = make_idp_keypair()
provider = {"entity_id": SP_ENTITY_ID, "idp_entity_id": IDP_ENTITY_ID, "sso_url": "https://idp.test/sso", "x509cert": cert}
request_id = "ONELOGIN_request1"
valid, assertion_id = saml_response(key, cert, in_response_to=request_id)
payload = {"provider": provider, "acs_url": ACS_URL, "state": "fixture-state", "request_id": request_id, "response": valid}
started = process("/start", payload)
assert started["request_id"] and started["location"].startswith("https://idp.test/sso?")
identity = process("/validate", payload)
assert identity["subject"] == "user@example.com" and identity["assertion_id"] == assertion_id
other_key, other_cert = make_idp_keypair()
for invalid in [
    saml_response(key, cert, recipient=OTHER_SP_ACS_URL)[0],
    saml_response(key, cert, audience="https://untrusted.example")[0],
    saml_response(key, cert, response_in_response_to=None)[0],
    saml_response(key, cert, sign_assertion=False, sign_response=True)[0],
    saml_response(other_key, other_cert)[0],
    saml_response(key, cert, lifetime=-600)[0],
]:
    try:
        process("/validate", {**payload, "response": invalid})
    except Exception:
        continue
    raise AssertionError("Untrusted assertion was accepted")
print("Signed SAML acceptance and six rejection cases passed")
