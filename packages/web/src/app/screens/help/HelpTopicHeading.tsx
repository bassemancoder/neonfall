import { translate, type MessageKey } from '@/i18n';
import styles from './HelpScreen.module.css';

/**
 * Each help topic starts with this heading, which carries the focus attributes the controller
 * needs to scroll the prose beneath it instead of jumping straight to the return control.
 */
export function HelpTopicHeading({ label }: { label: MessageKey }) {
  return (
    <h2 className={styles.heading} tabIndex={0} data-pad-scroll data-pad-initial>
      {translate(label)}
    </h2>
  );
}
