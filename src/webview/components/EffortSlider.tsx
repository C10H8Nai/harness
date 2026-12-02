import type { CSSProperties } from 'react';
import type { Effort } from '../../core/types';
import { t } from '../../i18n';
import { cx } from '../util';
import './effort-slider.css';

export function EffortSlider({ levels, value, onChange }: { levels: Effort[]; value?: Effort; onChange: (effort: Effort | undefined) => void }) {
  const a = t().agents;
  const at = value ? levels.indexOf(value) + 1 : 0;
  // The thumb's centre runs from 8px to 8px before the end: the filled part of the track stops under it.
  const fill = { '--fill': `calc(8px + (100% - 16px) * ${at / levels.length})` } as CSSProperties;
  return (
    <>
      <div className="effort-head">
        <span>{t().message.route.effort}</span>
        <span className={cx('effort-value', !at && 'auto')}>{at ? value : a.modelAuto}</span>
      </div>
      <div className="effort-slider" style={fill} title={at ? value : a.modelAutoHint}>
        <input
          type="range"
          min={0}
          max={levels.length}
          step={1}
          value={at}
          aria-label={t().message.route.effort}
          aria-valuetext={at ? value : a.modelAuto}
          onChange={(e) => onChange(levels[Number(e.target.value) - 1])}
        />
        <div className="effort-dots">
          {Array.from({ length: levels.length + 1 }, (_, i) => (
            <span key={i} className={cx(i === at && 'at')} />
          ))}
        </div>
      </div>
    </>
  );
}
