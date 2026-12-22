import type { MessageKey } from '@/i18n';

export const SETTINGS_SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'gameplay', label: 'Gameplay' },
  { id: 'controls', label: 'Controls' },
  { id: 'audio', label: 'Audio' },
  { id: 'graphics', label: 'Graphics' },
  { id: 'data', label: 'Data' },
] as const satisfies ReadonlyArray<{ id: string; label: MessageKey }>;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];
