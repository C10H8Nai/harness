import { locale } from '../../i18n';
import { en, type Prompts } from './en';
import { ru } from './ru';
import { zhTW } from './zhTW';

/** Agent instructions in the UI language, so plans, summaries and routing reasons come back in it too. */
export function prompts(): Prompts {
  const l = locale();
  return l === 'ru' ? ru : l === 'zh-tw' ? zhTW : en;
}
