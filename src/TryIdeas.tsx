import { useEffect, useMemo, useState } from 'react';
import { Icon } from './Icons';
import type { DishIndex } from './lib/suggest';
import { similarDishes } from './lib/tryIdeas';
import { useScrollLock } from './useScrollLock';

interface Props {
  ideas: string[];
  dishes: DishIndex;
  onAdd: (idea: string) => 'ok' | 'full';
  onRemove: (idea: string) => void;
  onClose: () => void;
}

/**
 * « Et si on essayait… » : noter sur le moment un plat jamais mangé. Les idées en attente sont proposées une par
 * semaine dans le planning ; elles quittent la liste dès qu'elles sont prévues dans un repas.
 */
export function TryIdeas({ ideas, dishes, onAdd, onRemove, onClose }: Props) {
  useScrollLock();
  const [text, setText] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Pendant la saisie : un plat déjà mangé, ou qui y ressemble, est signalé (on peut l'ajouter quand même).
  const similar = useMemo(() => (text.trim().length >= 3 ? similarDishes(text, dishes) : []), [text, dishes]);
  const alreadyListed = ideas.some((idea) => idea.toLowerCase() === text.trim().toLowerCase());

  function submit() {
    if (!text.trim()) return;
    if (onAdd(text) === 'full') {
      setMessage('La liste est pleine : retire quelques idées (ici ou dans Réglages → Mes idées).');
      return;
    }
    setText('');
    setMessage('');
  }

  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Et si on essayait…" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <h2>💡 Et si on essayait…</h2>
          <button className="icon" onClick={onClose} aria-label="Fermer">
            ✕
          </button>
        </div>
        <p className="memo-help">
          Un plat jamais mangé qui vous vient en tête ? Notez-le : une idée par semaine sera proposée dans le planning (un soir
          de week-end de préférence), jusqu'à ce qu'elle soit prévue dans un repas.
        </p>
        <form
          className="memo-form"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            type="text"
            value={text}
            placeholder="Un plat à essayer…"
            aria-label="Idée de plat à essayer"
            enterKeyHint="done"
            onChange={(e) => {
              setText(e.target.value);
              setMessage('');
            }}
          />
          <button className="ghost-btn primary" type="submit" disabled={!text.trim() || alreadyListed}>
            <Icon name="plus" />
            Ajouter
          </button>
        </form>
        {alreadyListed && <p className="idea-hint">Déjà dans la liste.</p>}
        {!alreadyListed && similar.length > 0 && (
          <p className="idea-hint" role="status">
            {similar[0].exact ? 'Déjà mangé : ' : 'Ressemble à '}
            {similar.map((d) => `« ${d.label} » (${d.count} fois)`).join(', ')}. Tu peux l'ajouter quand même.
          </p>
        )}
        {message && (
          <p className="dup-error" role="alert">
            {message}
          </p>
        )}
        {ideas.length === 0 ? (
          <p className="memo-empty">Aucune idée en attente.</p>
        ) : (
          <ul className="idea-list" aria-label="Idées en attente">
            {ideas.map((idea, i) => (
              <li key={idea}>
                <span>
                  {idea}
                  {i === 0 && <small> · la prochaine proposée</small>}
                </span>
                <button className="postit-del" onClick={() => onRemove(idea)} aria-label={`Retirer l'idée « ${idea} »`} title="Retirer cette idée">
                  <Icon name="trash" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
