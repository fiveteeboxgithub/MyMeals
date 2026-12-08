import type { Memo } from './memos';
import type { Ratings } from './ratings';
import type { RecipeDraft, Recipes } from './recipes';
import type { SettingsRecord } from './settings';
export type { Memo } from './memos';
export type { ImagesSync } from './customImages';

export type Slot = 'midi' | 'soir';

export const SLOTS: Slot[] = ['midi', 'soir'];

/** Avant cette heure, un repas compte pour le midi ; après, pour le soir. */
export const LUNCH_LIMIT_HOUR = 16;

export interface Meal {
  id: string;
  /** Date locale au format AAAA-MM-JJ */
  date: string;
  slot: Slot;
  name: string;
  source: 'import' | 'app' | 'google';
  /** Qui a choisi ce plat (adresse Google), si on le sait. */
  by?: string;
  /** Qui d'autre l'aime (adresses Google). Vide ou absent : personne. */
  likes?: string[];
  /** Note libre (lien de recette, « trop salé »…) : la description de l'événement Google. */
  note?: string;
}

/** Ce dont le planning a besoin, que les repas viennent du navigateur ou de Google Agenda. */
/** Réglages partagés via l'agenda (mode Google) : ceux lus dans l'agenda, et de quoi les y enregistrer. */
export interface SettingsSync {
  /** undefined tant qu'ils n'ont pas été lus, null s'ils n'existent pas encore. */
  remote: SettingsRecord | null | undefined;
  save: (record: SettingsRecord) => void;
}

export interface MemoDiag {
  account?: string;
  calendarId?: string;
  /** L'événement spécial a été trouvé dans l'agenda lu par cet appareil (undefined : pas encore su). */
  found?: boolean;
  visibility?: string;
  /** Nombre de propriétés de mémo lues (vides comprises). */
  props?: number;
}

/** Résultat d'un ajout ou d'une modification de mémo : « failed » = pas enregistré (connexion, refus de Google). */
export type MemoOutcome = 'ok' | 'full' | 'empty' | 'failed';

/** Résultat de l'enregistrement d'une recette : « full » = trop longue, « failed » = pas enregistrée. */
export type RecipeOutcome = 'ok' | 'full' | 'failed';

/** Résultat de l'ajout d'un nom à la liste noire. */
export type BlacklistOutcome = 'added' | 'already' | 'full';

export interface MealStore {
  meals: Meal[];
  setSlot: (date: string, slot: Slot, name: string) => void;
  /** Ajoute un repas au créneau sans toucher à ceux qui y sont déjà. */
  addMeal: (date: string, slot: Slot, name: string) => void;
  clearSlot: (date: string, slot: Slot) => void;
  /** Retire un seul repas (utile quand un créneau en contient plusieurs). */
  removeMeal: (id: string) => void;
  /** Donne le même nom à tous les repas indiqués. Renvoie le nombre de repas renommés ou en échec. */
  renameMeals: (ids: string[], name: string, options?: { changeDish?: boolean }) => Promise<{ renamed: number; failed: number }>;
  /** Adresse de l'utilisateur connecté (seulement avec Google) : sans elle, pas de « J'aime ». */
  me?: string;
  /** J'aime ce repas (ou je ne l'aime plus). */
  toggleLike: (id: string) => void;
  /** Fridge memo : pense-bête en texte libre, jamais utilisé comme un plat. */
  memos: Memo[];
  addMemo: (text: string) => Promise<MemoOutcome>;
  /** N'importe qui peut supprimer n'importe quel mémo. */
  removeMemo: (id: string) => void;
  /** Modifie le texte d'un mémo (l'auteur et la date d'origine sont gardés). */
  editMemo: (id: string, text: string) => Promise<MemoOutcome>;
  /** Notes des plats (1 à 5) : adresse de la personne → clé du plat → note. */
  ratings: Ratings;
  /** Identité sous laquelle je note (mon adresse Google ; « moi » sans Google). Sans elle, pas de note. */
  ratingUser?: string;
  /** Note un plat (ou retire ma note avec null). `keys[0]` est la clé du plat, les autres ses autres écritures. */
  rateDish: (keys: string[], n: number | null) => Promise<'ok' | 'failed'>;
  /** Recettes des plats (ingrédients et étapes), par clé de plat. */
  recipes: Recipes;
  /**
   * Enregistre la recette d'un plat (ou la supprime avec null). `keys[0]` est la clé du plat, les autres ses autres
   * écritures ; une recette déjà rattachée à l'une d'elles est mise à jour sous sa clé.
   */
  saveRecipe: (keys: string[], name: string, draft: RecipeDraft | null) => Promise<RecipeOutcome>;
  /** Ce que cet appareil voit de l'événement du Fridge memo (pour comprendre un mémo qui n'arrive pas). */
  memoDiag?: MemoDiag;
  /** Relit l'agenda tout de suite (Google seulement) ; `renewIfNeeded` : renouvelle la connexion si besoin (geste explicite). */
  refresh?: (renewIfNeeded?: boolean) => void;
  /** Modifications faites sans connexion, en attente d'envoi. */
  pending?: number;
  /** Dernière lecture réussie de l'agenda (ms), si on la connaît. */
  syncedAt?: number;
  /** Déplace un repas vers un autre jour ou créneau (sa note le suit). */
  moveMeal: (id: string, date: string, slot: Slot) => void;
  /** Remplace la note d'un repas (texte vide : la retire). */
  setNote: (id: string, note: string) => void;
}
