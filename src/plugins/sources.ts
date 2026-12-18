import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Where a skill or extension plugin comes from, pinned before anyone approves it. */
export type PinnedSource =
	| { type: "npm"; spec: string; name: string; version: string; integrity: string }
	| { type: "git"; url: string; ref: string; commit: string }
	| { type: "local"; path: string; sha256: string };

const SKIPPED = new Set(["node_modules", ".git"]);

/**
 * Resolve `npm:<spec>`, `git:<url>[#ref]` (or an https URL ending in `.git`), or a path to an exact, verifiable
 * source. `baseDir` resolves relative paths (Grookie's workspace).
 */
export async function pinSource(source: string, baseDir: string): Promise<PinnedSource> {
	if (source.startsWith("npm:")) {
		const spec = source.slice(4);
		const { stdout } = await exec("npm", ["view", spec, "name", "version", "dist.integrity", "--json"], {
			timeout: 60_000,
		});
		const parsed: unknown = JSON.parse(stdout);
		const found = (Array.isArray(parsed) ? parsed.at(-1) : parsed) as
			| { name?: string; version?: string; "dist.integrity"?: string }
			| undefined;
		if (found?.name === undefined || found.version === undefined) throw new Error(`npm has no package matching ${spec}`);
		return { type: "npm", spec, name: found.name, version: found.version, integrity: found["dist.integrity"] ?? "" };
	}
	if (source.startsWith("git:") || /^https:\/\/.+\.git(#.*)?$/.test(source)) {
		const raw = source.startsWith("git:") ? source.slice(4) : source;
		const [url = "", ref = "HEAD"] = raw.split("#", 2);
		if (/^[0-9a-f]{40}$/.test(ref)) return { type: "git", url, ref, commit: ref };
		const { stdout } = await exec("git", ["ls-remote", "--", url, ref], { timeout: 60_000 });
		const commit = stdout.split("\n").find(Boolean)?.split("\t")[0];
		if (commit === undefined || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`git ref ${ref} not found in ${url}`);
		return { type: "git", url, ref, commit };
	}
	const path = isAbsolute(source) ? source : resolve(baseDir, source);
	if (!(await stat(path)).isDirectory()) throw new Error(`${path} is not a directory`);
	return { type: "local", path, sha256: await hashDirectory(path) };
}

/** Put the pinned source into `target` (replacing it) and verify it is exactly what was approved. */
export async function fetchSource(source: PinnedSource, target: string): Promise<string> {
	await rm(target, { recursive: true, force: true });
	await mkdir(target, { recursive: true });
	switch (source.type) {
		case "npm": {
			await npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev", "--prefix", target, `${source.name}@${source.version}`]);
			const root = join(target, "node_modules", ...source.name.split("/"));
			const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version?: string };
			if (manifest.version !== source.version) throw new Error(`npm installed ${manifest.version}, not ${source.version}`);
			return root;
		}
		case "git": {
			await exec("git", ["clone", "--quiet", "--", source.url, target], { timeout: 300_000 });
			await exec("git", ["-C", target, "checkout", "--quiet", "--detach", source.commit], { timeout: 60_000 });
			await installDependencies(target);
			return target;
		}
		case "local": {
			await cp(source.path, target, { recursive: true, filter: (from) => !SKIPPED.has(from.split("/").at(-1) ?? "") });
			const sha256 = await hashDirectory(target);
			if (sha256 !== source.sha256) throw new Error("The plugin's files changed after the request was approved");
			await installDependencies(target);
			return target;
		}
	}
}

export function describeSource(source: PinnedSource): string {
	switch (source.type) {
		case "npm":
			return `npm \`${source.name}@${source.version}\` (${source.integrity || "no integrity published"})`;
		case "git":
			return `git ${source.url} at \`${source.commit}\`${source.ref === source.commit ? "" : ` (${source.ref})`}`;
		case "local":
			return `local directory \`${source.path}\` (sha256 \`${source.sha256.slice(0, 16)}…\`)`;
	}
}

/** A content hash of a directory's files and their relative paths, without `node_modules` and `.git`. */
export async function hashDirectory(root: string): Promise<string> {
	const hash = createHash("sha256");
	const walk = async (dir: string): Promise<void> => {
		const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (SKIPPED.has(entry.name)) continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile()) {
				hash.update(`${relative(root, path)}\0`);
				hash.update(await readFile(path));
				hash.update("\0");
			}
		}
	};
	await walk(root);
	return hash.digest("hex");
}

async function installDependencies(dir: string): Promise<void> {
	let manifest: { dependencies?: Record<string, string> };
	try {
		manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as typeof manifest;
	} catch {
		return;
	}
	if (Object.keys(manifest.dependencies ?? {}).length === 0) return;
	await npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev", "--prefix", dir]);
}

async function npm(args: string[]): Promise<void> {
	await exec("npm", args, { timeout: 600_000 });
}
