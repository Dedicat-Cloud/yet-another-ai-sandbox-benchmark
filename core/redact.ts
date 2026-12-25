/** Replaces secret values, plus common token shapes, in anything we log or store. */
const TOKEN_SHAPES: RegExp[] = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:e2b|dtn|ibk|ibo[ar]?|ss_live|isorun_live|ak|as|sk|vcp|vck|boat|fs)_[A-Za-z0-9_-]{12,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g,
];
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/;

export class Redactor {
  private readonly secrets: string[];
  constructor(secrets: Iterable<string>) {
    const all = new Set<string>();
    for (const s of secrets) {
      if (s.length < 6) continue;
      all.add(s);
      all.add(encodeURIComponent(s));
      all.add(Buffer.from(s).toString('base64'));
      all.add(JSON.stringify(s).slice(1, -1));
    }
    this.secrets = [...all].sort((a, b) => b.length - a.length);
  }

  /** Every env value whose name looks secret, plus the ones adapters declare. */
  static fromEnv(env: NodeJS.ProcessEnv, declared: Iterable<string> = []): Redactor {
    const names = new Set(declared);
    for (const k of Object.keys(env)) if (SECRET_NAME.test(k)) names.add(k);
    return new Redactor([...names].map((n) => env[n]).filter((v): v is string => !!v));
  }

  text(s: string): string {
    let out = s;
    for (const v of this.secrets) out = out.replaceAll(v, '[REDACTED]');
    for (const re of TOKEN_SHAPES) out = out.replace(re, '[REDACTED]');
    return out;
  }

  deep<T>(v: T): T {
    if (typeof v === 'string') return this.text(v) as T;
    if (Array.isArray(v)) return v.map((x: unknown) => this.deep(x)) as T;
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [this.text(k), this.deep(x as unknown)])) as T;
    }
    return v;
  }
}
