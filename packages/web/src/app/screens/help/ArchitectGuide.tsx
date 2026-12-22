import { BLUEPRINT_IDS, BLUEPRINTS, EXPIRY_PENALTY } from '@neonfall/core/engine/architect';
import { TICKS_PER_SECOND } from '@neonfall/core/engine/constants';
import { translate } from '@/i18n';
import { blueprintName, blueprintRequirement, blueprintRule } from '../../architectLabels';
import { formatScore } from '../../format';
import { BlueprintDiagram } from './BoardDiagram';
import styles from './HelpScreen.module.css';
import { HelpTopicHeading } from './HelpTopicHeading';

export function ArchitectGuide() {
  const first = BLUEPRINTS[BLUEPRINT_IDS[0]];
  return (
    <section className={styles.group} aria-label={translate('Architect blueprints')} data-testid="architect-guide">
      <HelpTopicHeading label="Architect blueprints" />
      <p className={styles.intro}>{translate('Each well shows its current blueprint, progress and speed bonus. Narrow views may shorten names or omit the one-line hint; full text remains accessible. Menu and results show every well’s full requirements, next blueprint, base reward, completed count and last reward.')}</p>
      <p className={styles.intro}>{translate('All ten blueprints are shuffled into a set. Complete each once, then receive a freshly shuffled set. Any blueprint can be first. The last blueprint of one set may also be the first of the next.')}</p>
      <p className={styles.intro}>{translate('Each game shuffles its sets separately from the falling pieces, so how quickly you complete objectives never changes their order. There is one active blueprint and one next preview; requirements never increase.')}</p>
      <p className={styles.intro}>{translate('Independent wells receive the same seeded blueprint sequence but advance separately. Co-op and each Team War well share one blueprint: every teammate’s placement can advance or reset its progress. The completing pilot receives the reward once, and it also counts in the shared well total.')}</p>
      <p className={styles.intro}>{translate('Co-op Wide keeps the same targets, height limits and bonus windows across all twenty columns. Only normal placements and line clears count. Purge’s extra rows and incoming garbage or powers never complete a blueprint by themselves; blueprint rewards send no extra attacks.')}</p>
      <p className={styles.intro}>{translate('Each completion adds {{base}} base points plus up to {{bonus}} speed points to normal scoring. The speed bonus falls evenly to zero over the listed active-play window, rounded down to whole points. After that, the full base reward remains.', {
        base: formatScore(first.baseReward), bonus: formatScore(first.maxSpeedBonus),
      })}</p>
      <p className={styles.intro}>{translate('Local pauses and countdowns freeze the bonus; online menus do not pause it. Line clears resolve immediately without stopping play; visual effects do not delay progress. Progress starts fresh on activation, and one placement can complete only the current blueprint. Moving, rotating and Hold never advance or reset progress.')}</p>
      <p className={styles.intro}>{translate('CPUs attempt the active blueprint within their difficulty’s skills and usual speed; advanced goals are not guaranteed. CPU seats and temporary substitutes remain unranked, even after a human returns. Daily Challenge offers only Blitz, Ultra and Marathon.')}</p>
      <p className={styles.intro}>{translate('Architect saves ordinary solo bests and recent runs. Local solo Replay works for guests and Offline games too. Eligible account runs rank by total score, including blueprint rewards, in all seven ordinary categories, with the usual P1 or original-host ownership. Only an available #1 recording is public; watching never saves records or uploads scores.')}</p>
      <p className={styles.intro}>{translate('Replay Menu pauses playback. Back to replay restores the previous playback state. Finished replays stay stopped; hiding the page or leaving the window cancels automatic resume.')}</p>
      <ul className={styles.blueprints}>
        {BLUEPRINT_IDS.map((id) => (
          <li key={id} className={styles.item} data-blueprint={id}>
            <h3 className={styles.name}>{blueprintName(id)}</h3>
            <span className={styles.blurb}>{blueprintRequirement(id)}</span>
            <span className={styles.detail}>{translate('Speed bonus window: {{seconds}} active seconds', {
              seconds: formatScore(BLUEPRINTS[id].windowTicks / TICKS_PER_SECOND),
            })}</span>
            <span className={styles.detail}>{blueprintRule(id)}</span>
            <BlueprintDiagram id={id} />
          </li>
        ))}
      </ul>
      <p className={styles.intro}>{translate('Shape goals need a new placement after activation, even if the board already has the right shape. Falling pieces, ghosts and previews do not count.')}</p>
      <p className={styles.intro}>{translate('There are no skips. Each blueprint lasts exactly as long as its speed bonus: when that runs out the blueprint expires, costs {{penalty}} points and is replaced by the next one. Advanced objectives, especially full T-spins and perfect clears, are the most likely to expire.', { penalty: formatScore(EXPIRY_PENALTY) })}</p>
      <p className={styles.detail}>{translate('These objectives and bonus windows are initial playtest tuning, not proven balance.')}</p>
    </section>
  );
}
