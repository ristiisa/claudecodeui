import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderCurrentActiveModel, ProviderModelsDefinition } from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

/**
 * Models agy offers through ACP (`session/new` → `models.availableModels`).
 * Reasoning strength is the separate `thought_level` option, mapped from the
 * app's effort setting. Further models can be added in the model library.
 *
 * Exported for the providers tests, which check curated effort levels against
 * the capability matrix.
 */
export const AGY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      effort: {
        default: 'high',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
  ],
  DEFAULT: 'gemini-4-hydrogen',
};

export class AgyProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return AGY_PREDEFINED_MODELS;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(AGY_PREDEFINED_MODELS);
  }
}
