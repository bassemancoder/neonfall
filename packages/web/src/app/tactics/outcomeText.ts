import { TACTICS_BURN_COST, TACTICS_OPEN_BONUS, type TacticsOutcome } from '@neonfall/core/engine/tactics';
import { translate } from '@/i18n';
import { formatMultiplier, seatName, type TacticsSeatView } from './TacticsTable';

export function outcomeText(outcome: TacticsOutcome, seats: readonly TacticsSeatView[], heatBefore: number): string {
  const name = seatName(seats[outcome.player]);
  const burned = outcome.burn ? translate('burnedBlocks', { name, count: outcome.burned.length }) : '';
  const burnScore = !outcome.burn ? ''
    : outcome.opened > 0
      ? translate('{{name}} opened a blocked column: +{{points}}.', { name, points: TACTICS_OPEN_BONUS })
      : translate('{{name}} paid {{points}} to burn.', { name, points: TACTICS_BURN_COST });
  const pot = outcome.potWon > 0 ? translate('{{name}} took the pot: +{{points}}.', { name, points: outcome.potWon }) : '';
  const blown = outcome.blow && outcome.pushed > 0 ? translate('blewBlocks', { name, count: outcome.pushed }) : '';
  const blowScore = outcome.blowBonus > 0
    ? translate('{{name}} blew holes open: +{{points}}.', { name, points: outcome.blowBonus })
    : '';
  const holes = outcome.holeTax > 0
    ? translate('{{name}} paid {{points}} for covered holes.', { name, points: outcome.holeTax })
    : '';
  return [burned, burnScore, blown, blowScore, placementText(outcome, name, heatBefore), pot, holes].filter(Boolean).join(' ');
}

function placementText(outcome: TacticsOutcome, name: string, heatBefore: number): string {
  const lost = (heatBefore > 0 ? ` ${translate('Heat lost.')}` : '') +
    (outcome.timePenalty > 0 ? ` ${translate('{{name}} lost {{points}} to the clock.', { name, points: outcome.timePenalty })}` : '');
  if (outcome.overflow) return translate('{{name}} crossed the danger line.', { name }) + lost;
  if (outcome.clearedRows.length === 0) {
    const quick = outcome.speedBonus > 0 ? translate('{{name}} +{{points}} speed bonus.', { name, points: outcome.speedBonus }) : '';
    return `${quick}${lost}`.trim();
  }
  const points = outcome.awards[outcome.player] ?? 0;
  if (outcome.perfectClear) return translate('Perfect clear! {{name}} +{{points}}.', { name, points });
  if (outcome.heat === 0) return translate('{{name}} cleared lines for +{{points}}.', { name, points });
  return translate('{{name}} cleared lines for +{{points}} (heat ×{{value}}).', {
    name, points, value: formatMultiplier(outcome.heat),
  });
}
