import { hash32 } from './ratings';
import { isVariantKey, normalize, type Dish, type DishIndex } from './suggest';

/**
 * Recettes : pour un plat, une liste d'ingrédients et une liste d'étapes, en texte libre (une ligne par
 * ingrédient, une ligne par étape). Une recette est rattachée au plat (sa clé normalisée), pas à son écriture
 * exacte : « Gratin dauphinois » et « gratin Dauphinois ! » partagent la même. Avec Google, chaque recette vit
 * dans son propre événement spécial de l'agenda, donc deux recettes modifiées en même temps ne s'écrasent pas.
 */
export interface Recipe {
  /** Clé du plat (nom normalisé). */
  key: string;
  /** Nom du plat tel qu'il était écrit lors de l'enregistrement. */
  name: string;
  ingredients: string;
  steps: string;
  /** Qui l'a modifiée en dernier (adresse Google), si on le sait. */
  by?: string;
  /** Date de la dernière modification (ms). */
  at: number;
}

export type Recipes = Record<string, Recipe>;

export interface RecipeDraft {
  ingredients: string;
  steps: string;
}

/** Début de l'identifiant des événements de recettes (lettres a-v et chiffres, comme l'exige Google). */
export const RECIPE_EVENT_PREFIX = 'mmealsrecette';
/** Longueur maximale des deux textes réunis (un événement Google garde environ 8 000 caractères). */
export const MAX_RECIPE_CHARS = 6000;

export const recipeEventId = (key: string): string => `${RECIPE_EVENT_PREFIX}${hash32(key)}`;

/** Contenu de l'événement d'une recette. */
export function recipePayload(recipe: Recipe): Record<string, unknown> {
  return { k: recipe.key, n: recipe.name, i: recipe.ingredients, s: recipe.steps, ...(recipe.by ? { b: recipe.by } : {}), t: recipe.at };
}

/** Relit l'événement d'une recette ; null si illisible. */
export function parseRecipePayload(payload: unknown): Recipe | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { k, n, i, s, b, t } = payload as Record<string, unknown>;
  if (typeof k !== 'string' || !k) return null;
  const ingredients = typeof i === 'string' ? i : '';
  const steps = typeof s === 'string' ? s : '';
  if (!ingredients.trim() && !steps.trim()) return null;
  return {
    key: k,
    name: typeof n === 'string' && n.trim() ? n : k,
    ingredients,
    steps,
    ...(typeof b === 'string' && b ? { by: b } : {}),
    at: typeof t === 'number' && Number.isFinite(t) ? t : 0,
  };
}

/** Recettes enregistrées dans le navigateur (sans Google) : validées une à une. */
export function parseRecipes(value: unknown): Recipes {
  const out: Recipes = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const item of Object.values(value as Record<string, unknown>)) {
    const recipe = parseRecipePayload(item && typeof item === 'object' ? recipePayload(item as Recipe) : null);
    if (recipe) out[recipe.key] = recipe;
  }
  return out;
}

/** La recette du plat : la première trouvée parmi ses clés (le plat, puis ses autres écritures). */
export function findRecipe(recipes: Recipes, keys: string[]): Recipe | undefined {
  for (const key of keys) if (recipes[key]) return recipes[key];
  return undefined;
}

/** Nouvelle carte des recettes après un enregistrement (ou une suppression) pour ce plat. */
export function withRecipe(recipes: Recipes, keys: string[], recipe: Recipe | null): Recipes {
  const next = { ...recipes };
  for (const key of keys) delete next[key];
  if (recipe) next[recipe.key] = recipe;
  return next;
}

/** Clé sous laquelle enregistrer : celle de la recette existante du plat, sinon la clé du plat. */
export function recipeKeyFor(recipes: Recipes, keys: string[]): string | undefined {
  return findRecipe(recipes, keys)?.key ?? keys[0];
}

/** Retire puces et numéros en début de ligne (« - », « • », « 1. », « 2) »…). */
function stripMarker(line: string): string {
  return line.replace(/^\s*(?:[-–•*·]+|\d{1,2}\s*[.)/-])\s*/, '').trim();
}

/** Lignes non vides d'un texte, sans puces ni numéros (pour la liste à cocher ou la liste numérotée). */
export function recipeLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(stripMarker)
    .filter(Boolean);
}

/** Recette d'un plat proche (mêmes mots, mots inclus ou faute de frappe), à proposer quand ce plat n'en a pas. */
export function similarRecipe(recipes: Recipes, name: string, dish: Dish | undefined, index: DishIndex): Recipe | undefined {
  const own = new Set(dish ? [dish.key, ...dish.variants.map(normalize)] : [normalize(name)]);
  const key = dish?.key ?? normalize(name);
  if (!key) return undefined;
  const words = key.split(' ');
  let best: Recipe | undefined;
  let bestScore = 0;
  for (const recipe of Object.values(recipes)) {
    if (own.has(recipe.key)) continue;
    // La recette d'une autre écriture d'un même plat de l'historique compte comme celle du plat.
    const other = index.byKey.get(recipe.key);
    if (dish && other === dish) return recipe;
    const recipeWords = recipe.key.split(' ');
    const shared = words.filter((w) => recipeWords.includes(w)).length;
    const included = shared > 0 && (shared === words.length || shared === recipeWords.length);
    const score = isVariantKey(key, recipe.key) ? 3 : included ? 2 : 0;
    if (score > bestScore) {
      best = recipe;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Après un renommage (fusion de doublons, correction d'un nom) : la recette d'un ancien nom que plus aucun repas
 * ne porte passe au nouveau nom, s'il n'en a pas. Renvoie la recette à enregistrer sous la nouvelle clé et
 * l'ancienne clé à retirer. Un ancien nom encore utilisé ailleurs garde sa recette.
 */
export function recipeAfterRename(
  recipes: Recipes,
  oldNames: string[],
  newName: string,
  stillUsed: (key: string) => boolean,
): { move?: Recipe; drop?: string } {
  const target = normalize(newName);
  if (!target || recipes[target]) return {};
  const sources = [...new Set(oldNames.map(normalize))].filter((key) => key !== target && recipes[key] && !stillUsed(key));
  if (sources.length === 0) return {};
  const source = sources.map((key) => recipes[key]).sort((a, b) => b.at - a.at)[0];
  return { move: { ...source, key: target, name: newName.trim() }, drop: source.key };
}

/** La recette à enregistrer à partir de ce qui a été saisi : null si les deux textes sont vides, 'full' si trop longue. */
export function buildRecipe(key: string, name: string, draft: RecipeDraft, by: string | undefined, at: number): Recipe | null | 'full' {
  const ingredients = draft.ingredients.replace(/\s+$/, '');
  const steps = draft.steps.replace(/\s+$/, '');
  if (!ingredients.trim() && !steps.trim()) return null;
  if (ingredients.length + steps.length > MAX_RECIPE_CHARS) return 'full';
  return { key, name: name.trim() || key, ingredients, steps, ...(by ? { by } : {}), at };
}
