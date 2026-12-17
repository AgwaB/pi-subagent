import { basename } from "node:path";

const UNSAFE_SHELL_ENV_NAMES = new Set(["BASH_ENV", "ENV"]);

/** Env var that makes a compiled `pi` binary run a script as plain Bun. */
export const BUN_BE_BUN_ENV = "BUN_BE_BUN";

/** Basenames that mean "plain bun runner", never a compiled single-file binary. */
const BUN_RUNTIME_BASENAMES = new Set(["bun", "bun.exe"]);

let bunCompiledHostOverride: boolean | undefined;

/** Test seam: pin the compiled-host verdict without a real single-file binary. */
export function setBunCompiledHostForTests(value: boolean | undefined): void {
	bunCompiledHostOverride = value;
}

/**
 * True when this process is the single-file (Bun-compiled) `pi` binary rather
 * than Node or a plain `bun` runner. Helper scripts must then be launched with
 * `BUN_BE_BUN=1`, or the binary re-enters Pi with the script path as its prompt
 * instead of running the script.
 */
export function isBunCompiledHost(
	execPath: string = process.execPath,
	bunVersion: string | undefined = process.versions.bun,
): boolean {
	if (bunCompiledHostOverride !== undefined) return bunCompiledHostOverride;
	if (typeof bunVersion !== "string") return false;
	return !BUN_RUNTIME_BASENAMES.has(basename(execPath).toLowerCase());
}

/**
 * Environment for launching a helper script with `process.execPath`: on a
 * compiled host it runs the script as Bun, everywhere else it is unchanged.
 */
export function scriptRuntimeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return isBunCompiledHost()
		? { ...env, [BUN_BE_BUN_ENV]: "1" }
		: { ...env };
}

/**
 * Environment for a child that must be Pi again, never a general-purpose Bun
 * runner. Strips the marker even when the parent env already carries it.
 */
export function piChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const childEnv = { ...env };
	delete childEnv[BUN_BE_BUN_ENV];
	return childEnv;
}

export function withoutShellStartupAuthority(
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const sanitized = { ...env };
	for (const name of Object.keys(sanitized)) {
		if (
			UNSAFE_SHELL_ENV_NAMES.has(name) ||
			(name.startsWith("BASH_FUNC_") && name.endsWith("%%"))
		)
			delete sanitized[name];
	}
	return sanitized;
}

export function processGateEnvironment(
	source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	return {
		...(isBunCompiledHost() ? { [BUN_BE_BUN_ENV]: "1" } : {}),
		PATH: "/usr/bin:/bin",
		LC_ALL: "C",
		LANG: "C",
		...(source.TMPDIR === undefined ? {} : { TMPDIR: source.TMPDIR }),
		...(source.TMP === undefined ? {} : { TMP: source.TMP }),
		...(source.TEMP === undefined ? {} : { TEMP: source.TEMP }),
		...(source.SYSTEMROOT === undefined
			? {}
			: { SYSTEMROOT: source.SYSTEMROOT }),
	};
}
