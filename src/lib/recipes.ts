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
  /** Page d'où la recette a été importée, si elle vient d'un site. */
  source?: string;
  /** Qui l'a modifiée en dernier (adresse Google), si on le sait. */
  by?: string;
  /** Date de la dernière modification (ms). */
  at: number;
}

export type Recipes = Record<string, Recipe>;

export interface RecipeDraft {
  ingredients: string;
  steps: string;
  source?: string;
}

/** Adresse de page gardée avec la recette : http(s) seulement, de longueur raisonnable. */
export function validSource(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 500 || /\s/.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Début de l'identifiant des événements de recettes (lettres a-v et chiffres, comme l'exige Google). */
export const RECIPE_EVENT_PREFIX = 'mmealsrecette';
/** Longueur maximale des deux textes réunis (un événement Google garde environ 8 000 caractères). */
export const MAX_RECIPE_CHARS = 6000;

export const recipeEventId = (key: string): string => `${RECIPE_EVENT_PREFIX}${hash32(key)}`;

/** Contenu de l'événement d'une recette. */
export function recipePayload(recipe: Recipe): Record<string, unknown> {
  return { k: recipe.key, n: recipe.name, i: recipe.ingredients, s: recipe.steps, ...(recipe.source ? { u: recipe.source } : {}), ...(recipe.by ? { b: recipe.by } : {}), t: recipe.at };
}

/** Relit l'événement d'une recette ; null si illisible. */
export function parseRecipePayload(payload: unknown): Recipe | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { k, n, i, s, u, b, t } = payload as Record<string, unknown>;
  if (typeof k !== 'string' || !k) return null;
  const ingredients = typeof i === 'string' ? i : '';
  const steps = typeof s === 'string' ? s : '';
  if (!ingredients.trim() && !steps.trim()) return null;
  return {
    key: k,
    name: typeof n === 'string' && n.trim() ? n : k,
    ingredients,
    steps,
    ...(validSource(u) ? { source: validSource(u) } : {}),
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
  const source = validSource(draft.source);
  return { key, name: name.trim() || key, ingredients, steps, ...(source ? { source } : {}), ...(by ? { by } : {}), at };
}

/** Sites de recettes en français où chercher un plat (recherche du site, ou Google limité au site). */
export const RECIPE_SITES: { label: string; url: (dish: string) => string }[] = [
  { label: 'Marmiton', url: (q) => `https://www.marmiton.org/recettes/recherche.aspx?aqt=${encodeURIComponent(q)}` },
  { label: '750g', url: (q) => googleSite(q, '750g.com') },
  { label: 'Cuisine AZ', url: (q) => googleSite(q, 'cuisineaz.com') },
  { label: 'Journal des Femmes', url: (q) => googleSite(q, 'cuisine.journaldesfemmes.fr') },
  { label: 'Cuisine Actuelle', url: (q) => googleSite(q, 'cuisineactuelle.fr') },
  { label: 'Ricardo', url: (q) => googleSite(q, 'ricardocuisine.com') },
  { label: 'Google', url: (q) => `https://www.google.com/search?q=${encodeURIComponent(`recette ${q}`)}` },
];

function googleSite(dish: string, site: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(`recette ${dish} site:${site}`)}`;
}

/** Demande à copier dans une IA : une recette déjà rangée comme l'appli sait la relire. */
export function aiPrompt(dish: string): string {
  return (
    `Donne-moi une recette classique de « ${dish} » pour 4 personnes, en français. ` +
    'Réponds uniquement avec deux parties : « Ingrédients : » (un ingrédient par ligne, avec la quantité) ' +
    'puis « Étapes : » (une étape par ligne), sans autre commentaire.'
  );
}

/** IA ouvertes avec la demande déjà écrite (rien n'est envoyé par l'appli elle-même). */
export const RECIPE_AIS: { label: string; url: (dish: string) => string }[] = [
  { label: 'ChatGPT', url: (q) => `https://chatgpt.com/?q=${encodeURIComponent(aiPrompt(q))}` },
  { label: 'Claude', url: (q) => `https://claude.ai/new?q=${encodeURIComponent(aiPrompt(q))}` },
];

/** Lignes d'information d'une page de recette, sans intérêt dans la fiche (« Temps de cuisson : 30 min »…). */
const META_LINE = /^(?:temps|cuisson|pr[ée]paration|repos|difficult[ée]|co[uû]t|budget|portions?|nombre de|pour\s+\d+|\d+\s+(?:personnes?|parts?|portions?)\b|note\b|avis\b)/;

/** Ligne sans la mise en forme Markdown d'une réponse d'IA (« ## », « ** », « > »). */
function plain(line: string): string {
  return line.replace(/^\s*(?:#+|>)\s*/, '').replace(/\*\*|__/g, '').trim();
}

/** Ligne de titre de partie (« Ingrédients », « Ingrédients pour 4 personnes : », « ## Préparation »…). */
function headingOf(raw: string): 'ingredients' | 'steps' | null {
  const t = plain(raw)
    .toLowerCase()
    .replace(/\s*:\s*$/, '')
    .replace(/\s*\([^)]*\)$/, '')
    .trim();
  if (t.length > 40) return null;
  if (/^(?:les\s+)?ingr[ée]dients?(?:\s+pour\s+\d+.*)?$/.test(t)) return 'ingredients';
  if (/^(?:la\s+|les\s+)?(?:pr[ée]paration|[ée]tapes?|instructions?|m[ée]thode|r[ée]alisation|d[ée]roul[ée]|recette|progression)(?:\s+de la recette)?$/.test(t)) return 'steps';
  return null;
}

/** Commence par une quantité : « 200 g », « 3 œufs », « ½ », « une pincée », « 1 c. à soupe »… */
const QUANTITY = /^(?:[\d½¼¾⅓⅔]|une?\s|deux\s|trois\s|quatre\s|quelques\s|un peu\s|une pinc[ée]e|sel\b|poivre\b)/i;

/**
 * Range un texte de recette collé (copié d'un site ou d'une réponse d'IA) en ingrédients et étapes, d'après les
 * titres « Ingrédients » et « Préparation » / « Étapes ». Sans titre, les lignes qui commencent par une quantité
 * sont des ingrédients et les autres des étapes.
 */
export function parseRecipeText(text: string): RecipeDraft {
  const ingredients: string[] = [];
  const steps: string[] = [];
  const loose: string[] = [];
  let section: 'ingredients' | 'steps' | null = null;
  let sawHeading = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = plain(raw);
    if (!line) continue;
    const heading = headingOf(raw);
    if (heading) {
      section = heading;
      sawHeading = true;
      continue;
    }
    if (META_LINE.test(line.toLowerCase()) && line.length < 60) continue;
    // « Étape 1 » seul sur sa ligne (copie de Marmiton) ; « Étape 2 : … » garde le texte
    if (/^[ée]tape\s*\d+\s*:?$/i.test(line)) {
      section = 'steps';
      continue;
    }
    const cleaned = line.replace(/^[ée]tape\s*\d+\s*[:.-]\s*/i, '').replace(/^\s*(?:[-–•*·]+|\d{1,2}\s*[.)])\s*/, '').trim();
    if (!cleaned) continue;
    if (section === 'ingredients') ingredients.push(cleaned);
    else if (section === 'steps') steps.push(cleaned);
    else loose.push(cleaned);
  }
  // Lignes avant tout titre : rangées d'après leur début (quantité ou non).
  for (const line of loose) {
    if (sawHeading && line.length > 80) continue;
    if (QUANTITY.test(line) && line.length <= 80) ingredients.push(line);
    else if (!sawHeading) steps.push(line);
  }
  return { ingredients: ingredients.join('\n'), steps: steps.join('\n') };
}
