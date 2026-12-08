import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AuthError,
  SyncExpiredError,
  deleteEvent,
  setEventNote,
  eventToMeal,
  findCalendar,
  forgetToken,
  getAccount,
  SETTINGS_EVENT_ID,
  insertEvent,
  listCalendars,
  listChanges,
  listTimedEvents,
  loadGoogleSignIn,
  readSettingsEvent,
  readSpecialEvent,
  writeSpecialEvent,
  IMAGES_EVENT,
  IMAGES_EVENT_ID,
  renameEvent,
  moveEvent,
  setLikeEvent,
  patchSpecialShared,
  FRIDGE_EVENT,
  FRIDGE_EVENT_ID,
  ratingsKind,
  decodeRatings,
  recipeKind,
  decodeRecipe,
  NotFoundError,
  signIn,
  storedToken,
  writeSettingsEvent,
  type CalendarInfo,
  type GoogleCalendar,
  type TimedEvent,
  type GoogleEvent,
} from './google';
import { parseSettingsRecord, type SettingsRecord } from './settings';
import { parseImagesRecord, type ImagesRecord } from './customImages';
import type { Meal, MealStore, MemoOutcome, RecipeOutcome, Slot } from './types';
import { RECIPE_EVENT_PREFIX, buildRecipe, parseRecipePayload, recipeEventId, recipeKeyFor, recipePayload, withRecipe, type Recipe, type RecipeDraft, type Recipes } from './recipes';
import { withNote } from './store';
import { clearLikes } from './people';
import { RATINGS_EVENT_PREFIX, parseRatingsPayload, ratingsEventId, ratingsPayload, withRating, type Ratings } from './ratings';
import { MAX_MEMO_CHARS, encodeMemo, memoKey, memoRoom, parseMemos, pickMemoId, type Memo } from './memos';

const CACHE_KEY = 'mymeals.google.v1';

interface Cache {
  calendar?: GoogleCalendar;
  /** Adresse du compte Google, pour renouveler la connexion sans demander de choisir un compte. */
  account?: string;
  syncToken?: string;
  /** Vrai une fois l'agenda relu en entier avec les notes (descriptions) des repas. */
  notes?: boolean;
  /** Vrai une fois l'agenda relu avec qui a choisi chaque plat et qui l'aime. */
  likes?: boolean;
  /** Fridge memo : mémos lus dans l'événement spécial, et propriétés vidées (réutilisables). */
  memos?: Memo[];
  memoFree?: string[];
  /** Notes des plats de chaque personne, et quel événement de notes appartient à qui. */
  ratings?: Ratings;
  ratingIds?: Record<string, string>;
  /** Recettes des plats, et quel événement de recette porte quelle clé de plat. */
  recipes?: Recipes;
  recipeIds?: Record<string, string>;
  meals: Meal[];
}

function loadCache(): Cache {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null') as Cache | null;
    return parsed && Array.isArray(parsed.meals) ? parsed : { meals: [] };
  } catch {
    return { meals: [] };
  }
}

function applyEvents(meals: Meal[], events: GoogleEvent[]): Meal[] {
  const byId = new Map(meals.map((m) => [m.id, m]));
  for (const event of events) {
    const meal = eventToMeal(event);
    if (meal) byId.set(event.id, meal);
    else byId.delete(event.id);
  }
  return [...byId.values()];
}

/** Le repas devenu un autre plat : choisi par `me`, sans les « J'aime » de l'ancien. */
function changedDish(meal: Meal, name: string, me: string | undefined): Meal {
  const { likes: _likes, ...rest } = meal;
  return { ...rest, name, ...(me ? { by: me } : {}) };
}

/** Le repas sans ses « J'aime » (ils ne valent que pour un plat à un créneau). */
function withoutLikes(meal: Meal): Meal {
  const { likes: _likes, ...rest } = meal;
  return rest;
}

/** Repas en cours de création (pas encore dans l'agenda) : une relecture complète ne doit pas les effacer. */
function keepPending(meals: Meal[]): Meal[] {
  return meals.filter((m) => m.id.startsWith('tmp-'));
}

export interface GoogleMealStore extends MealStore {
  connected: boolean;
  /** Réglages lus dans l'événement spécial de l'agenda : undefined avant lecture, null s'il n'existe pas. */
  settings: SettingsRecord | null | undefined;
  saveSettings: (record: SettingsRecord) => void;
  /** Images choisies pour des plats, lues dans le second événement spécial. */
  images: ImagesRecord | null | undefined;
  saveImages: (record: ImagesRecord) => void;
  /** Adresse du compte connecté, si elle est connue. */
  account: string | undefined;
  /** L'agenda a déjà été lu au moins une fois (sur cet appareil). */
  synced: boolean;
  /** Identifiant de l'agenda des repas (pour l'exclure des « autres agendas »). */
  mealsCalendarId: string | undefined;
  /** Agendas de l'utilisateur (sans renouveler la connexion : null si elle n'est pas valable). */
  listCalendars: () => Promise<CalendarInfo[] | null>;
  /** Événements à heure fixe d'un agenda sur une période (null si la connexion n'est pas valable). */
  listTimedEvents: (calendarId: string, from: Date, to: Date) => Promise<TimedEvent[] | null>;
  /** Une connexion a déjà eu lieu : la reconnexion peut se faire d'un simple toucher. */
  canRenew: boolean;
  syncing: boolean;
  error: string;
  connect: () => void;
  disconnect: () => void;
  dismissError: () => void;
}

/**
 * Les repas vivent dans un agenda Google, qui reste la référence. Une copie est gardée
 * dans le navigateur pour afficher le planning tout de suite, même sans connexion.
 */
export function useGoogleMeals(clientId: string, calendarName: string): GoogleMealStore {
  const [cache, setCache] = useState<Cache>(loadCache);
  const [token, setToken] = useState<string | null>(storedToken);
  const [syncing, setSyncing] = useState(false);
  const [syncedAt, setSyncedAt] = useState<number | undefined>(undefined);
  const [fridgeDiag, setFridgeDiag] = useState<{ found: boolean; visibility?: string; props: number } | undefined>(undefined);
  const [error, setError] = useState('');
  // Le message d'erreur actuel vient d'une connexion expirée : il disparaît dès qu'on est reconnecté et synchronisé.
  const authError = useRef(false);
  const clearAuthError = useCallback(() => {
    if (!authError.current) return;
    authError.current = false;
    setError('');
  }, []);
  const cacheRef = useRef(cache);
  const busy = useRef(false);
  const renewing = useRef<Promise<string | null> | null>(null);
  const lastRenewFailure = useRef(0);
  const lastRenewSuccess = useRef(0);
  const [settings, setSettings] = useState<SettingsRecord | null | undefined>(undefined);
  const settingsLoaded = useRef(false);
  const [images, setImages] = useState<ImagesRecord | null | undefined>(undefined);
  const imagesLoaded = useRef(false);
  const pendingSettings = useRef<SettingsRecord | null>(null);
  const settingsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Repas retirés pendant leur création : ils seront supprimés dès que Google leur aura donné un identifiant.
  const pendingDeletes = useRef(new Set<string>());
  // Modifications faites sans connexion valable : envoyées dès la reconnexion.
  const queued = useRef<((a: { token: string; calendar: GoogleCalendar }) => void)[]>([]);
  const [pending, setPending] = useState(0);
  // Mémos ajoutés ou supprimés ici mais pas encore confirmés par Google : une synchronisation ne doit pas les défaire.
  const pendingMemoAdds = useRef(new Map<string, Memo>());
  const pendingMemoRemoves = useRef(new Set<string>());
  // Notes : mes notes telles que l'agenda les a confirmées, écritures en cours (une à la fois, dans l'ordre).
  const ratingConfirmed = useRef<Record<string, number> | null>(null);
  const ratingQueue = useRef<Promise<unknown>>(Promise.resolve());
  const ratingBusy = useRef(0);
  // Recettes en cours d'envoi (clé → nombre d'envois) : une lecture ne doit pas les défaire.
  const recipeBusy = useRef(new Map<string, number>());

  const commit = useCallback((fn: (current: Cache) => Cache) => {
    const next = fn(cacheRef.current);
    cacheRef.current = next;
    setCache(next);
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(next));
    } catch {
      // stockage plein : la copie locale sera relue depuis Google au prochain lancement
    }
  }, []);

  const fail = useCallback((e: unknown, quiet = false) => {
    if (e instanceof AuthError) {
      // C'est ici, et seulement ici, qu'un refus de Google fait perdre la connexion.
      forgetToken();
      setToken(null);
      // Pendant une simple lecture, une connexion expirée ne mérite pas de message : « Reconnecter » suffit.
      if (quiet) return;
    }
    authError.current = e instanceof AuthError;
    setError(e instanceof Error ? e.message : 'Erreur inattendue.');
  }, []);

  const sync = useCallback(
    async (accessToken: string) => {
      if (busy.current) return;
      // Jeton expiré : on ne tente même pas la lecture (elle échouerait) ; l'appli garde sa copie locale.
      if (!storedToken()) {
        setToken(null);
        return;
      }
      busy.current = true;
      setSyncing(true);
      try {
        let calendar = cacheRef.current.calendar;
        if (!calendar) {
          calendar = (await findCalendar(accessToken, calendarName)) ?? undefined;
          if (!calendar) throw new Error(`L'agenda « ${calendarName} » est introuvable dans ce compte Google.`);
          const found = calendar;
          commit((c) => ({ ...c, calendar: found }));
        }
        if (!cacheRef.current.account) {
          // Sert seulement à renouveler la connexion plus discrètement : un échec ne gêne pas.
          const account = await getAccount(accessToken).catch(() => undefined);
          if (account) commit((c) => ({ ...c, account }));
        }
        let changes;
        // Les copies faites avant les notes sont relues en entier une fois, pour récupérer les descriptions.
        let full = !cacheRef.current.syncToken || !cacheRef.current.notes || !cacheRef.current.likes;
        try {
          changes = await listChanges(accessToken, calendar.id, full ? undefined : cacheRef.current.syncToken);
        } catch (e) {
          if (!(e instanceof SyncExpiredError)) throw e;
          full = true;
          changes = await listChanges(accessToken, calendar.id);
        }
        const { events, syncToken } = changes;
        commit((c) => ({ ...c, syncToken, notes: true, likes: true, meals: applyEvents(full ? keepPending(c.meals) : c.meals, events) }));
        // Fridge memo : relu quand son événement a changé (ou à chaque lecture complète).
        const fridge = events.find((event) => event.id === FRIDGE_EVENT_ID);
        if (fridge || full) {
          const parsed = fridge && fridge.status !== 'cancelled' ? parseMemos(fridge.extendedProperties?.shared) : { memos: [], free: [] };
          const kept = parsed.memos.filter((m) => !pendingMemoRemoves.current.has(m.id));
          for (const [id, memo] of pendingMemoAdds.current) if (!kept.some((m) => m.id === id)) kept.unshift(memo);
          commit((c) => ({ ...c, memos: kept, memoFree: parsed.free }));
          const found = !!fridge && fridge.status !== 'cancelled';
          setFridgeDiag({ found, visibility: fridge?.visibility, props: parsed.memos.length + parsed.free.length });
          // Un événement créé « privé » par une version précédente cache son contenu aux autres : on le rend visible.
          if (found && fridge.visibility === 'private') {
            void patchSpecialShared(accessToken, calendar, FRIDGE_EVENT, {}).catch(() => undefined);
          }
        }
        // Notes des plats : un événement par personne.
        const ratingEvents = events.filter((event) => event.id.startsWith(RATINGS_EVENT_PREFIX));
        if (ratingEvents.length > 0 || full) {
          const me = cacheRef.current.account;
          const ratings: Ratings = full ? {} : { ...(cacheRef.current.ratings ?? {}) };
          const ids: Record<string, string> = full ? {} : { ...(cacheRef.current.ratingIds ?? {}) };
          for (const event of ratingEvents) {
            const previous = ids[event.id];
            if (previous) delete ratings[previous];
            delete ids[event.id];
            if (event.status === 'cancelled') continue;
            const parsed = parseRatingsPayload(decodeRatings(event.description));
            if (!parsed || ratingsEventId(parsed.email) !== event.id) continue;
            ratings[parsed.email] = parsed.ratings;
            ids[event.id] = parsed.email;
            if (parsed.email === me) ratingConfirmed.current = parsed.ratings;
          }
          // Une note en cours d'envoi ne doit pas être défaite par une lecture.
          if (me && ratingBusy.current > 0) ratings[me] = cacheRef.current.ratings?.[me] ?? {};
          commit((c) => ({ ...c, ratings, ratingIds: ids }));
        }
        // Recettes : un événement par plat.
        const recipeEvents = events.filter((event) => event.id.startsWith(RECIPE_EVENT_PREFIX));
        if (recipeEvents.length > 0 || full) {
          const recipes: Recipes = full ? {} : { ...(cacheRef.current.recipes ?? {}) };
          const ids: Record<string, string> = full ? {} : { ...(cacheRef.current.recipeIds ?? {}) };
          for (const event of recipeEvents) {
            const previous = ids[event.id];
            if (previous) delete recipes[previous];
            delete ids[event.id];
            if (event.status === 'cancelled') continue;
            const parsed = parseRecipePayload(decodeRecipe(event.description));
            if (!parsed || recipeEventId(parsed.key) !== event.id) continue;
            recipes[parsed.key] = parsed;
            ids[event.id] = parsed.key;
          }
          // Une recette en cours d'envoi garde ce qui vient d'être saisi.
          for (const key of recipeBusy.current.keys()) {
            const local = cacheRef.current.recipes?.[key];
            if (local) recipes[key] = local;
            else delete recipes[key];
          }
          commit((c) => ({ ...c, recipes, recipeIds: ids }));
        }
        // Les réglages se relisent une fois par session, et quand l'événement spécial a changé.
        if (!settingsLoaded.current || events.some((event) => event.id === SETTINGS_EVENT_ID)) {
          try {
            const found = await readSettingsEvent(accessToken, calendar);
            setSettings(found ? parseSettingsRecord(found.payload) : null);
            settingsLoaded.current = true;
          } catch (e) {
            if (e instanceof AuthError) throw e;
            // lecture impossible : les réglages de cet appareil restent seuls en vigueur
          }
        }
        if (!imagesLoaded.current || events.some((event) => event.id === IMAGES_EVENT_ID)) {
          try {
            const found = await readSpecialEvent(accessToken, calendar, IMAGES_EVENT);
            setImages(found ? parseImagesRecord(found.payload) : null);
            imagesLoaded.current = true;
          } catch (e) {
            if (e instanceof AuthError) throw e;
            // lecture impossible : les images choisies sur cet appareil restent seules
          }
        }
        // Reconnecté et synchronisé : l'avertissement de connexion expirée n'a plus lieu d'être.
        clearAuthError();
        setSyncedAt(Date.now());
      } catch (e) {
        fail(e, true);
      } finally {
        busy.current = false;
        setSyncing(false);
      }
    },
    [calendarName, commit, fail, clearAuthError],
  );

  // Charge la connexion Google à l'avance, et resynchronise au retour sur l'application.
  useEffect(() => {
    loadGoogleSignIn().catch(() => undefined);
  }, []);

  // Relit l'agenda : à la connexion, au retour sur l'onglet ou la fenêtre, et toutes les trois minutes
  // tant que la page est visible (pour voir un repas ajouté depuis Google Agenda ou un autre appareil).
  useEffect(() => {
    if (!token) return;
    let last = Date.now();
    void sync(token);
    const refresh = (minGapMs: number) => {
      if (document.visibilityState !== 'visible' || Date.now() - last < minGapMs) return;
      last = Date.now();
      void sync(token);
    };
    const onVisible = () => refresh(10_000);
    const timer = setInterval(() => refresh(60_000), 180_000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [token, sync]);

  const connect = useCallback(() => {
    setError('');
    signIn(clientId, { hint: cacheRef.current.account }).then(setToken, fail);
  }, [clientId, fail]);

  const disconnect = useCallback(() => {
    forgetToken();
    setToken(null);
    // Déconnexion voulue : on ne se reconnecte plus tout seul au prochain toucher.
    commit((c) => ({ ...c, calendar: undefined, account: undefined, syncToken: undefined }));
    setSettings(undefined);
    settingsLoaded.current = false;
    setImages(undefined);
    imagesLoaded.current = false;
  }, [commit]);

  /**
   * Demande un nouveau jeton à Google, sans rien afficher si le compte est connu. À appeler
   * pendant un toucher ou un clic (sinon le navigateur bloque la fenêtre). Plusieurs appels
   * simultanés partagent la même demande.
   */
  const renew = useCallback((): Promise<string | null> => {
    if (!renewing.current) {
      renewing.current = signIn(clientId, { hint: cacheRef.current.account })
        .then(
          (fresh) => {
            lastRenewSuccess.current = Date.now();
            setToken(fresh);
            clearAuthError();
            return fresh;
          },
          () => {
            lastRenewFailure.current = Date.now();
            return null;
          },
        )
        .finally(() => {
          renewing.current = null;
        });
    }
    return renewing.current;
  }, [clientId, clearAuthError]);

  const canRenew = cache.calendar !== undefined;

  // Le jeton Google ne dure qu'une heure. On ne le renouvelle plus au moindre toucher (une fenêtre Google
  // s'ouvrait alors pendant qu'on ne faisait que regarder) : seulement quand on modifie quelque chose,
  // ou quand on touche « Reconnecter » / « Actualiser ».

  /** Donne accès à l'agenda pour écrire, en renouvelant la connexion si elle a expiré. */
  const access = useCallback(async (): Promise<{ token: string; calendar: GoogleCalendar } | null> => {
    const calendar = cacheRef.current.calendar;
    if (!calendar) {
      setError("Connecte-toi à Google pour modifier l'agenda.");
      return null;
    }
    const fresh = storedToken() ?? (await renew());
    if (!fresh) {
      setToken(null);
      return null;
    }
    return { token: fresh, calendar };
  }, [renew]);

  /** Exécute une écriture tout de suite si la connexion est valable, sinon après l'avoir renouvelée. */
  const withAccess = useCallback(
    (action: (a: { token: string; calendar: GoogleCalendar }) => void) => {
      const calendar = cacheRef.current.calendar;
      const fresh = storedToken();
      if (calendar && fresh) {
        action({ token: fresh, calendar });
        return;
      }
      void access().then((a) => {
        if (a) action(a);
        else {
          // Pas de connexion : la modification attend, et partira dès la reconnexion.
          queued.current.push(action);
          setPending(queued.current.length);
        }
      });
    },
    [access],
  );

  // Reconnecté : les modifications en attente partent, dans l'ordre.
  useEffect(() => {
    const calendar = cacheRef.current.calendar;
    const fresh = storedToken();
    if (!token || !calendar || !fresh || queued.current.length === 0) return;
    const actions = queued.current.splice(0);
    setPending(0);
    for (const action of actions) action({ token: fresh, calendar });
  }, [token]);

  /** Crée un événement pour un repas (affiché tout de suite, avec un identifiant provisoire). */
  const insertMeal = useCallback(
    (a: { token: string; calendar: GoogleCalendar }, date: string, slot: Slot, name: string) => {
      const tempId = `tmp-${date}-${slot}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const me = cacheRef.current.account;
      commit((c) => ({ ...c, meals: [...c.meals, { id: tempId, date, slot, name, source: 'google', ...(me ? { by: me } : {}) }] }));
      insertEvent(a.token, a.calendar, date, slot, name, me).then(
        (event) => {
          if (pendingDeletes.current.delete(tempId)) {
            deleteEvent(a.token, a.calendar, event.id).catch(fail);
            return;
          }
          commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === tempId ? { ...m, id: event.id } : m)) }));
        },
        (e) => {
          commit((c) => ({ ...c, meals: c.meals.filter((m) => m.id !== tempId) }));
          fail(e);
        },
      );
    },
    [commit, fail],
  );

  /** Ajoute un repas au créneau, même s'il en a déjà un (un événement de plus, à la même heure). */
  const addMeal = useCallback(
    (date: string, slot: Slot, rawName: string) => {
      const name = rawName.trim();
      if (name) withAccess((a) => insertMeal(a, date, slot, name));
    },
    [insertMeal, withAccess],
  );

  const setSlot = useCallback(
    (date: string, slot: Slot, rawName: string) => {
      const name = rawName.trim();
      if (!name) return;
      withAccess((a) => {
        const existing = cacheRef.current.meals.find((m) => m.date === date && m.slot === slot);
        if (existing) {
          // Le créneau a déjà un événement : on change seulement son titre.
          // Un autre plat : c'est moi qui l'ai choisi, et les « J'aime » de l'ancien plat tombent.
          const me = cacheRef.current.account;
          commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === existing.id ? changedDish(m, name, me) : m)) }));
          renameEvent(a.token, a.calendar, existing.id, name, { by: me, clear: clearLikes(existing) }).catch((e) => {
            commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === existing.id ? existing : m)) }));
            fail(e);
          });
        } else {
          insertMeal(a, date, slot, name);
        }
      });
    },
    [commit, fail, withAccess, insertMeal],
  );

  const clearSlot = useCallback(
    (date: string, slot: Slot) => {
      withAccess((a) => {
        const removed = cacheRef.current.meals.filter((m) => m.date === date && m.slot === slot);
        commit((c) => ({ ...c, meals: c.meals.filter((m) => !removed.includes(m)) }));
        for (const meal of removed) {
          if (meal.id.startsWith('tmp-')) {
            pendingDeletes.current.add(meal.id);
            continue;
          }
          deleteEvent(a.token, a.calendar, meal.id).catch((e) => {
            commit((c) => ({ ...c, meals: [...c.meals, meal] }));
            fail(e);
          });
        }
      });
    },
    [commit, fail, withAccess],
  );

  /** Retire un seul repas de l'agenda. */
  const removeMeal = useCallback(
    (id: string) => {
      // Un repas encore en cours de création sera supprimé dès que Google lui aura donné un identifiant.
      if (id.startsWith('tmp-')) {
        pendingDeletes.current.add(id);
        commit((c) => ({ ...c, meals: c.meals.filter((m) => m.id !== id) }));
        return;
      }
      withAccess((a) => {
        const meal = cacheRef.current.meals.find((m) => m.id === id);
        if (!meal) return;
        commit((c) => ({ ...c, meals: c.meals.filter((m) => m.id !== id) }));
        deleteEvent(a.token, a.calendar, id).catch((e) => {
          commit((c) => ({ ...c, meals: [...c.meals, meal] }));
          fail(e);
        });
      });
    },
    [commit, fail, withAccess],
  );

  /**
   * Note un plat (ou retire ma note). Affiché tout de suite ; l'envoi réécrit mon événement de notes, un envoi à la
   * fois et toujours avec mes notes les plus récentes. En cas d'échec, on revient aux notes confirmées par l'agenda.
   */
  const rateDish = useCallback(
    async (keys: string[], n: number | null): Promise<'ok' | 'failed'> => {
      const me = cacheRef.current.account;
      if (!me || keys.length === 0) return 'failed';
      const a = await access();
      if (!a) return 'failed';
      if (ratingConfirmed.current === null) ratingConfirmed.current = cacheRef.current.ratings?.[me] ?? {};
      const mine = withRating(cacheRef.current.ratings?.[me], keys, n);
      commit((c) => ({ ...c, ratings: { ...(c.ratings ?? {}), [me]: mine } }));
      ratingBusy.current++;
      const send = ratingQueue.current.then(async () => {
        const latest = cacheRef.current.ratings?.[me] ?? {};
        await writeSpecialEvent(a.token, a.calendar, ratingsPayload(me, latest), ratingsKind(me));
        ratingConfirmed.current = latest;
      });
      ratingQueue.current = send.catch(() => undefined);
      try {
        await send;
        return 'ok';
      } catch (e) {
        const confirmed = ratingConfirmed.current ?? {};
        commit((c) => ({ ...c, ratings: { ...(c.ratings ?? {}), [me]: confirmed } }));
        fail(e);
        return 'failed';
      } finally {
        ratingBusy.current--;
      }
    },
    [access, commit, fail],
  );

  /**
   * Enregistre (ou supprime) la recette d'un plat dans son événement spécial. Affichée tout de suite ; en cas
   * d'échec, on revient à la recette d'avant.
   */
  const saveRecipe = useCallback(
    async (keys: string[], name: string, draft: RecipeDraft | null): Promise<RecipeOutcome> => {
      const before = cacheRef.current.recipes ?? {};
      const key = recipeKeyFor(before, keys);
      if (!key) return 'failed';
      const recipe = draft ? buildRecipe(key, name, draft, cacheRef.current.account, Date.now()) : null;
      if (recipe === 'full') return 'full';
      const a = await access();
      if (!a) return 'failed';
      const previous: Recipe | undefined = before[key];
      commit((c) => ({ ...c, recipes: withRecipe(c.recipes ?? {}, [key], recipe) }));
      const busyMap = recipeBusy.current;
      busyMap.set(key, (busyMap.get(key) ?? 0) + 1);
      try {
        if (recipe) {
          await writeSpecialEvent(a.token, a.calendar, recipePayload(recipe), recipeKind(key, recipe.name));
        } else {
          try {
            await deleteEvent(a.token, a.calendar, recipeEventId(key));
          } catch (e) {
            // déjà supprimée (404) ou effacée de l'agenda (410) : c'est ce qu'on voulait
            if (!(e instanceof NotFoundError) && !(e instanceof SyncExpiredError)) throw e;
          }
        }
        return 'ok';
      } catch (e) {
        commit((c) => ({ ...c, recipes: withRecipe(c.recipes ?? {}, [key], previous ?? null) }));
        fail(e);
        return 'failed';
      } finally {
        const left = (busyMap.get(key) ?? 1) - 1;
        if (left > 0) busyMap.set(key, left);
        else busyMap.delete(key);
      }
    },
    [access, commit, fail],
  );

  /** Relit l'agenda tout de suite ; sans connexion valable, tente de la renouveler (à appeler lors d'un toucher). */
  const refresh = useCallback(
    (renewIfNeeded = false) => {
      const fresh = storedToken();
      if (fresh) void sync(fresh);
      else if (renewIfNeeded && cacheRef.current.calendar) void renew();
    },
    [sync, renew],
  );

  /**
   * Ajoute un mémo : une propriété de plus sur l'événement spécial, sans toucher à celles des autres. Il n'est
   * affiché qu'une fois la connexion Google valable ; s'il ne peut pas partir, rien ne reste affiché (« failed »).
   */
  const addMemo = useCallback(
    async (raw: string): Promise<MemoOutcome> => {
      const text = raw.trim().slice(0, MAX_MEMO_CHARS);
      if (!text) return 'empty';
      if (memoRoom(cacheRef.current.memos ?? [], text) === 'full') return 'full';
      const a = await access();
      if (!a) return 'failed';
      const me = cacheRef.current.account;
      const { id, reused } = pickMemoId(cacheRef.current.memoFree ?? []);
      const memo: Memo = { id, text, at: Date.now(), ...(me ? { by: me } : {}) };
      pendingMemoAdds.current.set(id, memo);
      commit((c) => ({
        ...c,
        memos: [memo, ...(c.memos ?? []).filter((m) => m.id !== id)],
        memoFree: reused ? (c.memoFree ?? []).filter((f) => f !== id) : c.memoFree,
      }));
      try {
        await patchSpecialShared(a.token, a.calendar, FRIDGE_EVENT, { [memoKey(id)]: encodeMemo(memo) });
        pendingMemoAdds.current.delete(id);
        return 'ok';
      } catch (e) {
        pendingMemoAdds.current.delete(id);
        commit((c) => ({ ...c, memos: (c.memos ?? []).filter((m) => m.id !== id) }));
        fail(e);
        return 'failed';
      }
    },
    [access, commit, fail],
  );

  /** Modifie le texte d'un mémo (le sien ou celui d'un autre) : seule sa propriété est réécrite. */
  const editMemo = useCallback(
    async (id: string, raw: string): Promise<MemoOutcome> => {
      const text = raw.trim().slice(0, MAX_MEMO_CHARS);
      if (!text) return 'empty';
      const memos = cacheRef.current.memos ?? [];
      const memo = memos.find((m) => m.id === id);
      if (!memo || text === memo.text) return 'ok';
      if (memoRoom(memos.filter((m) => m.id !== id), text) === 'full') return 'full';
      const a = await access();
      if (!a) return 'failed';
      const edited: Memo = { ...memo, text };
      pendingMemoAdds.current.set(id, edited);
      commit((c) => ({ ...c, memos: (c.memos ?? []).map((m) => (m.id === id ? edited : m)) }));
      try {
        await patchSpecialShared(a.token, a.calendar, FRIDGE_EVENT, { [memoKey(id)]: encodeMemo(edited) });
        pendingMemoAdds.current.delete(id);
        return 'ok';
      } catch (e) {
        pendingMemoAdds.current.delete(id);
        commit((c) => ({ ...c, memos: (c.memos ?? []).map((m) => (m.id === id ? memo : m)) }));
        fail(e);
        return 'failed';
      }
    },
    [access, commit, fail],
  );

  /** Supprime un mémo (le sien ou celui d'un autre) : sa propriété est vidée, les autres restent. */
  const removeMemo = useCallback(
    (id: string) => {
      withAccess((a) => {
        const memo = (cacheRef.current.memos ?? []).find((m) => m.id === id);
        if (!memo) return;
        pendingMemoRemoves.current.add(id);
        pendingMemoAdds.current.delete(id);
        commit((c) => ({ ...c, memos: (c.memos ?? []).filter((m) => m.id !== id), memoFree: [...new Set([...(c.memoFree ?? []), id])] }));
        patchSpecialShared(a.token, a.calendar, FRIDGE_EVENT, { [memoKey(id)]: '' }).then(
          () => pendingMemoRemoves.current.delete(id),
          (e) => {
            pendingMemoRemoves.current.delete(id);
            commit((c) => ({ ...c, memos: [memo, ...(c.memos ?? [])].sort((x, y) => y.at - x.at), memoFree: (c.memoFree ?? []).filter((f) => f !== id) }));
            fail(e);
          },
        );
      });
    },
    [commit, fail, withAccess],
  );

  /** J'aime ce repas (ou je ne l'aime plus) : visible de tous ceux qui partagent l'agenda. */
  const toggleLike = useCallback(
    (id: string) => {
      const me = cacheRef.current.account;
      const meal = cacheRef.current.meals.find((m) => m.id === id);
      if (!me || !meal || id.startsWith('tmp-') || !meal.by || meal.by === me) return;
      const liked = !(meal.likes ?? []).includes(me);
      withAccess((a) => {
        const likes = liked ? [...(meal.likes ?? []), me].sort() : (meal.likes ?? []).filter((e) => e !== me);
        commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === id ? (likes.length ? { ...m, likes } : withoutLikes(m)) : m)) }));
        setLikeEvent(a.token, a.calendar, id, me, liked).catch((e) => {
          commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === id ? meal : m)) }));
          fail(e);
        });
      });
    },
    [commit, fail, withAccess],
  );

  /** Déplace un repas vers un autre créneau (le même événement : sa note le suit). */
  const moveMeal = useCallback(
    (id: string, date: string, slot: Slot) => {
      withAccess((a) => {
        const meal = cacheRef.current.meals.find((m) => m.id === id);
        if (!meal || id.startsWith('tmp-') || (meal.date === date && meal.slot === slot)) return;
        commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === id ? { ...withoutLikes(m), date, slot } : m)) }));
        moveEvent(a.token, a.calendar, id, date, slot, clearLikes(meal)).catch((e) => {
          commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === id ? meal : m)) }));
          fail(e);
        });
      });
    },
    [commit, fail, withAccess],
  );

  /** Écrit la note d'un repas dans la description de son événement. */
  const setNote = useCallback(
    (id: string, rawNote: string) => {
      const note = rawNote.trim();
      withAccess((a) => {
        const meal = cacheRef.current.meals.find((m) => m.id === id);
        if (!meal || id.startsWith('tmp-') || (meal.note ?? '') === note) return;
        commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === id ? withNote(m, note) : m)) }));
        setEventNote(a.token, a.calendar, id, note).catch((e) => {
          commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === id ? withNote(m, meal.note ?? '') : m)) }));
          fail(e);
        });
      });
    },
    [commit, fail, withAccess],
  );

  /** Envoie les réglages en attente, si la connexion est valable (sinon ils attendent la prochaine). */
  const flushSettings = useCallback(() => {
    const record = pendingSettings.current;
    const fresh = storedToken();
    const calendar = cacheRef.current.calendar;
    if (!record || !fresh || !calendar) return;
    pendingSettings.current = null;
    writeSettingsEvent(fresh, calendar, record).then(
      () => setSettings(record),
      (e) => {
        pendingSettings.current ??= record;
        fail(e);
      },
    );
  }, [fail]);

  /** Enregistre les réglages dans l'événement spécial, un instant après la dernière modification. */
  const saveSettings = useCallback(
    (record: SettingsRecord) => {
      pendingSettings.current = record;
      clearTimeout(settingsTimer.current);
      settingsTimer.current = setTimeout(flushSettings, 1200);
    },
    [flushSettings],
  );

  /** Enregistre les images choisies dans leur événement spécial (rare : tout de suite). */
  const pendingImages = useRef<ImagesRecord | null>(null);
  const flushImages = useCallback(() => {
    const record = pendingImages.current;
    const fresh = storedToken();
    const calendar = cacheRef.current.calendar;
    if (!record || !fresh || !calendar) return;
    pendingImages.current = null;
    writeSpecialEvent(fresh, calendar, record, IMAGES_EVENT).then(
      () => setImages(record),
      (e) => {
        pendingImages.current ??= record;
        fail(e);
      },
    );
  }, [fail]);
  const saveImages = useCallback(
    (record: ImagesRecord) => {
      pendingImages.current = record;
      flushImages();
    },
    [flushImages],
  );
  useEffect(() => {
    if (token) flushImages();
  }, [token, flushImages]);

  // Une connexion toute neuve (ou renouvelée) envoie ce qui attendait.
  useEffect(() => {
    if (token) flushSettings();
  }, [token, flushSettings]);

  /** Renomme des événements de l'agenda, quelques-uns à la fois ; ceux qui échouent reprennent leur nom. */
  const renameMeals = useCallback(
    async (ids: string[], rawName: string, options?: { changeDish?: boolean }) => {
      const name = rawName.trim();
      const granted = await access();
      if (!granted || !name) return { renamed: 0, failed: granted ? 0 : ids.length };
      const wanted = new Set(ids);
      // Les repas pas encore créés dans l'agenda (identifiant provisoire) sont laissés de côté.
      const targets = cacheRef.current.meals.filter((m) => wanted.has(m.id) && !m.id.startsWith('tmp-') && m.name !== name);
      const me = cacheRef.current.account;
      commit((c) => ({
        ...c,
        meals: c.meals.map((m) => (targets.some((t) => t.id === m.id) ? (options?.changeDish ? changedDish(m, name, me) : { ...m, name }) : m)),
      }));
      const revert = (meal: Meal) =>
        commit((c) => ({ ...c, meals: c.meals.map((m) => (m.id === meal.id ? meal : m)) }));

      const queue = [...targets];
      let renamed = 0;
      let failed = 0;
      let stop = false;
      let lastError: unknown;
      const worker = async () => {
        while (!stop) {
          const meal = queue.shift();
          if (!meal) return;
          try {
            await renameEvent(granted.token, granted.calendar, meal.id, name, options?.changeDish ? { by: me, clear: clearLikes(meal) } : undefined);
            renamed++;
          } catch (e) {
            failed++;
            revert(meal);
            lastError = e;
            if (e instanceof AuthError) stop = true;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, targets.length) }, worker));
      for (const meal of queue) {
        failed++;
        revert(meal);
      }
      if (failed > 0) {
        if (lastError instanceof AuthError) fail(lastError);
        else fail(new Error(`${failed} repas ${failed > 1 ? "n'ont" : "n'a"} pas pu être renommé${failed > 1 ? 's' : ''} dans l'agenda. ${lastError instanceof Error ? lastError.message : ''}`.trim()));
      }
      return { renamed, failed };
    },
    [access, commit, fail],
  );

  const listCalendarsNow = useCallback(async () => {
    const fresh = storedToken();
    if (!fresh) return null;
    try {
      return await listCalendars(fresh);
    } catch {
      return null;
    }
  }, []);

  const listTimedEventsNow = useCallback(async (calendarId: string, from: Date, to: Date) => {
    const fresh = storedToken();
    if (!fresh) return null;
    try {
      return await listTimedEvents(fresh, calendarId, from, to);
    } catch {
      return null;
    }
  }, []);

  return {
    meals: cache.meals,
    account: cache.account,
    synced: cache.syncToken !== undefined,
    mealsCalendarId: cache.calendar?.id,
    listCalendars: listCalendarsNow,
    listTimedEvents: listTimedEventsNow,
    setSlot,
    addMeal,
    clearSlot,
    removeMeal,
    renameMeals,
    setNote,
    moveMeal,
    toggleLike,
    memos: cache.memos ?? [],
    ratings: cache.ratings ?? {},
    ratingUser: cache.account,
    rateDish,
    recipes: cache.recipes ?? {},
    saveRecipe,
    syncedAt,
    pending,
    memoDiag: { account: cache.account, calendarId: cache.calendar?.id, ...fridgeDiag },
    refresh,
    addMemo,
    removeMemo,
    editMemo,
    me: cache.account,
    settings,
    saveSettings,
    images,
    saveImages,
    connected: token !== null,
    canRenew,
    syncing,
    error,
    connect,
    disconnect,
    dismissError: () => {
      authError.current = false;
      setError('');
    },
  };
}
