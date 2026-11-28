import { weekday } from './dates';
import { MAX_IDEAS_CHARS } from './settings';
import { fold, isVariantKey, normalize, type DishIndex } from './suggest';
import type { Slot } from './types';

/**
 * « Et si on essayait… » : des idées de plats jamais mangés, notées sur le moment. Ce sont les lignes de
 * « Mes idées » (réglages partagés) ; une idée quitte la liste dès qu'elle est prévue dans un repas.
 */

/** Plats de l'historique qui ressemblent à l'idée tapée (même plat, faute de frappe, ou mots inclus). */
export function similarDishes(text: string, index: DishIndex): { label: string; count: number; exact: boolean }[] {
  const key = normalize(text);
  if (!key) return [];
  const exact = index.byKey.get(key);
  if (exact) return [{ label: exact.label, count: exact.occurrences.length, exact: true }];
  const words = key.split(' ');
  const out: { label: string; count: number; exact: boolean }[] = [];
  for (const dish of index.dishes) {
    if (dish.generic) continue;
    const dishWords = dish.key.split(' ');
    const included = words.every((w) => dishWords.includes(w)) || dishWords.every((w) => words.includes(w));
    if (included || isVariantKey(key, dish.key)) out.push({ label: dish.label, count: dish.occurrences.length, exact: false });
  }
  return out.sort((a, b) => b.count - a.count).slice(0, 3);
}

/** Ajoute une idée à la fin de la liste (la plus récente en dernier) ; null si la liste serait trop longue. */
export function appendIdea(ideasText: string, idea: string): string | null {
  const clean = idea.replace(/\s+/g, ' ').trim();
  if (!clean) return ideasText;
  const base = ideasText.replace(/\s+$/, '');
  const next = base ? `${base}\n${clean}` : clean;
  return next.length > MAX_IDEAS_CHARS ? null : next;
}

/** Retire une idée de la liste (sans tenir compte des majuscules, des accents ni de l'écriture exacte). */
export function removeIdeaLine(ideasText: string, idea: string): string {
  const key = normalize(idea);
  return ideasText
    .split(/\r?\n/)
    .filter((line) => !line.trim() || normalize(line) !== key || fold(line).startsWith('#'))
    .join('\n');
}

/**
 * Créneau où proposer l'idée de la semaine, parmi les créneaux qui ont déjà une proposition (libres, à venir,
 * affichés) : un soir de week-end de préférence (un midi en mode « midi seulement »), sinon le premier.
 */
export function pickIdeaSlot(keys: string[], activeSlots: Slot[]): string | undefined {
  const preferred: Slot = activeSlots.includes('soir') ? 'soir' : 'midi';
  const weekend = (key: string) => weekday(key.slice(0, 10)) >= 5;
  return keys.find((k) => weekend(k) && k.endsWith(`|${preferred}`)) ?? keys.find(weekend) ?? keys[0];
}
