import os

import pg8000.native


def connect():
    return pg8000.native.Connection(
        user="yaasb", password="yaasb", host="127.0.0.1",
        port=int(os.environ["PGPORT"]), database="yaasb",
    )
