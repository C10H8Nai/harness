import type { Effort, ModelChoice } from './types';

const LEVELS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function geminiVariant(model?: string): { family: string; effort: Effort } | undefined {
  if (!model) return undefined;
  const cut = model.lastIndexOf('-');
  const effort = model.slice(cut + 1) as Effort;
  return cut > 0 && LEVELS.includes(effort) ? { family: model.slice(0, cut), effort } : undefined;
}

export function geminiFamilies(models: string[]): string[] {
  return [...new Set(models.map((model) => geminiVariant(model)?.family ?? model))];
}

/** 模型自動時列出可選等級，實際送出時再按當次路由的模型縮限。 */
export function geminiLevels(models: string[], family?: string): Effort[] {
  const found = new Set<Effort>();
  for (const model of models) {
    const variant = geminiVariant(model);
    if (variant && (!family || variant.family === family)) found.add(variant.effort);
  }
  return LEVELS.filter((level) => found.has(level));
}

/** 舊卡片和 Telegram 存完整名稱，新卡片可分別固定模型和思考程度。 */
export function geminiChoice(configured: ModelChoice, pin: string | undefined, effortPin: Effort | undefined, models: string[]): ModelChoice {
  const model = pin || configured.model;
  const variant = geminiVariant(model);
  if (variant && (pin || !effortPin)) return { model, effort: variant.effort };
  const effort = effortPin ?? configured.effort;
  if (!model) return { model, effort };
  const family = variant?.family ?? model;
  const levels = geminiLevels(models, family);
  if (!levels.length) return { model: variant ? model : family, effort: variant?.effort ?? effort };
  const level = levels.filter((e) => LEVELS.indexOf(e) <= LEVELS.indexOf(effort)).pop() ?? levels[0];
  return { model: family + '-' + level, effort: level };
}

export function geminiEffortFlag(model: string | undefined, models: string[]): boolean {
  if (!model) return true;
  if (geminiVariant(model) || /^gemini-pro-orchestrator(?:-|$)/.test(model)) return false;
  return !models.includes(model) || geminiLevels(models, model).length > 0;
}
