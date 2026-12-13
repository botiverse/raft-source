#!/usr/bin/env node
// Prints the rc tag a stable tag's annotated message (stdin) names for
// <version>, or nothing when it names none (#proj-raft-computer:#192).
import { readFileSync } from 'node:fs';
import { rcTagFromStableTagMessage } from './download-hands-candidate.mjs';

const version = process.argv[2];
if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version ?? '')) throw new Error('usage: stable-rc-tag.mjs <version> < tag-message');
process.stdout.write(rcTagFromStableTagMessage(readFileSync(0, 'utf8'), version) ?? '');
