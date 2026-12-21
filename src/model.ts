import { createProvider, type Model, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";

import { THINKING_LEVELS, type ModelConfig } from "./config.ts";

export const PROVIDER_ID = "local";

/** One local OpenAI-compatible endpoint (llama-server, ds4-server, oMLX, vLLM) as a pi-ai provider. */
export function createLocalModels(config: ModelConfig): { models: Models; model: ModelRef } {
	const thinkingLevelMap: ThinkingLevelMap = {};
	for (const level of THINKING_LEVELS) {
		thinkingLevelMap[level] = config.thinkingLevels.includes(level) ? level : null;
	}

	const model: Model<"openai-completions"> = {
		id: config.id,
		name: config.id,
		api: "openai-completions",
		provider: PROVIDER_ID,
		baseUrl: config.baseUrl,
		reasoning: config.thinkingLevels.length > 0,
		thinkingLevelMap,
		input: config.images ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: config.contextWindow,
		maxTokens: config.maxTokens,
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			maxTokensField: "max_tokens",
			thinkingFormat: config.thinkingFormat,
		},
	};

	// The OpenAI-compatible API needs a key; local servers ignore it unless started with one.
	const apiKey = config.apiKey ?? "local";
	const provider = createProvider({
		id: PROVIDER_ID,
		name: "Local model",
		baseUrl: config.baseUrl,
		auth: {
			apiKey: {
				name: "Local model",
				resolve: async () => ({ auth: { apiKey } }),
			},
		},
		models: [model],
		api: openAICompletionsApi(),
	});

	const models = createModels();
	models.setProvider(provider);
	return { models, model: { provider: PROVIDER_ID, modelId: config.id } };
}
