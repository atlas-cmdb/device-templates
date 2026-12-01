#!/usr/bin/env node
// Re-stamp imported templates after a field was added to source.overrides: take the overridden
// fields out of source.upstream_fields and recompute source.import_hash, so the next sync keeps
// updating everything else and never touches the overridden values.
//
//   npm run restamp -- racks/conteg/ri7-42-80-120/rack.yaml   (one or more files)
//   npm run restamp                                           (every template with overrides)
//   npm run restamp -- --check                                (exit 1 if any is out of date)
//
// Only use it for a template whose owned fields were otherwise left alone: it re-stamps the
// current values, so a hand edit to an owned field would be taken as the upstream value.
import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import YAML from 'yaml';
import { KINDS, ROOT, listTemplates } from './lib/repo.mjs';
import { restamp } from './lib/upsert.mjs';

const { values: opts, positionals } = parseArgs({
	allowPositionals: true,
	options: { check: { type: 'boolean', default: false } }
});

const files = positionals.length
	? positionals.map((p) => resolve(p))
	: Object.keys(KINDS).flatMap((kind) => listTemplates(kind).map(({ file }) => file));

let stale = 0;
for (const file of files) {
	const text = readFileSync(file, 'utf8');
	const doc = YAML.parseDocument(text);
	const data = doc.toJS() ?? {};
	if (!data.source?.overrides?.length) {
		if (positionals.length) console.warn(`${relative(ROOT, file)}: no source.overrides, nothing to do`);
		continue;
	}
	const before = JSON.stringify([data.source.upstream_fields, data.source.import_hash]);
	restamp(data);
	if (JSON.stringify([data.source.upstream_fields, data.source.import_hash]) === before) continue;
	stale++;
	console.log(`${opts.check ? 'out of date' : 'restamped'}: ${relative(ROOT, file)}`);
	if (opts.check) continue;
	doc.setIn(['source', 'upstream_fields'], data.source.upstream_fields);
	doc.setIn(['source', 'import_hash'], data.source.import_hash);
	writeFileSync(file, doc.toString({ lineWidth: 0 }));
}
console.log(stale ? `${stale} template(s) ${opts.check ? 'need npm run restamp' : 'restamped'}` : 'All overrides are stamped');
if (opts.check && stale) process.exit(1);
