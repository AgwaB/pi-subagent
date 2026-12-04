#!/usr/bin/env node
// Pure host package discovery: no SDK import or CLI execution.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostPiPackageRoot, PI_PACKAGE_ROOT_ENV } from "../../src/runners/inline.ts";

const scratch = await mkdtemp(join(tmpdir(), "pi-subagent-host-resolution-"));
const originalArgv1 = process.argv[1];
const originalRoot = process.env[PI_PACKAGE_ROOT_ENV];
async function fakePiPackage(root, name = "@earendil-works/pi-coding-agent") {
	await mkdir(join(root, "dist"), { recursive: true });
	await writeFile(join(root, "package.json"), JSON.stringify({ name }));
	await writeFile(join(root, "dist", "cli.js"), "");
	return await realpath(root);
}
try {
	const hostRoot = await fakePiPackage(join(scratch, "host-pi"));
	const otherRoot = await fakePiPackage(join(scratch, "other-pi"));
	const notPi = await fakePiPackage(join(scratch, "not-pi"), "not-pi");
	await mkdir(join(scratch, "bin"));
	await symlink(join(hostRoot, "dist", "cli.js"), join(scratch, "bin", "pi"));
	const unrelatedEntry = join(scratch, "unrelated.mjs");
	await writeFile(unrelatedEntry, "");
	process.argv[1] = join(scratch, "bin", "pi");
	process.env[PI_PACKAGE_ROOT_ENV] = otherRoot;
	assert.equal(hostPiPackageRoot(), hostRoot, "the running host entry wins");
	process.argv[1] = unrelatedEntry;
	assert.equal(hostPiPackageRoot(), otherRoot, "a worker uses the inherited root");
	process.env[PI_PACKAGE_ROOT_ENV] = notPi;
	assert.equal(hostPiPackageRoot(), undefined, "a non-Pi root is rejected");
	delete process.env[PI_PACKAGE_ROOT_ENV];
	assert.equal(hostPiPackageRoot(), undefined);
	console.log(JSON.stringify({ name: "check-inline-host-resolution", status: "completed" }));
} finally {
	process.argv[1] = originalArgv1;
	if (originalRoot === undefined) delete process.env[PI_PACKAGE_ROOT_ENV];
	else process.env[PI_PACKAGE_ROOT_ENV] = originalRoot;
	await rm(scratch, { recursive: true, force: true });
}
