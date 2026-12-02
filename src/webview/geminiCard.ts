import { geminiFamilies, geminiLevels, geminiVariant } from '../core/geminiModels';
import type { Effort, Prefs } from '../core/types';

export function geminiCard(models: string[], prefs: Prefs) {
  const pinned = prefs.models?.gemini;
  const legacy = geminiVariant(pinned);
  const family = legacy?.family ?? pinned;
  const choices = pinned && !models.length ? [pinned] : models;
  const effort = legacy?.effort ?? prefs.efforts?.gemini;
  function select(model: string | undefined, level: Effort | undefined): Prefs {
    return {
      ...prefs,
      models: { ...prefs.models, gemini: model },
      efforts: { ...prefs.efforts, gemini: level },
    };
  }
  return {
    family, effort,
    families: geminiFamilies(choices),
    levels: geminiLevels(choices, family),
    chooseFamily(model: string | undefined) {
      return select(model, effort && geminiLevels(choices, model).includes(effort) ? effort : undefined);
    },
    chooseEffort(level: Effort | undefined) {
      return select(family, level);
    },
  };
}
