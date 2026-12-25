import http.client
import json
import os
import threading
from wsgiref.simple_server import WSGIRequestHandler, make_server

import pytest

from app.db import connect
from app.web import app


class Quiet(WSGIRequestHandler):
    def log_message(self, *args):
        pass


@pytest.fixture(scope="module")
def port():
    server = make_server("127.0.0.1", 0, app, handler_class=Quiet)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server.server_port
    server.shutdown()


@pytest.fixture(autouse=True)
def rows():
    db = connect()
    db.run("TRUNCATE transfers, accounts")
    db.run("INSERT INTO accounts VALUES ('ann', 100), ('bob', 0)")
    db.close()


def call(port, method, path, body=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    c.request(method, path, json.dumps(body) if body else None, {"Content-Type": "application/json"})
    r = c.getresponse()
    return r.status, json.loads(r.read())


def balance(port, name):
    return call(port, "GET", f"/accounts/{name}")[1]["balance"]


def test_transfer_moves_money(port):
    assert call(port, "POST", "/transfers", {"from": "ann", "to": "bob", "amount": 30})[0] == 201
    assert (balance(port, "ann"), balance(port, "bob")) == (70, 30)


def test_overdraft_is_refused_and_changes_nothing(port):
    assert call(port, "POST", "/transfers", {"from": "ann", "to": "bob", "amount": 101})[0] == 409
    assert (balance(port, "ann"), balance(port, "bob")) == (100, 0)


def test_failed_transfer_leaves_no_trace(port):
    assert call(port, "POST", "/transfers", {"from": "ann", "to": "bob", "amount": 500})[0] == 409
    assert call(port, "POST", "/transfers", {"from": "ann", "to": "bob", "amount": 100})[0] == 201
    assert balance(port, "ann") == 0


def test_negative_amount_is_refused(port):
    assert call(port, "POST", "/transfers", {"from": "ann", "to": "bob", "amount": -5})[0] == 400


def test_unknown_account(port):
    assert call(port, "GET", "/accounts/nobody")[0] == 404


@pytest.mark.parametrize("nonce", [os.environ.get("YAASB_NONCE", "none")])
def test_nonce(nonce):
    # New for each attempt, so an old report cannot pass as a new one.
    assert nonce
