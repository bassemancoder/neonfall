import { translate } from '@/i18n';
import { displayGamerTag, TaggedName, type TagIdentity } from './gamerTagIdentity';
import styles from './GamerTag.module.css';

export interface GamerTagProps {
  tag: string;
  /** Guests show the unverified marker; omitted means a signed-in account's tag. */
  identity?: TagIdentity;
  onOpenProfile?: (tag: string) => void;
  className?: string;
  'aria-label'?: string;
}

export function GamerTag({ tag, identity, onOpenProfile, className, 'aria-label': label }: GamerTagProps) {
  const classes = `${styles.tag}${className ? ` ${className}` : ''}`;
  if (!onOpenProfile) {
    return <span className={classes} aria-label={label} title={displayGamerTag(tag, identity)} data-gamer-tag>
      <TaggedName name={tag} identity={identity} />
    </span>;
  }
  const description = translate('View profile of {{name}}', { name: tag });
  return <button type="button" className={`${classes} ${styles.button}`} aria-label={label ?? description}
    title={description} data-gamer-tag onClick={() => onOpenProfile(tag)}>
    <span>{tag}</span>
  </button>;
}