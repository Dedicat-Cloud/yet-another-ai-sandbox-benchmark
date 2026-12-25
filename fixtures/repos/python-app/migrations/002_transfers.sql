CREATE TABLE transfers (
  id serial PRIMARY KEY,
  src text NOT NULL REFERENCES accounts (name),
  dst text NOT NULL REFERENCES accounts (name),
  amount integer NOT NULL CHECK (amount > 0),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transfers_src ON transfers (src)
