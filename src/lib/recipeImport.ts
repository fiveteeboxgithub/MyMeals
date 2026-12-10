import type { RecipeDraft } from './recipes';

/**
 * Import d'une recette depuis l'adresse d'une page : le relais (relay/worker.js, sur Cloudflare) renvoie les
 * données structurées de la page (schema.org « Recipe », que les sites de recettes publient pour Google), et
 * l'application les range en ingrédients et étapes.
 */

export interface ImportedRecipe {
  name?: string;
  /** Nombre de parts ou de personnes, tel qu'écrit par le site (« 4 personnes »). */
  servings?: string;
  ingredients: string[];
  steps: string[];
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  agrave: 'à',
  acirc: 'â',
  ccedil: 'ç',
  icirc: 'î',
  iuml: 'ï',
  ocirc: 'ô',
  ucirc: 'û',
  ugrave: 'ù',
  oelig: 'œ',
  Eacute: 'É',
  deg: '°',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  rsquo: '’',
  lsquo: '‘',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  laquo: '«',
  raquo: '»',
};

/** Texte sans balises HTML ni entités (« &eacute; », « &#39; »), espaces resserrés. */
export function cleanText(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|li|div)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+\d*);/gi, (all, name: string) => ENTITIES[name] ?? all)
    .replace(/[ \t ]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

const isRecipe = (node: Record<string, unknown>): boolean => {
  const type = node['@type'];
  return type === 'Recipe' || (Array.isArray(type) && type.includes('Recipe'));
};

/** Cherche l'objet « Recipe » dans un bloc JSON-LD (seul, dans une liste, dans « @graph » ou « mainEntity »). */
function findRecipeNode(node: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 6 || node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findRecipeNode(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const obj = node as Record<string, unknown>;
  if (isRecipe(obj)) return obj;
  for (const key of ['@graph', 'mainEntity', 'mainEntityOfPage', 'itemListElement']) {
    const found = findRecipeNode(obj[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/** Étapes : un texte, une liste de textes, d'étapes (HowToStep) ou de parties (HowToSection). */
function stepsOf(value: unknown, out: string[], depth = 0): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const text = cleanText(value);
    // Un seul long texte : une étape par ligne, ou par phrase s'il n'y a pas de retour à la ligne.
    const lines = text.includes('\n') ? text.split('\n') : text.split(/(?<=[.!?])\s+(?=[A-ZÉÈÀÂÎÔÛÇ])/);
    for (const line of lines) if (line.trim()) out.push(line.trim());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) stepsOf(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.itemListElement !== undefined) {
      // Partie de la recette (« Pour la sauce ») : son nom, puis ses étapes.
      if (typeof obj.name === 'string' && obj.name.trim()) out.push(`${cleanText(obj.name).replace(/\s*:$/, '')} :`);
      stepsOf(obj.itemListElement, out, depth + 1);
      return;
    }
    const text = typeof obj.text === 'string' ? obj.text : typeof obj.name === 'string' ? obj.name : typeof obj.description === 'string' ? obj.description : '';
    if (text) out.push(...cleanText(text).split('\n').filter(Boolean));
  }
}

function servingsOf(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value.find((v) => typeof v === 'string' || typeof v === 'number') : value;
  if (typeof first === 'number') return `${first} personnes`;
  if (typeof first !== 'string') return undefined;
  const text = cleanText(first);
  if (!text) return undefined;
  return /^\d+$/.test(text) ? `${text} personnes` : text;
}

/** La recette trouvée dans les blocs JSON-LD d'une page, ou null s'il n'y en a pas. */
export function recipeFromJsonLd(blocks: string[]): ImportedRecipe | null {
  for (const block of blocks) {
    let data: unknown;
    try {
      data = JSON.parse(block.replace(/^\s*<!--|-->\s*$/g, ''));
    } catch {
      continue;
    }
    const node = findRecipeNode(data);
    if (!node) continue;
    const rawIngredients = node.recipeIngredient ?? node.ingredients;
    const ingredients = (Array.isArray(rawIngredients) ? rawIngredients : typeof rawIngredients === 'string' ? [rawIngredients] : [])
      .filter((i): i is string => typeof i === 'string')
      .map(cleanText)
      .map((i) => i.replace(/\n/g, ' '))
      .filter(Boolean);
    const steps: string[] = [];
    stepsOf(node.recipeInstructions, steps);
    if (ingredients.length === 0 && steps.length === 0) continue;
    return {
      ...(typeof node.name === 'string' && node.name.trim() ? { name: cleanText(node.name) } : {}),
      ...(servingsOf(node.recipeYield) ? { servings: servingsOf(node.recipeYield) } : {}),
      ingredients,
      steps,
    };
  }
  return null;
}

/** La fiche à remplir avec la recette importée (le nombre de parts en tête des ingrédients). */
export function importedToDraft(recipe: ImportedRecipe, source: string): RecipeDraft {
  const head = recipe.servings ? [`Pour ${recipe.servings.replace(/^pour\s+/i, '')} :`] : [];
  return { ingredients: [...head, ...recipe.ingredients].join('\n'), steps: recipe.steps.join('\n'), source };
}

/** Adresse de page acceptée pour l'import (http ou https). */
export function pageUrl(text: string): string | null {
  const trimmed = text.trim();
  // Un lien partagé depuis une application arrive parfois avec du texte autour : on prend la première adresse.
  const match = trimmed.match(/https?:\/\/[^\s<>"]+/);
  if (!match) return null;
  try {
    const url = new URL(match[0]);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Adresse du relais acceptée dans les réglages : https, sans espaces. Chaîne vide si invalide. */
export function validRelay(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > 200 || /\s/.test(text)) return '';
  try {
    const url = new URL(text);
    return url.protocol === 'https:' ? url.toString().replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

export type ImportResult = { ok: true; recipe: ImportedRecipe; url: string } | { ok: false; message: string };

/** Demande la page au relais et en extrait la recette. */
export async function importRecipe(relay: string, url: string, fetcher: typeof fetch = fetch): Promise<ImportResult> {
  let response: Response;
  try {
    response = await fetcher(`${relay}/?url=${encodeURIComponent(url)}`);
  } catch {
    return { ok: false, message: "Relais injoignable : vérifie son adresse dans Réglages → Recettes, ou ta connexion." };
  }
  let body: { error?: string; code?: string; status?: number; url?: string; jsonld?: unknown } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    return { ok: false, message: `Le relais a répondu ${response.status} sans explication.` };
  }
  if (!response.ok) {
    if (body.code === 'status' && (body.status === 403 || body.status === 429 || body.status === 503)) {
      return { ok: false, message: 'Ce site refuse le relais. Copie la recette et utilise « Coller une recette ».' };
    }
    return { ok: false, message: body.error || `Le relais a répondu ${response.status}.` };
  }
  const blocks = Array.isArray(body.jsonld) ? body.jsonld.filter((b): b is string => typeof b === 'string') : [];
  const recipe = recipeFromJsonLd(blocks);
  if (!recipe) return { ok: false, message: "Pas de recette lisible sur cette page. Copie-la et utilise « Coller une recette »." };
  return { ok: true, recipe, url: typeof body.url === 'string' && body.url ? body.url : url };
}
