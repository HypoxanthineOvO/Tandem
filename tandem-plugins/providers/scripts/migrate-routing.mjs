#!/usr/bin/env node
/** Reads one routing JSON document on stdin and writes v3 JSON; performs no writes or requests. */
import { readFileSync } from 'node:fs';
import { migrateRoutingDocument } from '../lib/routing-migration.js';
try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a routing JSON object.');
  process.stdout.write(JSON.stringify(migrateRoutingDocument(input), null, 2) + '\n');
} catch (error) {
  process.stderr.write(`Routing migration failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
