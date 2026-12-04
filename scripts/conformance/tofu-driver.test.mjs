import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {runTofu} from './tofu-driver.mjs';
import {cases} from './tofu-cases.mjs';
const dir=await mkdtemp(join(tmpdir(),'tofu-driver-test-'));
try {
 const binary=join(dir,'tofu');
 await writeFile(binary,`#!/bin/sh
case "$1" in
 version) printf '{"terraform_version":"1.12.4"}' ;;
 init) test -f "$TF_CLI_CONFIG_FILE" && test -f main.tf && test "$HOME" != "$PWD" || exit 4; echo PRIVATE-TOKEN ;;
 plan) echo 'Running plan in the remote backend' ;;
 *) exit 3 ;;
esac
`,{mode:0o700});
 const sha256=createHash('sha256').update(await readFile(binary)).digest('hex');
 const f={origin:'https://fixture.example',adminToken:'PRIVATE-TOKEN',opentofu:{binary,sha256,hostname:'fixture.example',workspace:'conformance'}};
 const init=await cases[0].run(f); assert(cases[0].validateSource(init)); assert(!JSON.stringify(init).includes('PRIVATE-TOKEN'));
 await assert.rejects(runTofu(f,{managed:true})); f.opentofu.managedExecutor='linux-private-outbound';
 const plan=await cases[1].run(f); assert(cases[1].validateSource(plan));
 f.opentofu.sha256='0'.repeat(64); await assert.rejects(runTofu(f));
 console.log('OpenTofu driver checks passed');
} finally {await rm(dir,{recursive:true,force:true});}
