import { Dedicat } from './dedicat.ts';
import { Hetzner } from './hetzner.ts';
import { Latitude } from './latitude.ts';
import { Ovh } from './ovh.ts';
import { PhoenixNap } from './phoenixnap.ts';
import type { HostProvider } from './types.ts';

export const HOSTS: ReadonlyMap<string, HostProvider> = new Map([new Latitude(), new Ovh(), new Hetzner(), new PhoenixNap(), new Dedicat()].map((p) => [p.id, p]));
