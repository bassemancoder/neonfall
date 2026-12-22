import type { AudioSettings } from './AudioEngine';
import type { InputSettings } from '@/input/settings';

/** The audio slice of the settings, so both the game and the settings screen agree. */
export function audioSettings(settings: InputSettings): AudioSettings {
  return {
    effects: settings.sound,
    soundTheme: settings.soundTheme,
    mutedSounds: settings.mutedSounds,
    music: settings.music,
    musicVersion: settings.musicVersion,
    soundVolume: settings.soundVolume,
    musicVolume: settings.musicVolume,
  };
}
