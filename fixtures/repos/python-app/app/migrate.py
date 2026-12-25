"""Applies migrations/*.sql in order, once each."""
import pathlib

from app.db import connect


def main():
    db = connect()
    db.run("CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)")
    done = {r[0] for r in db.run("SELECT name FROM migrations")}
    for f in sorted(pathlib.Path("migrations").glob("*.sql")):
        if f.name in done:
            continue
        db.run("BEGIN")
        for statement in filter(str.strip, f.read_text().split(";")):
            db.run(statement)
        db.run("INSERT INTO migrations VALUES (:n)", n=f.name)
        db.run("COMMIT")
        print("applied", f.name)
    db.close()


if __name__ == "__main__":
    main()
