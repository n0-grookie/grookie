import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Skill {
	name: string;
	description: string;
	/** Absolute path of the SKILL.md the model reads before using the skill. */
	path: string;
}

/** The skills in a plugin directory: a SKILL.md at its root, or one per directory under `skills/`. */
export async function findSkills(root: string): Promise<Skill[]> {
	const root_skill = await readSkill(join(root, "SKILL.md"));
	if (root_skill !== undefined) return [root_skill];
	const skills: Skill[] = [];
	let entries;
	try {
		entries = await readdir(join(root, "skills"), { withFileTypes: true });
	} catch {
		return [];
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const skill = await readSkill(join(root, "skills", entry.name, "SKILL.md"));
		if (skill !== undefined) skills.push(skill);
	}
	return skills;
}

async function readSkill(path: string): Promise<Skill | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return undefined;
	}
	const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
	const field = (name: string) =>
		new RegExp(`^${name}:\\s*(.+)$`, "m")
			.exec(front)?.[1]
			?.trim()
			.replace(/^["']|["']$/g, "");
	const name = field("name");
	const description = field("description");
	if (name === undefined || description === undefined) return undefined;
	return { name, description, path };
}
