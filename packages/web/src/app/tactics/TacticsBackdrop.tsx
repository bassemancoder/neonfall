import { BackdropCanvas } from '../menu/BackdropCanvas';
import styles from './TacticsTable.module.css';

export function TacticsBackdrop() {
  return <BackdropCanvas className={styles.backdrop} />;
}
