import { useEffect, useRef } from 'react';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import styles from './LegalScreen.module.css';

const DOCUMENTS = [
  {
    id: 'terms',
    title: 'Terms & conditions',
    sections: [
      {
        title: 'Using Neonfall',
        text: 'Neonfall is a free, experimental hobby project for personal entertainment. Please read these terms before playing. If you do not agree to them, do not use Neonfall.',
      },
      {
        title: 'Fair and lawful use',
        text: 'Respect other players and applicable law. Do not impersonate others, harass players, disrupt the service, bypass security or rate limits, or submit falsified scores. Access and results may be restricted or removed for misuse, security or legal reasons, subject to applicable law.',
      },
      {
        title: 'Availability and records',
        text: 'Features and online services may change, be interrupted or be discontinued, subject to any notice or other obligations required by law. Support, availability and preservation of settings, progress, rooms, scores or replays are not guaranteed. Rankings and scores have no cash value, and no prizes or monetary rewards are offered.',
      },
      {
        title: 'No warranties',
        text: 'To the fullest extent permitted by applicable law, Neonfall is provided "as is" and "as available", without express or implied warranties, including merchantability, fitness for a particular purpose and non-infringement. Uninterrupted, error-free, accurate or secure operation is not guaranteed. You are responsible for your device, connection and any related charges.',
      },
      {
        title: 'Limits of liability',
        text: 'To the fullest extent permitted by applicable law, the project operator and contributors are not liable for indirect, incidental, special or consequential damages, or loss of data, progress or profits, arising from using or being unable to use Neonfall.',
      },
      {
        title: 'Your legal rights',
        text: 'Nothing in these terms excludes or limits rights, remedies, warranties or liability that cannot lawfully be excluded or limited, including mandatory consumer protections. If a provision is unenforceable, the remaining provisions apply to the extent permitted by law. Updated terms apply prospectively, do not take away accrued rights, and remain subject to any legally required notice or consent.',
      },
    ],
  },
  {
    id: 'legal-notice',
    title: 'Legal notice',
    sections: [
      {
        title: 'Independent hobby project',
        text: 'Neonfall is an independent, unofficial project made for fun. It is not affiliated with, endorsed by or sponsored by The Tetris Company or its affiliates. Third-party names and trademarks belong to their respective owners.',
      },
      {
        title: 'Third-party material',
        text: 'Software, music, samples and other third-party material remain subject to their respective rights and licenses. Attributions and license text are available in Credits & licenses and License notices. These terms do not replace or restrict those licenses, or grant additional rights to third-party material.',
      },
      {
        title: 'Third-party services',
        text: 'Hosting and optional Google sign-in rely on third-party services with their own terms and privacy practices. Their availability and operation are not guaranteed by this project. What Neonfall itself stores is described in Privacy & data.',
      },
      {
        title: 'Play responsibly',
        text: 'The game includes moving visuals, flashing effects and audio. Take regular breaks, use a comfortable sound level, and stop playing if you feel unwell or experience discomfort.',
      },
    ],
  },
] as const;

export interface LegalDocument {
  readonly id: string;
  readonly title: string;
  readonly sections: readonly { readonly title: string; readonly text: string }[];
}

export function LegalScreen({ onBack }: { onBack: () => void }) {
  return (
    <DocumentPage id="legal" title="Terms & legal notice" summary={'A free hobby project, provided "as is" where permitted by law.'}
      updated={['2026-10-05', '5 October 2026']} documents={DOCUMENTS} onBack={onBack} />
  );
}

export function DocumentPage({ id, title: heading, summary, updated, documents, onBack }: {
  id: string;
  title: string;
  summary: string;
  updated: readonly [dateTime: string, label: string];
  documents: readonly LegalDocument[];
  onBack: () => void;
}) {
  const menuRef = useMenuNavigation({ id, onBack });
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) title.current?.focus({ preventScroll: true });
  }, []);
  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); onBack(); }
    }}>
      <div className={styles.inner} lang="en">
        <h1 ref={title} className={styles.title} tabIndex={0} data-pad-scroll data-pad-initial>{heading}</h1>
        <p className={styles.summary}>{summary}</p>
        <p className={styles.updated}>Last updated <time dateTime={updated[0]}>{updated[1]}</time>.</p>
        {documents.map((document) => (
          <article key={document.id} className={styles.document} aria-labelledby={`${document.id}-heading`}>
            <h2 id={`${document.id}-heading`}>{document.title}</h2>
            {document.sections.map((section) => (
              <section key={section.title}>
                <h3>{section.title}</h3>
                <p>{section.text}</p>
              </section>
            ))}
          </article>
        ))}
      </div>
    </MenuScreen>
  );
}