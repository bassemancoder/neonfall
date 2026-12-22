import { DocumentPage, type LegalDocument } from './LegalScreen';

const DOCUMENTS: readonly LegalDocument[] = [
  {
    id: 'privacy-device',
    title: 'On your device',
    sections: [
      {
        title: 'What is stored',
        text: 'Your browser keeps your settings, controls, guest gamer tag, local records and recent results, and any unfinished pass-the-phone Tactics game. It also keeps a random browser ID, a short-lived ticket for rejoining your last online room (up to five minutes) and, while you are signed in, a sign-in marker and its expiry. After Neonfall updates itself to a newer version, the open tab briefly notes which version it loaded, so it does not reload again. The game files and music are cached so Neonfall works without a connection.',
      },
      {
        title: 'Offline and guest play',
        text: 'In Offline mode Neonfall does not contact its game servers; the site itself is still delivered by its hosting service. You can play as a guest without an account. Guests can play online and browse leaderboards, but cannot submit scores.',
      },
      {
        title: 'Clearing it',
        text: 'Settings > Data > Reset local stats clears your local records. Clearing this site\'s data in your browser removes everything Neonfall stored on this device, including your settings and controls.',
      },
    ],
  },
  {
    id: 'privacy-online',
    title: 'Online',
    sections: [
      {
        title: 'Signing in',
        text: 'Google sign-in is optional and only asks Google to confirm who is signing in. Neonfall does not request or keep your name, email address or picture, or any Google tokens. Your account consists of a private identifier from Google, the gamer tag you choose and a random account number. A sign-in cookie keeps you signed in for up to 30 days.',
      },
      {
        title: 'Online rooms',
        text: 'Players and spectators in a room see your gamer tag, ping, connection status and gameplay. A guest\'s gamer tag is shown with a ~ prefix because it is not verified by a sign-in. Guests send their random browser ID when joining a room, so the room can recognise them when they reconnect. Rooms exist only in server memory and disappear when they close; during a server update a room is briefly saved so it can move to the new server, and that copy expires within an hour.',
      },
      {
        title: 'Scores, replays and achievements',
        text: 'A ranked score is saved with your gamer tag, your country, the score details, the input you used (keyboard, touch or controller) and whether it was played locally or online. Your country is looked up from your IP address with an offline database when the score is saved; the address itself is not stored. The top 200 scores on each leaderboard are public, and so is the replay of each #1 score. Ordinary scores stay until a better run replaces them or they drop out of the top 200. Daily Challenge results expire when that day\'s Yesterday view ends. Tournament registrations, brackets and replays expire after 30 days. Tournament ratings and achievements are kept until you delete your account. Achievement progress also keeps the number of lines you cleared on your latest Daily day of play, with short one-way fingerprints of the games counted that day and the day before; both are replaced by your next counted game on a later day, or removed when you delete your account. Your profile also keeps lifetime totals of those counted games: how many you played, the lines you cleared, the pieces you placed and your play time, kept until you delete your account.',
      },
      {
        title: 'Public online activity',
        text: 'Leaderboard results and top-ranked replays are public, and copies downloaded by others cannot be recalled. Do not include private information in your gamer tag.',
      },
      {
        title: 'Server logs',
        text: 'Neonfall\'s servers record technical events, such as errors, request timings, finished games and score submissions, to keep the service running and to detect falsified scores. These logs never contain IP addresses, cookies, account identifiers or browser IDs; players appear only as pseudonymous codes. Logs are kept for up to 30 days. IP addresses are used briefly in server memory to apply rate limits and to look up your country.',
      },
      {
        title: 'Service providers',
        text: 'Microsoft Azure hosts the site, game servers and database, and Google provides optional sign-in. Both may process connection details, such as your IP address, under their own terms. Neonfall has no advertising, analytics or tracking scripts.',
      },
      {
        title: 'Deleting your account',
        text: 'Settings > Data > Delete my account removes your online scores and their replays, Daily Challenge results, tournament rating, achievements and gamer tag, after which anyone can claim that tag. It is unavailable while you are registered for or playing in a tournament. Some copies remain for a while: other servers can show cached leaderboards for a few seconds, a score already being uploaded can still be saved, finished tournament brackets keep your gamer tag for up to 30 days, pseudonymous log entries expire within 30 days, and replays others have downloaded cannot be recalled. Records on your device are not affected.',
      },
    ],
  },
];

export function PrivacyScreen({ onBack }: { onBack: () => void }) {
  return (
    <DocumentPage id="privacy" title="Privacy & data" summary="What Neonfall keeps, where, and for how long."
      updated={['2026-10-16', '16 October 2026']} documents={DOCUMENTS} onBack={onBack} />
  );
}
