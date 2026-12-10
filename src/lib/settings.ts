import { DEFAULT_HISTORY_MONTHS, DEFAULT_RANDOMNESS, HISTORY_WINDOWS, RANDOMNESS_LEVELS } from './suggest';
import { DEFAULT_PERIOD_MONTHS, PERIODS } from './surprise';
import { validRelay } from './recipeImport';

/**
 * Réglages partagés entre tes appareils (et avec le foyer), enregistrés dans l'événement spécial de
 * l'agenda. Les réglages d'affichage (couleurs, créneaux affichés, « à décider seulement ») restent
 * propres à chaque appareil.
 */
export interface SharedSettings {
  blacklistText: string;
  includeBlacklist: boolean;
  /** Les notes des plats influencent les propositions. */
  useRatings: boolean;
  /** Plats favoris, même syntaxe que la liste noire : ils reviennent plus souvent. */
  favoritesText: string;
  randomness: number;
  historyMonths: number;
  surprisePeriod: number;
  /** Idées de plats à essayer, une par ligne (proposées par « Surprise Me »). */
  ideasText: string;
  /** Heures (HH:MM) des repas créés depuis l'application. */
  lunchTime: string;
  dinnerTime: string;
  /** Créneaux marqués « Pas de repas », clés « AAAA-MM-JJ|midi » séparées par des virgules. */
  skippedSlots: string;
  /** Adresse du relais qui importe les recettes depuis les sites (vide : pas d'import direct). */
  recipeRelay: string;
}

/** Réglages et date (en ms) de leur dernière modification : la plus récente l'emporte. */
export interface SettingsRecord {
  updatedAt: number;
  settings: SharedSettings;
}

export const DEFAULT_SETTINGS: SharedSettings = {
  blacklistText: '',
  includeBlacklist: false,
  useRatings: true,
  favoritesText: '',
  randomness: DEFAULT_RANDOMNESS,
  historyMonths: DEFAULT_HISTORY_MONTHS,
  surprisePeriod: DEFAULT_PERIOD_MONTHS,
  ideasText: '',
  lunchTime: '13:00',
  dinnerTime: '20:00',
  skippedSlots: '',
  recipeRelay: '',
};

/**
 * Tailles maximales : l'ensemble doit tenir dans le texte d'un événement Google (environ 8 000 caractères).
 */
export const MAX_BLACKLIST_CHARS = 2500;
export const MAX_IDEAS_CHARS = 3500;
export const MAX_FAVORITES_CHARS = 800;

/** Nombre maximal de créneaux « Pas de repas » gardés (les plus récents). */
export const MAX_SKIPPED = 60;
const SLOT_KEY = /^\d{4}-\d{2}-\d{2}\|(midi|soir)$/;

/** Lit la liste des créneaux « Pas de repas » ; garde les clés valables, sans doublon, triées. */
export function parseSkipped(text: unknown): string[] {
  if (typeof text !== 'string' || !text) return [];
  return [...new Set(text.split(',').map((k) => k.trim()).filter((k) => SLOT_KEY.test(k)))].sort();
}

/**
 * Ajoute ou retire un créneau « Pas de repas ». Les créneaux de plus d'une semaine sont oubliés,
 * et la liste ne dépasse pas MAX_SKIPPED (elle doit tenir dans l'événement des réglages).
 */
export function withSkip(text: string, key: string, skip: boolean, today: string, weekAgo: string): string {
  const set = new Set(parseSkipped(text).filter((k) => k >= weekAgo || k.slice(0, 10) >= today));
  if (skip) set.add(key);
  else set.delete(key);
  return [...set].sort().slice(-MAX_SKIPPED).join(',');
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Heure HH:MM valable, sinon null. */
export function validTime(value: unknown): string | null {
  return typeof value === 'string' && TIME.test(value) ? value : null;
}

/** Vrai si les deux jeux de réglages sont identiques. */
export function sameSettings(a: SharedSettings, b: SharedSettings): boolean {
  return (Object.keys(DEFAULT_SETTINGS) as (keyof SharedSettings)[]).every((key) => a[key] === b[key]);
}

/** Valide ce qui vient de l'agenda (qui a pu être modifié à la main) : une valeur douteuse retombe sur le défaut. */
export function parseSettingsRecord(payload: unknown): SettingsRecord | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { updatedAt, settings } = payload as { updatedAt?: unknown; settings?: unknown };
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || typeof settings !== 'object' || settings === null) return null;
  const s = settings as Record<string, unknown>;
  const pick = (value: unknown, allowed: number[], fallback: number) =>
    typeof value === 'number' && allowed.includes(value) ? value : fallback;
  return {
    updatedAt,
    settings: {
      blacklistText: typeof s.blacklistText === 'string' ? s.blacklistText.slice(0, MAX_BLACKLIST_CHARS) : DEFAULT_SETTINGS.blacklistText,
      includeBlacklist: s.includeBlacklist === true,
      useRatings: s.useRatings !== false,
      favoritesText: typeof s.favoritesText === 'string' ? s.favoritesText.slice(0, MAX_FAVORITES_CHARS) : DEFAULT_SETTINGS.favoritesText,
      randomness: pick(s.randomness, RANDOMNESS_LEVELS.map((_, i) => i), DEFAULT_SETTINGS.randomness),
      historyMonths: pick(s.historyMonths, HISTORY_WINDOWS.map((w) => w.months), DEFAULT_SETTINGS.historyMonths),
      surprisePeriod: pick(s.surprisePeriod, PERIODS.map((p) => p.months), DEFAULT_SETTINGS.surprisePeriod),
      ideasText: typeof s.ideasText === 'string' ? s.ideasText.slice(0, MAX_IDEAS_CHARS) : DEFAULT_SETTINGS.ideasText,
      lunchTime: validTime(s.lunchTime) ?? DEFAULT_SETTINGS.lunchTime,
      dinnerTime: validTime(s.dinnerTime) ?? DEFAULT_SETTINGS.dinnerTime,
      skippedSlots: parseSkipped(s.skippedSlots).slice(-MAX_SKIPPED).join(','),
      recipeRelay: validRelay(s.recipeRelay),
    },
  };
}

export type SyncDecision = 'adopt-remote' | 'push-local' | 'none';

/**
 * Compare les réglages de cet appareil à ceux de l'agenda.
 * `remote` : undefined tant qu'on ne les a pas lus, null s'ils n'existent pas encore.
 * `localUpdatedAt` : 0 si rien n'a jamais été réglé ici.
 */
export function decideSync(localUpdatedAt: number, remote: { updatedAt: number } | null | undefined): SyncDecision {
  if (remote === undefined) return 'none';
  if (remote === null) return localUpdatedAt > 0 ? 'push-local' : 'none';
  if (remote.updatedAt > localUpdatedAt) return 'adopt-remote';
  if (remote.updatedAt < localUpdatedAt) return 'push-local';
  return 'none';
}

/** Date de dernière modification des réglages sur cet appareil. */
const STAMP_KEY = 'mymeals.settings.updatedAt';

export function loadSettingsStamp(hasCustomSettings: boolean): number {
  try {
    const stored = Number(localStorage.getItem(STAMP_KEY));
    if (Number.isFinite(stored) && stored > 0) return stored;
  } catch {
    // illisible : voir ci-dessous
  }
  // Réglages faits avant la synchronisation : plus anciens que tout réglage enregistré dans l'agenda,
  // mais envoyés s'il n'y en a pas encore.
  return hasCustomSettings ? 1 : 0;
}

export function saveSettingsStamp(stamp: number): void {
  try {
    localStorage.setItem(STAMP_KEY, String(stamp));
  } catch {
    // le choix vaudra pour cette session
  }
}
