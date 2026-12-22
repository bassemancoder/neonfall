import { BLUEPRINTS, type ArchitectSnapshot } from '@neonfall/core/engine/architect';
import { Zap } from 'lucide-react';
import type { ArchitectHeaderLayout } from '@/render/layout';
import { translate } from '@/i18n';
import { blueprintHint, blueprintName, blueprintRequirement } from '../architectLabels';
import { formatScore } from '../format';
import type { BoardHud } from '../store';
import { displayGamerTag, useTagIdentities } from '../account/gamerTagIdentity';
import { BlueprintDiagram } from '../screens/help/BoardDiagram';
import styles from './ArchitectPanel.module.css';

/** The last fifth of a blueprint's window, where it is about to be retired. */
function running(architect: ArchitectSnapshot): boolean {
  return architect.remainingTicks * 5 <= BLUEPRINTS[architect.current].windowTicks;
}

export function ArchitectCompact({ architect, boardId, geometry }: {
  architect: ArchitectSnapshot;
  boardId?: string;
  geometry?: ArchitectHeaderLayout;
}) {
  const progress = translate('Progress {{progress}} / {{target}}', {
    progress: formatScore(architect.progress), target: formatScore(architect.target),
  });
  const bonus = translate('Speed bonus +{{points}}', { points: formatScore(architect.speedBonus) });
  if (geometry && !geometry.rect) return null;
  const kind = geometry?.kind ?? 'full';
  return (
    <section className={`${styles.compact} ${kind === 'full' ? '' : styles[kind]} ${geometry?.rect && geometry.rect.width < 100 ? styles.narrow : ''}`}
      style={geometry?.rect ? { left: geometry.rect.x, top: geometry.rect.y, width: geometry.rect.width, height: geometry.rect.height } : undefined}
      aria-label={translate('Blueprint')}
      aria-description={blueprintRequirement(architect.current)} data-testid="architect-panel"
      data-architect-board-id={boardId} data-architect-layout={kind}
      data-architect-placement={geometry?.sharedGap ? 'gap' : 'lane'}
      data-blueprint={architect.current}
      data-progress={architect.progress} data-target={architect.target}
      data-architect-running-out={running(architect) || undefined}
      data-speed-bonus={architect.speedBonus} data-completed={architect.completed}>
      <h2 className={styles.compactName} data-architect-value="name">{blueprintName(architect.current)}</h2>
      <div className={styles.compactMetrics}>
        <span aria-label={progress} data-architect-value="progress">{formatScore(architect.progress)}/{formatScore(architect.target)}</span>
        <progress aria-label={translate('Blueprint progress')} value={architect.progress} max={architect.target} />
        <span className={`${styles.compactBonus} ${running(architect) ? styles.runningOut : ''}`} aria-label={bonus} title={bonus} data-architect-value="bonus">
          <Zap size={9} aria-hidden="true" />+{formatScore(architect.speedBonus)}
        </span>
      </div>
      <span className={styles.compactHint} data-testid="architect-hint">{blueprintHint(architect.current)}</span>
    </section>
  );
}

export function ArchitectPanel({ architect, boardId, label, diagram = false }: {
  architect: ArchitectSnapshot; boardId?: string; label?: string; diagram?: boolean;
}) {
  const completion = architect.lastCompletion;
  const expiry = architect.lastExpiry;
  const outcome = expiry && (!completion || expiry.tick >= completion.tick) ? expiry : completion;
  return (
    <section className={styles.panel} aria-label={translate('Blueprint details')} data-testid="architect-details"
      tabIndex={0} data-pad-scroll
      data-architect-board-id={boardId}
      data-blueprint={architect.current} data-progress={architect.progress} data-target={architect.target}
      data-architect-running-out={running(architect) || undefined}
      data-speed-bonus={architect.speedBonus} data-completed={architect.completed} data-expired={architect.expired}>
      {label && <p className={styles.wellLabel}>{label}</p>}
      <h2 className={styles.title}>{translate('Blueprint')}: {blueprintName(architect.current)}</h2>
      <p>{blueprintRequirement(architect.current)}</p>
      {diagram && <BlueprintDiagram id={architect.current} />}
      <div className={styles.progress}>
        <span>{translate('Progress {{progress}} / {{target}}', { progress: formatScore(architect.progress), target: formatScore(architect.target) })}</span>
        <progress aria-label={translate('Blueprint progress')} value={architect.progress} max={architect.target} />
      </div>
      <p className={styles.rewards}>
        <span>{translate('Base {{points}}', { points: formatScore(architect.baseReward) })}</span>
        <span>{translate('Speed bonus +{{points}}', { points: formatScore(architect.speedBonus) })}</span>
      </p>
      <p className={styles.next}>{translate('Next: {{blueprint}}', { blueprint: blueprintName(architect.next) })}
        <span>{blueprintRequirement(architect.next)}</span>
      </p>
      <p>{translate('Blueprints completed: {{total}}', { total: formatScore(architect.completed) })}</p>
      <p>{translate('Blueprints expired: {{total}}', { total: formatScore(architect.expired) })}</p>
      <p className={styles.completion} data-testid="architect-completion">
        {outcome === null || outcome === undefined ? translate('Finish before the speed bonus runs out, or the blueprint is replaced.')
          : outcome === expiry ? translate('{{blueprint}} expired. -{{points}}', {
            blueprint: blueprintName(expiry.blueprint), points: formatScore(expiry.penalty),
          }) : translate('{{blueprint}} complete! +{{points}}', {
            blueprint: blueprintName(completion!.blueprint), points: formatScore(completion!.reward),
          })}
      </p>
    </section>
  );
}

export function ArchitectSummary({ architect }: { architect: ArchitectSnapshot }) {
  return <div data-testid="architect-summary"><ArchitectPanel architect={architect} /></div>;
}

export function ArchitectDetails({ boards, summary = false }: { boards: readonly BoardHud[]; summary?: boolean }) {
  const identities = useTagIdentities();
  return <div data-testid={summary ? 'architect-summary' : undefined}>
    {boards.map((board, index) => board.architect && <ArchitectPanel key={board.boardId}
      boardId={board.boardId} architect={board.architect} diagram={!summary}
      {...(boards.length > 1 ? { label: translate('Well {{number}}: {{players}}', {
        number: index + 1,
        players: board.players.map((player) => displayGamerTag(player.name, identities?.get(player.playerId))).join(' / '),
      }) } : {})} />)}
  </div>;
}
