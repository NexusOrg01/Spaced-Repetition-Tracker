import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
globalThis.crypto ||= webcrypto;
const backup = require('../backup-restore-utils.js');
const cloudChunks = require('../cloud-chunk-storage.js');
const queue = require('../offline-sync-queue.js');
const recovery = require('../cloud-sync-recovery.js');
const workspaceIsolationGuard = require('../workspace-isolation-guard.js');
const curriculumIntegrity = require('../curriculum-integrity.js');
// workspace-sync-merge.js captures the browser global at module load. Mirror the
// browser's window.NexusCurriculumIntegrity on Node's globalThis for runtime tests.
globalThis.NexusCurriculumIntegrity = curriculumIntegrity;
const commerceCatalogue = JSON.parse(readFileSync(resolve(root, 'curricula/catalog.json'), 'utf8'));
globalThis.NexusCurriculumPacks = commerceCatalogue.packs;
const commercePack = commerceCatalogue.packs.find(pack => pack.id === 'sl-al-commerce-si');
const workspaceMerge = require('../workspace-sync-merge.js');
const source = readFileSync(resolve(root, 'cloud-sync.js'), 'utf8');
const workspaceIsolationGuardSource = readFileSync(resolve(root, 'workspace-isolation-guard.js'), ¶»§q«^