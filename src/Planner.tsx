import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DuplicatesPage } from './Duplicates';
import { addToBlacklist, blacklistedKeys, parseBlacklist, removeFromList, type BlacklistFilter } from './lib/blacklist';
import { dishKeyOf, notesByDish } from './lib/notes';
import { appendIdea, removeIdeaLine } from './lib/tryIdeas';
import { findRecipe, recipeAfterRename, similarRecipe } from './lib/recipes';
import { RecipesContext, type RecipesAccess } from './RecipeSheet';
import { averageRatings, dishRating, ratingKeys, type DishRating } from './lib/ratings';
import { addDays, todayIso } from './lib/dates';
import { setMealTimes, type CalendarInfo, type TimedEvent } from './lib/google';
import { shownByDefault } from './lib/otherCalendars';
import { KEYS, readPref, writePref } from './lib/prefs';
import { MAX_BLACKLIST_CHARS, MAX_FAVORITES_CHARS, parseSkipped, withSkip, type SharedSettings } from './lib/settings';
import { buildIndex, normalize } from './lib/suggest';
import { parseIdeas } from './lib/surprise';
import type { BlacklistOutcome, ImagesSync, MealStore, SettingsSync } from './lib/types';
import { CustomImagesContext, useCustomImages } from './lib/customImages';
import { useAppSettings } from './lib/useAppSettings';
import { FridgeMemo, MemoPanel } from './FridgeMemo';
import { Icon } from './Icons';
import { Notice } from './Notice';
import { PlanningView, type SlotMode, type WeekLayout } from './PlanningView';
import { SettingsPage } from './SettingsPage';
import { StatsPage } from './StatsPage';

type View = 'planning' | 'doublons' | 'stats' | 'reglages';
const VIEWS: { id: View; label: string }[] = [
  { id: 'planning', label: 'Planning' },
  { id: 'doublons', label: 'Doublons' },
  { id: 'stats', label: 'Stats' },
  { id: 'reglages', label: 'Réglages' },
];

/** La page affichée est mémorisée dans l'adresse (#doublons, #reglages), pour que « retour » fonctionne. */
function useView(): [View, (view: View) => void] {
  const read = (): View => VIEWS.find((v) => `#${v.id}` === window.location.hash)?.id ?? 'planning';
  const [view, setView] = useState<View>(read);
  useEffect(() => {
    const onChange = () => setView(read());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return [view, (next) => (window.location.hash = next === 'planning' ? '' : next)];
}

function loadSlotMode(): SlotMode {
  const stored = readPref(KEYS.slotMode);
  return stored === 'midi' || stored === 'soir' || stored === 'both' ? stored : 'soir';
}

function loadShownCalendars(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(readPref(KEYS.calendars) ?? '{}') as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

/** Accès aux agendas Google, fourni seulement quand la connexion est établie. */
export interface CalendarsAccess {
  list: () => Promise<CalendarInfo[] | null>;
  events: (calendarId: string, from: Date, to: Date) => Promise<TimedEvent[] | null>;
  mealsCalendarId?: string;
}

interface PlannerProps {
  store: MealStore;
  settingsSync?: SettingsSync;
  /** Images choisies pour des plats, partagées via l'agenda (mode Google). */
  imagesSync?: ImagesSync;
  calendars?: CalendarsAccess;
  /** Premier chargement de l'agenda, encore vide. */
  loading?: boolean;
  /** Bouton à droite du titre, seulement quand il faut agir (se connecter, importer). */
  headerAction?: ReactNode;
  banner: ReactNode;
  /** Bloc « Compte » de la page des réglages. */
  account: ReactNode;
  footer: ReactNode;
}

export function Planner(props: PlannerProps) {
  const baseStore = props.store;
  const baseRef = useRef(baseStore);
  baseRef.current = baseStore;
  /**
   * Renommer tous les repas d'un plat (fusion de doublons, correction d'un nom) fait suivre sa recette : elle passe
   * au nouveau nom s'il n'en a pas. Pas quand un repas devient un autre plat (« Autre plat »).
   */
  const renameMeals = useCallback<MealStore['renameMeals']>(async (ids, name, options) => {
    const before = baseRef.current;
    const wanted = new Set(ids);
    const oldNames = before.meals.filter((m) => wanted.has(m.id)).map((m) => m.name);
    const result = await before.renameMeals(ids, name, options);
    if (result.renamed === 0 || options?.changeDish) return result;
    const stillUsed = (key: string) => before.meals.some((m) => !wanted.has(m.id) && normalize(m.name) === key);
    const plan = recipeAfterRename(before.recipes, oldNames, name, stillUsed);
    if (plan.move && !findRecipe(before.recipes, keysRef.current(name))) {
      const moved = await before.saveRecipe([plan.move.key], plan.move.name, plan.move);
      if (moved === 'ok' && plan.drop) await before.saveRecipe([plan.drop], '', null);
    }
    return result;
  }, []);
  const store = useMemo<MealStore>(() => ({ ...baseStore, renameMeals }), [baseStore, renameMeals]);
  const [view, setView] = useView();
  const today = todayIso();
  const [memoOpen, setMemoOpen] = useState(false);
  const [resetToken, setResetToken] = useState(0);
  const bump = useCallback(() => setResetToken((t) => t + 1), []);
  const { shared, update } = useAppSettings(props.settingsSync, bump);
  const customImages = useCustomImages(props.imagesSync);
  const change = useCallback(
    (patch: Partial<SharedSettings>) => {
      update(patch);
      bump();
    },
    [update, bump],
  );
  const [slotMode, setSlotMode] = useState<SlotMode>(loadSlotMode);
  const [pendingOnly, setPendingOnly] = useState(() => readPref(KEYS.pendingOnly) === '1');
  // Images des plats (Wikipédia) : affichées sauf si on les a désactivées sur cet appareil.
  // Sur ordinateur : la semaine en sept colonnes, ou en liste verticale comme sur téléphone.
  const [weekLayout, setWeekLayoutState] = useState<WeekLayout>(() => (readPref(KEYS.weekLayout) === 'list' ? 'list' : 'columns'));
  const setWeekLayout = useCallback((layout: WeekLayout) => {
    setWeekLayoutState(layout);
    writePref(KEYS.weekLayout, layout);
  }, []);
  // Fridge memo : la fenêtre s'ouvre collée en haut de l'écran, ou en bas (par défaut).
  const [memoOnTop, setMemoOnTop] = useState(() => readPref(KEYS.memoOnTop) === '1');
  // Fridge memo toujours visible en tête du planning, sans ouvrir la fenêtre.
  // Carte « Ce soir » en tête du planning (par défaut).
  const [showTonight, setShowTonight] = useState(() => readPref(KEYS.tonight) !== '0');
  const [memoAlways, setMemoAlways] = useState(() => readPref(KEYS.memoAlways) === '1');
  const [showImages, setShowImages] = useState(() => readPref(KEYS.images) !== '0');
  const [flash, setFlash] = useState<{ text: string; undo?: () => void } | null>(null);
  const showFlash = useCallback((text: string, undo?: () => void) => setFlash({ text, undo }), []);
  /** Supprime un mémo (le sien ou celui d'un autre), avec « Annuler ». */
  const removeMemo = useCallback(
    (memo: { id: string; text: string }) => {
      store.removeMemo(memo.id);
      showFlash('Mémo supprimé.', () => store.addMemo(memo.text));
    },
    [store, showFlash],
  );
  // Le message s'efface tout seul après quelques secondes (un peu plus quand il propose « Annuler »).
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), flash.undo ? 12_000 : 6_000);
    return () => clearTimeout(timer);
  }, [flash]);

  useEffect(() => setMealTimes({ midi: shared.lunchTime, soir: shared.dinnerTime }), [shared.lunchTime, shared.dinnerTime]);

  const dishes = useMemo(() => buildIndex(store.meals), [store.meals]);
  // Écritures exactes différentes (ce que les fusions de doublons font baisser), puis plats après regroupement automatique.
  const labelCount = useMemo(() => new Set(store.meals.map((m) => m.name.replace(/\s+/g, ' ').trim())).size, [store.meals]);
  const blacklist = useMemo(() => parseBlacklist(shared.blacklistText), [shared.blacklistText]);
  const blacklistKeys = useMemo(() => blacklistedKeys(dishes, blacklist), [dishes, blacklist]);
  const blacklistFilter = useMemo<BlacklistFilter>(
    () => ({ matches: blacklist.matches, keys: blacklistKeys, include: shared.includeBlacklist }),
    [blacklist, blacklistKeys, shared.includeBlacklist],
  );
  const ideas = useMemo(() => parseIdeas(shared.ideasText), [shared.ideasText]);
  const eatenIdeas = useMemo(() => ideas.filter((idea) => dishes.byKey.has(normalize(idea))), [ideas, dishes]);
  // « Et si on essayait… » : les idées pas encore prévues dans un repas, la plus ancienne d'abord.
  const pendingIdeas = useMemo(() => ideas.filter((idea) => !dishes.byKey.has(normalize(idea))), [ideas, dishes]);
  const ideasTextRef = useRef(shared.ideasText);
  ideasTextRef.current = shared.ideasText;
  /** Ajoute une idée à essayer (sans relancer les tirages en cours). */
  const addIdea = useCallback(
    (idea: string): 'ok' | 'full' => {
      const next = appendIdea(ideasTextRef.current, idea);
      if (next === null) return 'full';
      ideasTextRef.current = next;
      update({ ideasText: next });
      return 'ok';
    },
    [update],
  );
  /** Retire une idée de la liste, avec « Annuler ». */
  const removeIdea = useCallback(
    (idea: string) => {
      const previous = ideasTextRef.current;
      const next = removeIdeaLine(previous, idea);
      if (next === previous) return;
      ideasTextRef.current = next;
      update({ ideasText: next });
      showFlash(`Idée « ${idea} » retirée.`, () => {
        ideasTextRef.current = previous;
        update({ ideasText: previous });
      });
    },
    [update, showFlash],
  );

  /** Ajoute un plat à la liste noire depuis une proposition, avec de quoi annuler. */
  const blacklistDish = useCallback(
    (name: string) => {
      const previous = shared.blacklistText;
      const next = addToBlacklist(previous, name);
      if (next === previous) return;
      change({ blacklistText: next });
      const hidden = [...blacklistedKeys(dishes, parseBlacklist(next))]
        .filter((key) => !blacklistKeys.has(key))
        .map((key) => dishes.byKey.get(key)?.label ?? key);
      const more = hidden.length > 1 ? ` (${hidden.length} plats masqués : ${hidden.slice(0, 4).join(', ')}${hidden.length > 4 ? '…' : ''})` : '';
      showFlash(`« ${name} » est sur la liste noire${more}.`, () => change({ blacklistText: previous }));
    },
    [shared.blacklistText, change, dishes, blacklistKeys, showFlash],
  );

  /** Ajoute un nom à la liste noire sans message (fusion de doublons) : dit ce qui s'est passé. */
  const blacklistTextRef = useRef(shared.blacklistText);
  blacklistTextRef.current = shared.blacklistText;
  const blacklistName = useCallback(
    (name: string): BlacklistOutcome => {
      const previous = blacklistTextRef.current;
      const next = addToBlacklist(previous, name);
      if (next === previous) return 'already';
      if (next.length > MAX_BLACKLIST_CHARS) return 'full';
      blacklistTextRef.current = next;
      change({ blacklistText: next });
      return 'added';
    },
    [change],
  );

  /** Plat sur la liste noire (par une de ses écritures ou une règle). */
  const isBlacklisted = useCallback(
    (name: string) => blacklist.matches(name) || blacklistKeys.has(dishKeyOf(name, dishes)),
    [blacklist, blacklistKeys, dishes],
  );
  /** Ajoute un plat à la liste noire, ou l'en retire, depuis la fiche d'un plat. */
  const toggleBlacklist = useCallback(
    (name: string) => {
      if (!isBlacklisted(name)) {
        blacklistDish(name);
        return;
      }
      const previous = shared.blacklistText;
      const next = removeFromList(previous, name);
      const stillListed = parseBlacklist(next);
      if (stillListed.matches(name) || blacklistedKeys(dishes, stillListed).has(dishKeyOf(name, dishes))) {
        showFlash(`« ${name} » est sur la liste noire par une règle plus large : modifie-la dans Réglages → Liste noire.`);
        return;
      }
      change({ blacklistText: next });
      showFlash(`« ${name} » n'est plus sur la liste noire.`, () => change({ blacklistText: previous }));
    },
    [isBlacklisted, blacklistDish, shared.blacklistText, dishes, change, showFlash],
  );

  // Favoris : même syntaxe que la liste noire ; ils reviennent plus souvent dans les propositions.
  const favorites = useMemo(() => parseBlacklist(shared.favoritesText), [shared.favoritesText]);
  const favoriteKeys = useMemo(() => blacklistedKeys(dishes, favorites), [dishes, favorites]);
  const isFavorite = useCallback(
    (name: string) => favorites.matches(name) || favoriteKeys.has(dishKeyOf(name, dishes)),
    [favorites, favoriteKeys, dishes],
  );
  /** Ajoute ou retire un plat des favoris, avec de quoi annuler. */
  const toggleFavorite = useCallback(
    (name: string) => {
      const previous = shared.favoritesText;
      const undo = () => change({ favoritesText: previous });
      if (!isFavorite(name)) {
        const next = addToBlacklist(previous, name);
        if (next.length > MAX_FAVORITES_CHARS) {
          showFlash('La liste des favoris est pleine : fais de la place dans Réglages → Favoris.');
          return;
        }
        change({ favoritesText: next });
        showFlash(`⭐ « ${name} » est dans tes favoris : il sera proposé plus souvent.`, undo);
        return;
      }
      const next = removeFromList(previous, name);
      if (parseBlacklist(next).matches(name) || blacklistedKeys(dishes, parseBlacklist(next)).has(dishKeyOf(name, dishes))) {
        showFlash(`« ${name} » est favori par une règle plus large : modifie-la dans Réglages → Favoris.`);
        return;
      }
      change({ favoritesText: next });
      showFlash(`« ${name} » n'est plus dans tes favoris.`, undo);
    },
    [shared.favoritesText, change, isFavorite, dishes, showFlash],
  );
  const notes = useMemo(() => notesByDish(store.meals, dishes), [store.meals, dishes]);

  // Notes des plats (1 à 5), une par personne et par plat.
  const ratingMap = useMemo(() => averageRatings(dishes.dishes, store.ratings), [dishes, store.ratings]);
  const keysOf = useCallback((name: string) => ratingKeys(dishes.byKey.get(normalize(name)), name), [dishes]);
  const keysRef = useRef(keysOf);
  keysRef.current = keysOf;
  // Recettes : rattachées au plat (toutes ses écritures), avec la recette d'un plat proche à proposer.
  const recipesAccess = useMemo<RecipesAccess>(
    () => ({
      of: (name) => {
        const recipe = findRecipe(store.recipes, keysOf(name));
        return recipe ? { recipe } : { similar: similarRecipe(store.recipes, name, dishes.byKey.get(normalize(name)), dishes) };
      },
      save: (name, draft) => store.saveRecipe(keysOf(name), name, draft),
      relay: shared.recipeRelay,
    }),
    [store, keysOf, dishes, shared.recipeRelay],
  );
  const ratingOf = useCallback((name: string): DishRating => dishRating(store.ratings, keysOf(name), store.ratingUser), [store.ratings, store.ratingUser, keysOf]);
  /** Note un plat (ou retire ma note) et le confirme dans un message, avec « Annuler ». */
  const rate = useCallback(
    async (name: string, n: number | null) => {
      const keys = keysOf(name);
      const previous = dishRating(store.ratings, keys, store.ratingUser).mine ?? null;
      const outcome = await store.rateDish(keys, n);
      if (outcome !== 'ok') {
        showFlash('Note non enregistrée : la connexion Google a expiré. Touche « Reconnecter » en haut, puis recommence.');
        return;
      }
      const undo = () => void store.rateDish(keys, previous);
      if (n === null) showFlash(`Ta note pour « ${name} » est supprimée.`, undo);
      else showFlash(`Ta note pour « ${name} » : ${'★'.repeat(n)}${'☆'.repeat(5 - n)} (${n}/5).`, undo);
    },
    [keysOf, store, showFlash],
  );

  // Créneaux « Pas de repas » : partagés avec les réglages (sans effacer les tirages en cours).
  const skipped = useMemo<ReadonlySet<string>>(() => new Set(parseSkipped(shared.skippedSlots)), [shared.skippedSlots]);
  const skippedRef = useRef(shared.skippedSlots);
  skippedRef.current = shared.skippedSlots;
  const setSkip = useCallback(
    (key: string, skip: boolean) => {
      const next = withSkip(skippedRef.current, key, skip, today, addDays(today, -7));
      if (next === skippedRef.current) return;
      skippedRef.current = next;
      update({ skippedSlots: next });
    },
    [update, today],
  );

  // Autres agendas : la liste (pour les réglages) et ceux affichés à côté des créneaux.
  const listCalendars = props.calendars?.list;
  const eventsOf = props.calendars?.events;
  const mealsCalendarId = props.calendars?.mealsCalendarId;
  const [calendarList, setCalendarList] = useState<CalendarInfo[] | null>(null);
  const [shownPrefs, setShownPrefs] = useState(loadShownCalendars);
  const loadCalendars = useCallback(() => {
    if (!listCalendars) return;
    setCalendarList(null);
    void listCalendars().then((list) => {
      if (list) setCalendarList(list.filter((c) => c.id !== mealsCalendarId));
    });
  }, [listCalendars, mealsCalendarId]);
  useEffect(() => {
    if (listCalendars) loadCalendars();
    else setCalendarList(null);
  }, [listCalendars, loadCalendars]);
  const isShown = useCallback((c: CalendarInfo) => shownPrefs[c.id] ?? shownByDefault(c, mealsCalendarId), [shownPrefs, mealsCalendarId]);
  const shownCalendars = useMemo(() => (calendarList ?? []).filter(isShown), [calendarList, isShown]);
  const eventsApi = useMemo(() => (eventsOf ? { events: eventsOf } : undefined), [eventsOf]);

  return (
    <CustomImagesContext.Provider value={customImages}>
    <RecipesContext.Provider value={recipesAccess}>
    <div className={`app${view === 'planning' && weekLayout === 'columns' ? ' wide' : ''}`}>
      <header className="top">
        <h1>MyMeals</h1>
        <div className="top-actions">
          <button className="memo-btn" onClick={() => setMemoOpen(true)} aria-label={`Fridge memo (${store.memos.length})`} title="Fridge memo : le pense-bête partagé">
            <Icon name="note" />
            Fridge memo
            {store.memos.length > 0 && <span className="memo-count">{store.memos.length}</span>}
          </button>
          {props.headerAction}
        </div>
      </header>

      {props.banner}

      <nav className="tabs" aria-label="Pages">
        {VIEWS.map((v) => (
          <button key={v.id} aria-current={view === v.id ? 'page' : undefined} onClick={() => setView(v.id)}>
            {v.label}
          </button>
        ))}
      </nav>

      {flash && (
        <Notice
          floating
          bottom={memoOpen && memoOnTop}
          text={flash.text}
          onClose={() => setFlash(null)}
          action={
            flash.undo
              ? {
                  label: 'Annuler',
                  onClick: () => {
                    flash.undo?.();
                    setFlash(null);
                  },
                }
              : undefined
          }
        />
      )}

      {view === 'planning' && memoAlways && (
        <MemoPanel memos={store.memos} me={store.me} onAdd={store.addMemo} onEdit={store.editMemo} onRemove={removeMemo} />
      )}

      {view === 'planning' && (
        <PlanningView
          store={store}
          dishes={dishes}
          today={today}
          shared={shared}
          ideas={ideas}
          pendingIdeas={pendingIdeas}
          onAddIdea={addIdea}
          onRemoveIdea={removeIdea}
          slotMode={slotMode}
          pendingOnly={pendingOnly}
          showImages={showImages}
          weekLayout={weekLayout}
          setWeekLayout={setWeekLayout}
          showTonight={showTonight}
          skipped={skipped}
          setSkip={setSkip}
          blacklistKeys={blacklistKeys}
          blacklistFilter={blacklistFilter}
          resetToken={resetToken}
          loading={props.loading ?? false}
          flash={showFlash}
          favoriteKeys={favoriteKeys}
          ratingMap={ratingMap}
          ratingOf={store.ratingUser ? ratingOf : undefined}
          onRate={rate}
          isFavorite={isFavorite}
          toggleFavorite={toggleFavorite}
          isBlacklisted={isBlacklisted}
          toggleBlacklist={toggleBlacklist}
          notes={notes}
          onSurprisePeriod={(months) => change({ surprisePeriod: months })}
          calendars={eventsApi}
          shownCalendars={shownCalendars}
        />
      )}
      {view === 'doublons' && <DuplicatesPage store={store} dishes={dishes} onBlacklist={blacklistName} />}
      {view === 'stats' && <StatsPage meals={store.meals} dishes={dishes} today={today} blacklistKeys={blacklistKeys} />}
      {view === 'reglages' && (
        <SettingsPage
          shared={shared}
          update={change}
          slotMode={slotMode}
          setSlotMode={(mode) => {
            setSlotMode(mode);
            writePref(KEYS.slotMode, mode);
          }}
          pendingOnly={pendingOnly}
          setPendingOnly={(value) => {
            setPendingOnly(value);
            writePref(KEYS.pendingOnly, value ? '1' : '0');
          }}
          weekLayout={weekLayout}
          setWeekLayout={setWeekLayout}
          showTonight={showTonight}
          setShowTonight={(value) => {
            setShowTonight(value);
            writePref(KEYS.tonight, value ? '1' : '0');
          }}
          memoAlways={memoAlways}
          setMemoAlways={(value) => {
            setMemoAlways(value);
            writePref(KEYS.memoAlways, value ? '1' : '0');
          }}
          memoOnTop={memoOnTop}
          setMemoOnTop={(value) => {
            setMemoOnTop(value);
            writePref(KEYS.memoOnTop, value ? '1' : '0');
          }}
          showImages={showImages}
          setShowImages={(value) => {
            setShowImages(value);
            writePref(KEYS.images, value ? '1' : '0');
          }}
          blacklist={blacklist}
          blacklistKeys={blacklistKeys}
          favorites={favorites}
          favoriteKeys={favoriteKeys}
          dishes={dishes}
          ideas={ideas}
          eatenIdeas={eatenIdeas}
          calendars={listCalendars ? calendarList : undefined}
          isShown={isShown}
          setShown={(calendar, shown) => {
            const next = { ...shownPrefs, [calendar.id]: shown };
            setShownPrefs(next);
            writePref(KEYS.calendars, JSON.stringify(next));
          }}
          reloadCalendars={listCalendars ? loadCalendars : undefined}
          account={props.account}
        />
      )}

      {store.meals.length > 0 && (
        <footer className="foot">
          {store.meals.length} repas · {labelCount} {labelCount > 1 ? 'libellés' : 'libellé'} · {dishes.dishes.length}{' '}
          {dishes.dishes.length > 1 ? 'plats' : 'plat'} · {props.footer}
        </footer>
      )}
      {memoOpen && (
        <FridgeMemo
          memos={store.memos}
          me={store.me}
          atTop={memoOnTop}
          syncedAt={store.syncedAt}
          onRefresh={store.refresh}
          diag={store.memoDiag}
          pinned={memoAlways}
          onTogglePin={() => {
            setMemoAlways(!memoAlways);
            writePref(KEYS.memoAlways, memoAlways ? '0' : '1');
          }}
          onAdd={store.addMemo}
          onEdit={store.editMemo}
          onRemove={removeMemo}
          onClose={() => setMemoOpen(false)}
        />
      )}
    </div>
    </RecipesContext.Provider>
    </CustomImagesContext.Provider>
  );
}
