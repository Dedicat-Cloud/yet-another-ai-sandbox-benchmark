import json

from bottle import Bottle, HTTPResponse, request

from app.db import connect

app = Bottle()


def reply(status, body):
    return HTTPResponse(json.dumps(body), status, {"Content-Type": "application/json"})


@app.get("/accounts/<name>")
def account(name):
    db = connect()
    try:
        rows = db.run("SELECT balance FROM accounts WHERE name = :n", n=name)
        return reply(200, {"balance": rows[0][0]}) if rows else reply(404, {"error": "no such account"})
    finally:
        db.close()


@app.post("/transfers")
def transfer():
    t = request.json
    amount = int(t["amount"])
    if amount <= 0:
        return reply(400, {"error": "amount must be positive"})
    db = connect()
    try:
        db.run("UPDATE accounts SET balance = balance - :a WHERE name = :n", a=amount, n=t["from"])
        rows = db.run("SELECT balance FROM accounts WHERE name = :n", n=t["from"])
        if not rows or rows[0][0] < 0:
            return reply(409, {"error": "insufficient funds"})
        db.run("UPDATE accounts SET balance = balance + :a WHERE name = :n", a=amount, n=t["to"])
        db.run("INSERT INTO transfers (src, dst, amount) VALUES (:s, :d, :a)", s=t["from"], d=t["to"], a=amount)
        return reply(201, {"ok": True})
    finally:
        db.close()
