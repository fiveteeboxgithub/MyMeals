import { createContext, useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icons';
import { displayName } from './lib/people';
import { MAX_RECIPE_CHARS, RECIPE_AIS, RECIPE_SITES, aiPrompt, parseRecipeText, recipeLines, type Recipe, type RecipeDraft } from './lib/recipes';
import type { RecipeOutcome } from './lib/types';
import { useScrollLock } from './useScrollLock';

/** Ce que l'appli sait des recettes, fourni par le planificateur. */
export interface RecipesAccess {
  /** La recette du plat, ou à défaut celle d'un plat proche (à proposer, jamais automatique). */
  of: (name: string) => { recipe?: Recipe; similar?: Recipe };
  save: (name: string, draft: RecipeDraft | null) => Promise<RecipeOutcome>;
}

export const RecipesContext = createContext<RecipesAccess | null>(null);

/** Bouton « Recette » des fenêtres de créneau : ouvre la fiche du plat. */
export function RecipeButton({ name }: { name: string }) {
  const access = useContext(RecipesContext);
  const [open, setOpen] = useState(false);
  if (!access || !name.trim()) return null;
  const has = !!access.of(name).recipe;
  return (
    <>
      <button className={`act${has ? ' has-recipe' : ''}`} onClick={() => setOpen(true)} title={has ? 'Voir la recette de ce plat' : 'Ajouter la recette de ce plat'}>
        <Icon name="book" />
        {has ? 'Recette' : 'Ajouter la recette'}
      </button>
      {open && createPortal(<RecipeSheet name={name} access={access} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function RecipeSheet({ name, access, onClose }: { name: string; access: RecipesAccess; onClose: () => void }) {
  useScrollLock();
  const { recipe, similar } = access.of(name);
  const [draft, setDraft] = useState<RecipeDraft | null>(recipe ? null : { ingredients: '', steps: '' });
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  async function save(next: RecipeDraft | null) {
    setBusy(true);
    setMessage('');
    const outcome = await access.save(name, next);
    setBusy(false);
    if (outcome === 'full') setMessage(`Recette trop longue : ${MAX_RECIPE_CHARS} caractères au plus.`);
    else if (outcome === 'failed') setMessage("Recette non enregistrée : la connexion Google a expiré. Touche « Reconnecter » en haut, puis recommence.");
    else if (next === null) onClose();
    else setDraft(null);
  }

  const length = draft ? draft.ingredients.length + draft.steps.length : 0;
  const ingredients = recipe ? recipeLines(recipe.ingredients) : [];
  const steps = recipe ? recipeLines(recipe.steps) : [];

  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet recipe-sheet" role="dialog" aria-modal="true" aria-label={`Recette : ${name}`} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <h2>📖 {name}</h2>
          <button className="icon" onClick={onClose} aria-label="Fermer">
            ✕
          </button>
        </div>

        {draft === null && recipe ? (
          <>
            <h3 className="recipe-title">Ingrédients</h3>
            {ingredients.length === 0 ? (
              <p className="memo-empty">Aucun ingrédient noté.</p>
            ) : (
              <ul className="recipe-ingredients">
                {ingredients.map((line, i) => (
                  <li key={i}>
                    <label className={checked.has(i) ? 'done' : undefined}>
                      <input
                        type="checkbox"
                        checked={checked.has(i)}
                        onChange={() => {
                          const next = new Set(checked);
                          if (next.has(i)) next.delete(i);
                          else next.add(i);
                          setChecked(next);
                        }}
                      />
                      {line}
                    </label>
                  </li>
                ))}
              </ul>
            )}
            <h3 className="recipe-title">Étapes</h3>
            {steps.length === 0 ? <p className="memo-empty">Aucune étape notée.</p> : <ol className="recipe-steps">{steps.map((line, i) => <li key={i}>{line}</li>)}</ol>}
            <small className="recipe-meta">
              {recipe.name !== name && <>Recette enregistrée pour « {recipe.name} ». </>}
              {recipe.by && <>Modifiée par {displayName(recipe.by)}</>}
              {recipe.at > 0 && <> le {new Date(recipe.at).toLocaleDateString('fr-FR')}</>}
            </small>
            <div className="act-row">
              <button className="act" disabled={busy} onClick={() => setDraft({ ingredients: recipe.ingredients, steps: recipe.steps })}>
                <Icon name="pencil" />
                Modifier
              </button>
              <button
                className="act danger"
                disabled={busy}
                onClick={() => {
                  if (confirm(`Supprimer la recette de « ${name} » ? Elle disparaîtra pour tout le monde.`)) void save(null);
                }}
              >
                <Icon name="trash" />
                Supprimer la recette
              </button>
            </div>
          </>
        ) : (
          draft && (
            <form
              className="recipe-form"
              onSubmit={(e) => {
                e.preventDefault();
                void save(draft);
              }}
            >
              <FindRecipe
                name={name}
                empty={!draft.ingredients.trim() && !draft.steps.trim()}
                onFill={(found) => {
                  if ((draft.ingredients.trim() || draft.steps.trim()) && !confirm('Remplacer ce qui est déjà saisi par la recette collée ?')) return false;
                  setDraft(found);
                  return true;
                }}
              />
              {!recipe && similar && !draft.ingredients && !draft.steps && (
                <p className="idea-hint" role="status">
                  « {similar.name} » a une recette.{' '}
                  <button type="button" className="link-btn" onClick={() => setDraft({ ingredients: similar.ingredients, steps: similar.steps })}>
                    La reprendre pour ce plat
                  </button>
                </p>
              )}
              <label className="recipe-label">
                Ingrédients <small>(un par ligne, avec la quantité : « 200 g de farine »)</small>
                <textarea
                  rows={6}
                  value={draft.ingredients}
                  placeholder={'200 g de farine\n3 œufs\n1 pincée de sel'}
                  onChange={(e) => setDraft({ ...draft, ingredients: e.target.value })}
                />
              </label>
              <label className="recipe-label">
                Étapes <small>(une par ligne, numérotées automatiquement)</small>
                <textarea
                  rows={8}
                  value={draft.steps}
                  placeholder={'Préchauffer le four à 180 °C\nMélanger la farine et les œufs\nCuire 30 minutes'}
                  onChange={(e) => setDraft({ ...draft, steps: e.target.value })}
                />
              </label>
              {length > MAX_RECIPE_CHARS * 0.9 && (
                <small className="recipe-meta">
                  {length} / {MAX_RECIPE_CHARS} caractères
                </small>
              )}
              <div className="recipe-actions">
                <button className="ghost-btn primary" type="submit" disabled={busy || (!draft.ingredients.trim() && !draft.steps.trim()) || length > MAX_RECIPE_CHARS}>
                  <Icon name="check" />
                  Enregistrer
                </button>
                <button type="button" className="ghost-btn" disabled={busy} onClick={() => (recipe ? setDraft(null) : onClose())}>
                  Annuler
                </button>
              </div>
            </form>
          )
        )}
        {message && (
          <p className="dup-error" role="alert">
            {message}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Trouver une recette ailleurs : chercher le plat sur des sites de recettes en français, ou le demander à une IA,
 * puis coller le texte copié pour le ranger en ingrédients et étapes. L'appli n'envoie rien elle-même.
 */
function FindRecipe({ name, empty, onFill }: { name: string; empty: boolean; onFill: (draft: RecipeDraft) => boolean }) {
  const [pasting, setPasting] = useState(false);
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(empty);

  function fill() {
    const found = parseRecipeText(text);
    if (!found.ingredients && !found.steps) {
      setNote('Rien à ranger dans ce texte.');
      return;
    }
    if (!onFill(found)) return;
    setText('');
    setPasting(false);
    setOpen(false);
    const counts = [found.ingredients && `${found.ingredients.split('\n').length} ingrédient(s)`, found.steps && `${found.steps.split('\n').length} étape(s)`].filter(Boolean);
    setNote(`Rangé : ${counts.join(' et ')}. Relis et corrige avant d'enregistrer.`);
  }

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(aiPrompt(name));
      setNote('Demande copiée : colle-la dans ton IA, puis copie sa réponse et touche « Coller une recette ».');
    } catch {
      setNote(aiPrompt(name));
    }
  }

  return (
    <>
    <details className="recipe-find" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Trouver la recette sur internet ou avec une IA</summary>
      <p className="recipe-find-label">Chercher « {name} » sur</p>
      <div className="recipe-links">
        {RECIPE_SITES.map((site) => (
          <a key={site.label} className="chip-link" href={site.url(name)} target="_blank" rel="noopener noreferrer">
            {site.label}
          </a>
        ))}
      </div>
      <p className="recipe-find-label">Demander à une IA</p>
      <div className="recipe-links">
        {RECIPE_AIS.map((ai) => (
          <a key={ai.label} className="chip-link" href={ai.url(name)} target="_blank" rel="noopener noreferrer">
            {ai.label}
          </a>
        ))}
        <button type="button" className="chip-link" onClick={() => void copyPrompt()}>
          Copier la demande
        </button>
      </div>
      <p className="recipe-find-help">Copie ensuite la recette trouvée (ingrédients et étapes), puis :</p>
      {pasting ? (
        <div className="recipe-paste">
          <textarea
            rows={6}
            value={text}
            autoFocus
            aria-label="Texte de la recette à ranger"
            placeholder="Colle ici le texte copié…"
            onChange={(e) => {
              setText(e.target.value);
              setNote('');
            }}
          />
          <div className="recipe-actions">
            <button type="button" className="ghost-btn primary" disabled={!text.trim()} onClick={fill}>
              <Icon name="check" />
              Ranger dans la fiche
            </button>
            <button type="button" className="ghost-btn" onClick={() => setPasting(false)}>
              Annuler
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="act" onClick={() => setPasting(true)}>
          <Icon name="note" />
          Coller une recette
        </button>
      )}
    </details>
    {note && (
      <p className="idea-hint" role="status">
        {note}
      </p>
    )}
    </>
  );
}
