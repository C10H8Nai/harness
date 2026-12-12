import type { Followup } from '../../core/types';
import { t } from '../../i18n';
import { cx } from '../util';
import { post } from '../vscode';

/**
 * A message sent ahead to a busy member (P01S04 D6), hanging under that member's work until it is read; with no
 * recipient yet, at the end of the chat while the router chooses. Either can be taken back to the input (D7 b), except
 * while a copy of it is being written into a turn (`locked`, P01S04C03).
 */
export function FollowupCard({ followup, locked }: { followup: Followup; locked?: boolean }) {
  const c = t().composer;
  const status = followup.unconfirmed ? c.unconfirmed : followup.steering ? c.readAfterStep : followup.agent ? c.readAfterTurn : c.aheadRouting;
  return (
    <div className={cx('followup', followup.agent && `agent-${followup.agent}`)}>
      <div className="followup-main">
        <div className="followup-who">
          <i className="codicon codicon-reply" />
          {c.followup}
        </div>
        <div className="followup-text">{followup.text}</div>
      </div>
      <span className="followup-status">{status}</span>
      <button className="followup-retract" title={followup.unconfirmed ? c.retractUnconfirmed : c.retractTitle} disabled={locked} onClick={() => post({ type: 'retract', id: followup.id })}>
        {c.retract}
      </button>
    </div>
  );
}
