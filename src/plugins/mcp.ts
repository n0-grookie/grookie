import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import {
	createMcpToolName,
	limitMcpContent,
	McpClient,
	mcpNamespace,
	normalizeMcpInputSchema,
	StdioTransport,
	StreamableHttpTransport,
	toLlmContent,
} from "@earendil-works/pi-mcp";

/** An MCP server plugin. `${VAR}` in env values and headers is read from Grookie's environment when connecting. */
export type McpServerSpec =
	| { command: string[]; env?: Record<string, string>; cwd?: string }
	| { url: string; headers?: Record<string, string> };

export function describeMcp(spec: McpServerSpec): string {
	if ("url" in spec) {
		const headers = Object.keys(spec.headers ?? {});
		return `HTTP server ${spec.url}${headers.length === 0 ? "" : ` with headers ${headers.join(", ")}`}`;
	}
	const env = Object.entries(spec.env ?? {}).map(([name, value]) => `${name}=${value}`);
	return `command \`${spec.command.join(" ")}\`${env.length === 0 ? "" : ` with env ${env.join(" ")}`}${spec.cwd === undefined ? "" : ` in ${spec.cwd}`}`;
}

export interface ConnectedMcp {
	extension: Extension;
	toolCount: number;
	close(): Promise<void>;
}

/** Connect to a server and wrap its tools as one extension, named `mcp__<server>__<tool>`. */
export async function connectMcp(server: string, spec: McpServerSpec, extensionName: string): Promise<ConnectedMcp> {
	const client = new McpClient({ name: "grookie", version: "0.2.0" });
	const transport =
		"url" in spec
			? new StreamableHttpTransport({ url: spec.url, headers: expandAll(spec.headers ?? {}) })
			: new StdioTransport({
					command: spec.command[0] ?? "",
					args: spec.command.slice(1),
					env: { ...process.env, ...expandAll(spec.env ?? {}) } as Record<string, string>,
					...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
				});
	await client.connect(transport);
	try {
		const listed = await client.listTools();
		const names = new Set<string>();
		const tools = listed.map((tool) => {
			const name = createMcpToolName(server, tool.name, (candidate) => names.has(candidate));
			names.add(name);
			return defineTool({
				name,
				description: tool.description ?? tool.title ?? tool.name,
				parameters: normalizeMcpInputSchema(tool.inputSchema as Record<string, unknown>),
				// More than a handful of tools are found with tool search instead of being offered every request.
				...(listed.length > 8 ? { deferred: true } : {}),
				execute: async (args, _api, context) => {
					const result = await client.callTool(tool.name, (args ?? {}) as Record<string, unknown>, {
						...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
					});
					const limited = await limitMcpContent(toLlmContent(result));
					return { output: limited.content, isError: result.isError === true };
				},
			});
		});
		const extension = defineExtension({
			name: extensionName,
			namespace: { name: mcpNamespace(server), description: `Tools of the ${server} MCP server` },
			tools,
		});
		return { extension, toolCount: tools.length, close: () => client.close() };
	} catch (error) {
		await client.close();
		throw error;
	}
}

function expandAll(values: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(values).map(([name, value]) => [
			name,
			value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => process.env[variable] ?? ""),
		]),
	);
}
